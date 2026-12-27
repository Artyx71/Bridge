import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync, chmodSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Command, Passport, Run } from './domain.ts'
import { durableWrite, redact } from './safety.ts'

type Workspace = Pick<Run, 'id' | 'repo' | 'dir' | 'worktree' | 'branch' | 'base' | 'finalCommit' | 'delivery'>
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function runGit(cwd: string, args: string[], overrides?: NodeJS.ProcessEnv, input?: string) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(?:_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS)?|PREFIX|SUPER_PREFIX|EXTERNAL_DIFF|DIFF_OPTS|QUARANTINE_PATH)$/i.test(key)) delete env[key]
  }
  const dir = input === undefined ? undefined : mkdtempSync(join(tmpdir(), 'autopilot-git-'))
  let fd: number | undefined
  try {
    if (dir && input !== undefined) {
      const path = join(dir, 'stdin')
      writeFileSync(path, input, { flag: 'wx', mode: 0o600 })
      fd = openSync(path, 'r')
    }
    const stdio: ('ignore' | 'pipe' | number)[] = [fd ?? 'ignore', 'pipe', 'pipe']
    if (env.AUTOPILOT_WRITER_LEASE === '1') stdio.push('ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 9)
    return spawnSync('git', ['--no-pager', '-C', cwd, ...args], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0', ...overrides },
      stdio, timeout: 60_000, maxBuffer: 128 * 1024 * 1024,
    })
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

export function gitBytes(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Buffer {
  const result = runGit(cwd, args, env, input)
  if (result.error || result.status !== 0) {
    const detail = redact((result.stderr?.toString() || result.error?.message || `код ${result.status}`).trim()).slice(0, 900)
    throw new Error(`Git не выполнил ${args[0]}: ${detail}`)
  }
  return result.stdout
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return gitBytes(cwd, args, env).toString('utf8').trimEnd()
}

function optionalRef(cwd: string, ref: string): string | undefined {
  const result = runGit(cwd, ['rev-parse', '--verify', '--quiet', ref])
  if (result.status === 1 && !result.error) return undefined
  if (result.error || result.status !== 0) throw new Error(`Не удалось прочитать Git ref ${ref}.`)
  const value = result.stdout.toString('utf8').trim()
  if (!oid.test(value)) throw new Error('В Git ref найден неверный идентификатор объекта.')
  return value
}

function regular(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

export function inspectProject(path: string): Passport {
  const root = realpathSync(git(resolve(path), ['rev-parse', '--show-toplevel']))
  const head = optionalRef(root, 'HEAD^{commit}')
  if (!head) throw new Error('В репозитории нет исходного коммита.')
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const ls = (paths: string[]) => paths.filter((name) => regular(join(root, name)))
  const manifests = ls([
    'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
    'yarn.lock', 'bun.lock', 'bun.lockb', 'tsconfig.json', 'Cargo.toml', 'Cargo.lock', 'go.mod',
    'pyproject.toml', 'uv.lock', 'requirements.txt', 'Gemfile', 'Makefile', 'pom.xml', 'build.gradle',
    'Dockerfile', 'compose.yaml', 'compose.yml', 'playwright.config.ts', 'vite.config.ts',
  ])
  const instructions = ls(['AGENTS.md', 'AGENTS.override.md', 'README.md', 'START.md', 'CONTRIBUTING.md', 'docs/SPEC.md', 'docs/PHASES.md', 'docs/ARCHITECTURE.md'])
  const ci = ls(['.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml'])
  const github = join(root, '.github', 'workflows')
  if (lstatSync(join(root, '.github'), { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(github, { throwIfNoEntry: false })?.isDirectory()) {
    ci.push(...readdirSync(github, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
      .map((entry) => `.github/workflows/${entry.name}`).sort())
  }
  const workflows: string[] = []
  const checks: Command[] = []
  const notes = ['Манифесты, проектные инструкции и команды найдены локально. Проверки не запускались.']
  if (manifests.includes('package.json')) {
    try {
      const file = join(root, 'package.json')
      if (lstatSync(file).size > 1024 * 1024) throw new Error('package.json превышает лимит чтения')
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { packageManager?: unknown; scripts?: Record<string, unknown> }
      const explicit = typeof pkg.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] : undefined
      const pm = explicit ?? (manifests.includes('pnpm-lock.yaml') ? 'pnpm' : manifests.includes('yarn.lock') ? 'yarn'
        : manifests.some((file) => file === 'bun.lock' || file === 'bun.lockb') ? 'bun' : 'npm')
      for (const name of ['dev', 'start', 'preview', 'serve', 'test:e2e', 'e2e']) {
        if (typeof pkg.scripts?.[name] === 'string') workflows.push(`${pm} run ${name}`)
      }
      for (const name of ['check', 'typecheck', 'lint', 'test', 'build']) {
        const script = pkg.scripts?.[name]
        if (typeof script !== 'string' || !script.trim() || /no test specified|\b--watch\b/i.test(script)) continue
        checks.push({ label: `${pm} run ${name}`, argv: [pm, 'run', name] })
      }
      notes.push(`Node.js${manifests.includes('tsconfig.json') ? ' и TypeScript' : ''}. Менеджер пакетов: ${pm}.`)
    } catch { notes.push('Не удалось прочитать package.json. Укажите команды проверки явно.') }
  }
  if (manifests.includes('go.mod')) checks.push({ label: 'go test ./...', argv: ['go', 'test', './...'] })
  if (manifests.includes('Cargo.toml')) {
    const argv = ['cargo', 'test', ...(manifests.includes('Cargo.lock') ? ['--locked'] : [])]
    checks.push({ label: argv.join(' '), argv })
  }
  if (!checks.length) notes.push('Подтверждённой команды проверки нет. Укажите команды при настройке проекта.')
  return { root, head, branch, manifests, instructions, ci, workflows, checks, notes }
}

function branchRef(run: Workspace): string {
  const ref = run.branch.startsWith('refs/heads/') ? run.branch : `refs/heads/${run.branch}`
  if (!oid.test(run.base) || !/^[a-zA-Z0-9_-]{1,100}$/.test(run.id)) throw new Error('Недопустимый идентификатор запуска или исходного коммита.')
  git(run.repo, ['check-ref-format', ref])
  return ref
}

function verifyWorktree(run: Workspace, ref: string): void {
  const worktree = realpathSync(run.worktree)
  const repo = realpathSync(run.repo)
  if (worktree !== resolve(run.worktree) || worktree === repo ||
      realpathSync(git(worktree, ['rev-parse', '--show-toplevel'])) !== worktree ||
      realpathSync(git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !==
        realpathSync(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) ||
      git(worktree, ['symbolic-ref', 'HEAD']) !== ref) {
    throw new Error('Рабочая копия не соответствует репозиторию и ветке запуска. Файлы не изменены.')
  }
}

export function ensureWorktree(run: Workspace): void {
  const ref = branchRef(run)
  mkdirSync(run.dir, { recursive: true, mode: 0o700 })
  const dir = realpathSync(run.dir)
  const path = resolve(run.worktree)
  if (!inside(dir, path)) throw new Error('Рабочая копия должна находиться внутри каталога запуска.')
  verifyExistingParents(dir, path)
  const marker = join(dir, 'worktree-ready')
  if (lstatSync(run.worktree, { throwIfNoEntry: false })) {
    verifyWorktree(run, ref)
    verifyWorktreeRegistration(run, ref)
    if (!regular(marker)) {
      if (gitBytes(run.worktree, ['status', '--porcelain', '-z', '--untracked-files=normal']).length) {
        throw new Error('Первичное создание worktree было прервано, а checkout не чистый. Файлы сохранены.')
      }
      durableWrite(marker, `${run.base}\n`)
    }
    return
  }
  if (regular(marker)) throw new Error('Уже созданная рабочая копия исчезла. Повторный checkout мог бы скрыть потерю правок.')
  const existing = optionalRef(run.repo, ref)
  if (existing && existing !== run.base) throw new Error('Ветка запуска изменилась, а рабочая копия отсутствует. Автоматическое восстановление остановлено.')
  mkdirSync(dirname(run.worktree), { recursive: true, mode: 0o700 })
  const branch = ref.slice('refs/heads/'.length)
  if (!existing) git(run.repo, ['branch', '--no-track', '--', branch, run.base])
  git(run.repo, ['worktree', 'add', '--no-guess-remote', '--', run.worktree, branch])
  verifyWorktree(run, ref)
  verifyWorktreeRegistration(run, ref)
  if (gitBytes(run.worktree, ['status', '--porcelain', '-z', '--untracked-files=normal']).length) {
    throw new Error('После первоначального checkout рабочая копия не чистая. Файлы сохранены.')
  }
  durableWrite(marker, `${run.base}\n`)
}

function verifyWorktreeRegistration(run: Workspace, ref: string): void {
  const worktrees = utf8.decode(gitBytes(run.repo, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0')
  const matches = worktrees.map((record) => record.split('\0')).filter((fields) => fields.includes(`branch ${ref}`))
  const record = matches[0]?.find((field) => field.startsWith('worktree '))
  if (matches.length !== 1 || !record || resolve(run.repo, record.slice('worktree '.length)) !== resolve(run.worktree)) {
    throw new Error('Путь рабочей копии не совпадает с зарегистрированным в Git. Файлы не изменены.')
  }
}

function attachTree(run: Workspace, tree: string): void {
  const ref = `refs/autopilot/${run.id}/trees/${tree}`
  const previous = optionalRef(run.repo, ref)
  if (previous === tree) return
  if (previous) throw new Error('Ссылка сохранённого снимка была изменена извне.')
  git(run.repo, ['update-ref', '--no-deref', ref, tree, '0'.repeat(tree.length)])
}

export function knownSnapshot(run: Workspace, tree: string): boolean {
  return oid.test(tree) && /^[a-zA-Z0-9_-]{1,100}$/.test(run.id) &&
    optionalRef(run.repo, `refs/autopilot/${run.id}/trees/${tree}`) === tree
}

export function capture(run: Workspace): string {
  verifyWorktree(run, branchRef(run))
  const cwd = run.worktree
  if (gitBytes(cwd, ['ls-files', '-u', '-z']).length) throw new Error('В рабочей копии есть конфликты Git. Снимок не зафиксирован.')
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-index-'))
  const env = { GIT_INDEX_FILE: join(dir, 'index') }
  try {
    git(cwd, ['read-tree', 'HEAD'], env)
    git(cwd, ['add', '-A', '--', '.'], env)
    const special = gitBytes(cwd, ['diff', '--cached', '--diff-filter=A', '--name-only', '-z'], undefined)
    if (special.length) {
      const names = utf8.decode(special).split('\0').filter((name) => name && !!lstatSync(join(cwd, name), { throwIfNoEntry: false }))
      if (names.length) gitBytes(cwd, ['--literal-pathspecs', 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], env, names.join('\0') + '\0')
    }
    const tree = git(cwd, ['write-tree'], env)
    treeEntries(run, tree)
    attachTree(run, tree)
    return tree
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

interface TreeEntry { mode: string; hash: string; path: string }

function treeEntries(run: Workspace, tree: string): TreeEntry[] {
  if (!oid.test(tree)) throw new Error('Недопустимый идентификатор Git-снимка.')
  return utf8.decode(gitBytes(run.repo, ['ls-tree', '-r', '-z', tree])).split('\0').filter(Boolean).map((bin) => {
    const tab = bin.indexOf('\t')
    const [mode, type, hash] = bin.slice(0, tab).split(' ')
    const path = bin.slice(tab + 1)
    if (type !== 'blob' || !['100644', '100755', '120000'].includes(mode) || !oid.test(hash) || tab < 0 ||
        path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('Снимок содержит подмодуль, неоднозначное имя или неподдерживаемый тип файла.')
    }
    return { mode, hash, path }
  })
}

function inside(root: string, path: string): boolean {
  const tail = relative(root, path)
  return !!tail && tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail)
}

function verifyExistingParents(root: string, path: string): void {
  let current = root
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) return
    if (!entry.isDirectory()) throw new Error('Путь рабочей копии или снимка содержит ссылку либо файл.')
  }
}

function checkedDestination(run: Workspace, destination: string): string {
  const root = realpathSync(run.dir)
  const path = resolve(destination)
  if (!inside(root, path) || inside(resolve(run.worktree), path) || path === resolve(run.worktree)) {
    throw new Error('Каталог проверки должен находиться внутри каталога запуска, вне рабочей копии.')
  }
  verifyExistingParents(root, path)
  return path
}

export function materialize(run: Workspace, tree: string, destination: string): void {
  const root = checkedDestination(run, destination)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (realpathSync(root) !== root || readdirSync(root).length) throw new Error('Каталог снимка не пустой или находится по другой ссылке.')
  const entries = treeEntries(run, tree)
  const links: string[] = []
  for (let first = 0; first < entries.length; first += 12) {
    const group = entries.slice(first, first + 12)
    const raw = gitBytes(run.repo, ['cat-file', '--batch'], undefined, group.map(({ hash }) => hash).join('\n') + '\n')
    let cursor = 0
    for (const entry of group) {
      const end = raw.indexOf(10, cursor)
      if (end < 0) throw new Error('Git вернул неполные данные снимка.')
      const [hash, type, size] = raw.subarray(cursor, end).toString('ascii').split(' ')
      const length = Number(size)
      if (hash !== entry.hash || type !== 'blob' || !Number.isSafeInteger(length) || length < 0 || raw[end + 1 + length] !== 10) {
        throw new Error('Git вернул недействительный blob снимка.')
      }
      const contents = raw.subarray(end + 1, end + 1 + length)
      cursor = end + length + 2
      const target = join(root, entry.path)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      if (entry.mode === '120000') {
        const link = utf8.decode(contents)
        if (!link || isAbsolute(link)) throw new Error('Снимок содержит абсолютную или пустую символическую ссылку.')
        symlinkSync(link, target)
        links.push(target)
      } else {
        writeFileSync(target, contents, { flag: 'wx', mode: 0o600 })
        chmodSync(target, entry.mode === '100755' ? 0o700 : 0o600)
      }
    }
    if (cursor !== raw.length) throw new Error('Git вернул лишние данные в потоке снимка.')
  }
  validateLinks(root, links)
}

function validateLinks(root: string, links: string[]): void {
  for (const link of links) {
    try {
      if (!inside(root, realpathSync(link)) && realpathSync(link) !== root) throw new Error()
    } catch { throw new Error('Снимок содержит битую ссылку или ссылку за пределы каталога проверки.') }
  }
}

export function verifyMaterialized(run: Workspace, tree: string, destination: string): void {
  const root = checkedDestination(run, destination)
  if (realpathSync(root) !== root) throw new Error('Каталог проверки был подменён.')
  const links: string[] = []
  for (const entry of treeEntries(run, tree)) {
    const path = join(root, entry.path)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info || realpathSync(dirname(path)) !== dirname(path)) throw new Error(`Проверка изменила путь снимка ${entry.path}.`)
    let data: Buffer
    if (entry.mode === '120000' && info.isSymbolicLink()) {
      data = readlinkSync(path, { encoding: 'buffer' })
      links.push(path)
    } else if (info.isFile() && entry.mode === ((info.mode & 0o100) ? '100755' : '100644')) {
      data = readFileSync(path)
    } else throw new Error(`Проверка изменила тип файла снимка ${entry.path}.`)
    const hash = createHash(entry.hash.length === 64 ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex')
    if (hash !== entry.hash) throw new Error(`Проверка изменила исходник ${entry.path}.`)
  }
  validateLinks(root, links)
}

export const verifyMaterialization = verifyMaterialized

export function snapshotDiff(run: Workspace, tree: string, from = run.base): string {
  if (!oid.test(tree) || !oid.test(from)) throw new Error('Недопустимая ссылка на снимок для diff.')
  const raw = gitBytes(run.repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', from, tree, '--']).toString('utf8')
  return raw.length <= 1_000_000 ? raw : `${raw.slice(0, 1_000_000)}\n[Diff сокращён. Полная версия доступна в Git.]\n`
}

function verifyNoIntroducedCredentials(run: Workspace, tree: string): void {
  const patch = gitBytes(run.repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', run.base, tree, '--']).toString('utf8')
  const added = patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++ ')).map((line) => line.slice(1)).join('\n')
  if (/\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{70,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/.test(added) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{32,}/.test(added)) {
    throw new Error('В новых строках найдено значение, похожее на секрет. Коммит не создан. Удалите значение и повторите проверку.')
  }
}

const commitHooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']

function verifyCommitPolicy(cwd: string): void {
  const active = new Set<string>()
  const help = runGit(cwd, ['hook', 'list', '-h'])
  if (!help.error && /git hook list /.test(`${help.stdout ?? ''}\n${help.stderr ?? ''}`)) {
    for (const event of commitHooks) {
      const result = runGit(cwd, ['hook', 'list', '-z', event])
      if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error('Не удалось определить активные хуки коммита.')
      if (result.status === 0 && result.stdout.length > 0) active.add(event)
    }
  } else {
    // В старых версиях Git нет hook list. Проверяем путь после разрешения core.hooksPath самим Git.
    for (const event of commitHooks) {
      const path = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', `hooks/${event}`])
      try { accessSync(path, constants.X_OK); active.add(event) }
      catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw new Error(`Не удалось определить состояние хука ${event}.`)
        }
      }
    }
    const config = runGit(cwd, ['config', '--null', '--get-regexp', '^hook\\..+\\.event$'])
    if (config.error || (config.status !== 0 && config.status !== 1)) throw new Error('Не удалось прочитать настройки хуков коммита.')
    for (const line of config.stdout.toString('utf8').split('\0')) {
      const event = line.slice(line.indexOf('\n') + 1)
      if (commitHooks.includes(event)) active.add(event)
    }
  }
  if (active.size) {
    throw new Error(`Автоматический коммит остановлен: активны Git-хуки ${[...active].join(', ')}. V1 не обходит хуки. Проверенный снимок и рабочие файлы сохранены.`)
  }
  const signing = runGit(cwd, ['config', '--bool', '--get', 'commit.gpgSign'])
  if (signing.error || (signing.status !== 0 && signing.status !== 1)) throw new Error('Не удалось прочитать требования Git к подписи коммита.')
  if (signing.stdout.toString('utf8').trim() === 'true') {
    throw new Error('Автоматический коммит остановлен: Git требует подпись commit.gpgSign. V1 не обходит подпись. Проверенный снимок и рабочие файлы сохранены.')
  }
}

export function finalize(run: Workspace, tree: string): string {
  const ref = branchRef(run)
  if (!oid.test(tree)) throw new Error('Недействительный идентификатор итогового снимка.')
  verifyWorktree(run, ref)
  if (capture(run) !== tree) throw new Error('Рабочая копия отличается от проверенного итогового снимка.')
  const head = optionalRef(run.repo, ref)
  if (!head) throw new Error('Ветка запуска больше не существует.')
  const subject = `Autopilot ${run.id}`
  const marker = `Autopilot-Snapshot: ${tree}`
  let commit = head
  if (head === run.base) {
    if (run.finalCommit) throw new Error('Ветка была возвращена к исходному коммиту извне.')
    if (git(run.repo, ['rev-parse', `${run.base}^{tree}`]) === tree) throw new Error('Нет изменений для итогового коммита.')
    verifyNoIntroducedCredentials(run, tree)
    if(run.delivery) {
      const {scope,forbidden}=run.delivery
      const paths=gitBytes(run.repo,['diff','--no-renames','--name-only','-z',head,tree]).toString().split('\0').filter(Boolean)
      for(const path of paths) {
        if(!scope.some(x=>path===x||x.endsWith('/')&&path.startsWith(x))||forbidden.some(x=>path.startsWith(x))||
          /(^|\/)(?:\.|AGENTS\.md|node_modules|target|dist)|(?:snapshot|baseline|\.snap$|lock\.)/i.test(path)) throw Error('Out of scope: '+path)
      }
      const patch=snapshotDiff(run,tree)
      if(patch.length>1000000||/^\+.*(?:\.skip\b|\.only\b|#\[ignore|@ts-ignore|eslint-disable)|^-[^-].*(?:assert|expect\()/mi.test(patch)) throw Error('Test protection requires review')
    }
    if(run.delivery?.hooks){
      const hook=git(run.worktree,['rev-parse','--path-format=absolute','--git-path','hooks/pre-commit'])
      if(realpathSync(hook)!==join(run.worktree,'.githooks/pre-commit')||!regular(hook)||
        git(run.worktree,['hash-object',hook])!==git(run.repo,['rev-parse',head+':.githooks/pre-commit']))throw Error('Untrusted hook')
      accessSync(hook,constants.X_OK)
      const staged=git(run.worktree,['write-tree'])
      if(staged!==tree && staged!==git(run.repo,['rev-parse',head+'^{tree}']))throw Error('Unexpected index')
      git(run.worktree,['read-tree',tree])
      git(run.worktree,['diff','--cached','--check'])
      if(git(run.worktree,['write-tree'])!==tree)throw Error('Staged mismatch')
      git(run.worktree,['commit','-m',subject,'-m',marker])
      commit=git(run.worktree,['rev-parse','HEAD'])
      if(capture(run)!==tree)throw Error('Hook changed snapshot, repeat QA')
    } else {
      verifyCommitPolicy(run.worktree)
      commit = git(run.worktree, ['commit-tree', tree, '-p', run.base, '-m', subject, '-m', marker])
      git(run.worktree, ['update-ref', '--no-deref', ref, commit, head])
    }
  }
  const [parent, actualTree, title, , trailer] = git(run.repo, ['show', '-s', '--format=%P%n%T%n%B', commit]).split('\n')
  if (parent !== run.base || actualTree !== tree || title !== subject || trailer !== marker ||
      (run.finalCommit && commit !== run.finalCommit) || optionalRef(run.repo, ref) !== commit) {
    throw new Error('Ветка изменилась извне. Итоговый коммит не подтверждён.')
  }
  // Синхронизация индекса не перезаписывает рабочие файлы, в том числе после сбоя между Git и SQLite.
  git(run.worktree, ['read-tree', '--reset', tree])
  if (capture(run) !== tree || optionalRef(run.repo, ref) !== commit) throw new Error('Рабочая копия или ветка изменилась при завершении.')
  return commit
}
