import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { codexJob, parseCodex, redact as redactCodex } from './codex.ts'
import { Ajv } from 'ajv'
import { internalSchema } from './agent-schema.ts'
import { roleSchema, validRoleResult } from './agents.ts'
import type { Attempt, CheckResult, Command, Outcome, Run } from './domain.ts'
import { durableWrite, publicError, redact } from './safety.ts'
import { git, materialize, verifyMaterialization } from './workspace.ts'

export const leaseFd = 9
export const guardianPath = fileURLToPath(import.meta.url)
export const leaseCommand = 'umask 077; exec 9>>"$1"; shift; flock -n -E 73 9 || exit $?; export AUTOPILOT_WRITER_LEASE=1; exec "$@"'
export const attemptDir = (run: Run, id: string) => join(run.dir, 'attempts', id)
export const artifactName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/
export const artifactRoot = (run: Run, id: string) => join(attemptDir(run, id), 'artifacts')
export const artifactLimit = 25 * 1024 * 1024
interface Input { cwd: string; prompt: string; checks?: Command[] }
interface Job { run: Run; attempt: Attempt; input: Input; owner: number; ownerStart: string }
interface Proc { pid: number; state: string; group: number; session: number; start: string }
interface Manifest { group: number; boot: string; start: string }

function proc(pid: number): Proc | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ')
    return { pid, state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ESRCH') return
    throw e
  }
}
function survivors(group: number, except = 0): Proc[] {
  return readdirSync('/proc').filter(s => /^\d+$/.test(s)).map(s => proc(Number(s))).filter((p): p is Proc =>
    Boolean(p && p.pid !== except && p.session === group && p.state !== 'Z' && p.state !== 'X'))
}
const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
const fdOptions = (error: 'pipe' | 'ignore' = 'pipe') =>
  ['pipe', 'pipe', error, 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', leaseFd] as const

export function readArtifact(run: Run, attemptId: string, name: string): Buffer {
  const attempt = run.attempts.find(a => a.id === attemptId)
  if (!attempt?.outcome?.artifacts?.includes(name) || !artifactName.test(name)) throw new Error('Артефакт не найден')
  const root = artifactRoot(run, attemptId)
  if (lstatSync(attemptDir(run, attemptId)).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('Недопустимый путь артефакта')
  const fd = openSync(join(root, name), 0x20000 | 0x800)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || s.size > artifactLimit || s.nlink !== 1) throw new Error('Недопустимый файл артефакта')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

export class Guardian {
  readonly observe?: (run: Run, attempt: Attempt, detail: string) => void
  constructor(observe?: (run: Run, attempt: Attempt, detail: string) => void) { this.observe = observe }
  execute(run: Run, attempt: Attempt, input: Input): Promise<Outcome> {
    const dir = attemptDir(run, attempt.id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const jobPath = join(dir, 'job.json')
    const ownerStart = proc(process.pid)?.start
    if (!ownerStart) throw new Error('Не удалось определить идентичность процесса рантайма')
    durableWrite(jobPath, JSON.stringify({ run, attempt, input, owner: process.pid, ownerStart } satisfies Job))
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', guardianPath, '--job', jobPath], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', leaseFd],
      })
      let previous = 0
      const observe = () => {
        if (!this.observe) return
        try {
          const info = JSON.parse(readFileSync(join(dir, 'activity.json'), 'utf8')) as { seq: number; detail: string }
          if (info.seq > previous) { previous = info.seq; this.observe(run, attempt, info.detail) }
        } catch { /* Событие ещё не записано либо попытка уже завершилась. */ }
      }
      const poll = setInterval(observe, 750)
      child.once('error', () => {
        clearInterval(poll)
        resolve({ ok: false, kind: 'environment', reason: 'Не запустился процесс защиты рабочей копии' })
      })
      child.once('exit', () => {
        clearInterval(poll)
        observe()
        try {
          resolve(this.recover(run, attempt) ?? { ok: false, kind: 'interrupted', reason: 'Защищённый процесс остановлен без сохранённого результата' })
        } catch (error) {
          reject(error)
        }
      })
    })
  }
  recover(run: Run, attempt: Attempt): Outcome | undefined {
    const dir = attemptDir(run, attempt.id)
    const manifest = join(dir, 'process.json')
    if (existsSync(manifest)) {
      const m = JSON.parse(readFileSync(manifest, 'utf8')) as Manifest
      if (!Number.isInteger(m.group) || m.group < 2 || !m.boot || !m.start) throw new Error('Неизвестна идентичность предыдущего процесса')
      if (m.boot === bootId() && survivors(m.group).length) {
        throw new Error(`Ещё жив процесс предыдущей попытки ${attempt.id} (группа ${m.group}). Запись не возобновлена.`)
      }
    }
    const result = join(dir, 'result.json')
    return existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) as Outcome : undefined
  }
}

function sanitized(raw: unknown): unknown {
  if (typeof raw === 'string') return redact(redactCodex(raw))
  if (Array.isArray(raw)) return raw.map(sanitized)
  if (raw && typeof raw === 'object') return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, sanitized(v)]))
  return raw
}
function boundedTail(current: string, chunk: Buffer, max: number): string {
  return (current + chunk.toString('utf8')).slice(-max)
}
interface CommandOutput { code: number | null; stdout: string; stderr: string; failed?: string; timeout: boolean }
function captureProcess(argv: string[], cwd: string, stdin: string, timeout: number, stop: () => boolean, env = process.env, onLine?: (line: string) => void): Promise<CommandOutput> {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: [...fdOptions()] })
    let stdout = '', stderr = '', failed: string | undefined, timeoutHit = false
    const expires = Date.now() + timeout
    let terminatedAt: number | undefined
    const monitor = setInterval(() => {
      if (!stop() && Date.now() < expires) return
      if (!stop()) timeoutHit = true
      terminatedAt ??= Date.now()
      const signal = Date.now() - terminatedAt >= 500 ? 'SIGKILL' : 'SIGTERM'
      for (const p of survivors(process.pid, process.pid)) {
        try { process.kill(p.pid, signal) } catch { /* Процесс мог завершиться между чтением и сигналом. */ }
      }
      if (Date.now() - terminatedAt >= 5000) {
        clearInterval(monitor)
        resolve({ code: null, stdout, stderr, failed, timeout: timeoutHit })
      }
    }, 75)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let rest = ''
    child.stdout?.on('data', (data: string) => {
      stdout = (stdout + data).slice(-4_000_000)
      if (!onLine) return
      const lines = (rest + data).split('\n')
      rest = lines.pop()!.slice(-200_000)
      for (const line of lines) onLine(line)
    })
    child.stderr?.on('data', (data: Buffer) => { stderr = boundedTail(stderr, data, 240_000) })
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
    child.once('error', err => { failed = (err as NodeJS.ErrnoException).code ?? 'spawn' })
    child.once('close', code => {
      clearInterval(monitor)
      resolve({ code, stdout, stderr, failed, timeout: timeoutHit })
    })
  })
}
async function cleanGroup() {
  let alive = survivors(process.pid, process.pid)
  let rounds = 0
  while (alive.length) {
    if (rounds >= 30) throw new Error('Предыдущие процессы ещё удерживают рабочую копию после сигнала остановки')
    for (const p of alive) {
      try { process.kill(p.pid, rounds < 4 ? 'SIGTERM' : 'SIGKILL') } catch { /* Процесс уже закрыт. */ }
    }
    rounds++
    await sleep(100)
    alive = survivors(process.pid, process.pid)
  }
}
function checkEnv(artifacts: string, cwd: string, temp: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|LANG|LC_\w+|TZ|TERM|CI|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|SYSTEMROOT)$/.test(k)))
  return { ...env, PATH: dirname(process.execPath) + ':' + (env.PATH ?? '/usr/bin:/bin'), HOME: cwd, TMPDIR: temp, AUTOPILOT_ARTIFACTS: artifacts, CI: '1' }
}
function sandboxCommand(argv: string[], cwd: string, artifacts: string, temp: string): string[] {
  const hidden = new Set([process.env.CODEX_HOME ?? join(homedir(), '.codex'), ...[
    '.ssh', '.aws', '.gnupg', '.config/gh', '.config/gcloud', '.config/op', '.local/state', '.kube', '.docker',
  ].map(p => join(homedir(), p)), '/run/user'])
  const masks = Array.from(hidden).filter(p => p === '/run/user' || p.startsWith(homedir() + '/'))
    .filter(p => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() && !cwd.startsWith(p + '/') && !artifacts.startsWith(p + '/'))
    .flatMap(p => ['--tmpfs', p])
  const gpu = existsSync('/dev/dri') ? readdirSync('/dev/dri').filter(n => /^renderD\d+$/.test(n))
    .flatMap(n => ['--dev-bind-try', '/dev/dri/' + n, '/dev/dri/' + n]) : []
  return ['bwrap', '--unshare-net', '--unshare-pid', '--die-with-parent', '--sync-fd', String(leaseFd), '--ro-bind', '/', '/', '--dev', '/dev',
    ...gpu, '--proc', '/proc', ...masks, '--bind', cwd, cwd, '--bind', artifacts, artifacts, '--bind', temp, temp, '--chdir', cwd, '--', ...argv]
}

async function verifiedChecks(job: Job, artifacts: string, stop: () => boolean, remaining: () => number): Promise<CheckResult[]> {
  const { run, attempt, input } = job
  if (attempt.role !== 'qa' || !attempt.tree) return []
  const checks = input.checks ?? run.checks
  const result: CheckResult[] = []
  const expected = [{ label: 'Git diff --check', argv: ['git', 'diff', '--check'] }, ...(checks.length ? [...run.setup, ...checks] : [])]
  const prior = run.attempts.findLast(a => a.role === 'qa' && a.id !== attempt.id && a.tree === attempt.tree && (a.checkRevision ?? 0) === (attempt.checkRevision ?? 0) &&
    a.outcome?.checks?.length === expected.length && a.outcome.checks.every((c, i) =>
      c.status === 'pass' && c.exitCode === 0 && c.label === expected[i].label && JSON.stringify(c.argv) === JSON.stringify(expected[i].argv)))
  // Delivery commands can depend on host tooling beyond the snapshot. Only the pinned probes have a reusable identity.
  if (!run.delivery && prior?.outcome) {
    try {
      const files = (prior.outcome.artifacts ?? []).filter(name => name !== 'qa-commands.txt')
      const cached = new Map(files.map(name => [name, readArtifact(run, prior.id, name)]))
      const results = prior.outcome.checks!
      if (results.every(c => cached.has(c.artifact))) {
        for (const [name, bytes] of cached) {
          if (/\.(?:txt|log|json)$/i.test(name)) durableWrite(join(artifacts, name), `Сохранённая проверка снимка из ${prior.id}\n` + bytes.toString('utf8'))
          else writeFileSync(join(artifacts, name), bytes, { flag: 'wx', mode: 0o600 })
        }
        return results
      }
    } catch { /* Если нужный артефакт исчез, наблюдаем проверку заново. */ }
  }
  const baseTree = git(run.repo, ['rev-parse', run.base + '^{tree}'])
  const diff = spawnSync('git', ['-C', run.repo, '--no-pager', 'diff', '--no-ext-diff', '--check', baseTree, attempt.tree], {
    encoding: 'utf8', timeout: Math.max(100, remaining()), maxBuffer: 400_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const diffLog = 'snapshot-diff-check.txt'
  durableWrite(join(artifacts, diffLog), redact(redactCodex(`Снимок ${attempt.tree}\nКод выхода: ${diff.status}\n${diff.stdout ?? ''}\n${diff.error ? publicError(diff.error) : diff.stderr ?? ''}`)))
  result.push({ label: 'Git diff --check', argv: ['git', 'diff', '--check'], exitCode: diff.status,
    status: diff.status === 0 ? 'pass' : diff.error ? 'error' : 'fail', artifact: diffLog })
  if (!checks.length) return result
  const checkout = join(attemptDir(run, attempt.id), 'command-checkout')
  materialize(run, attempt.tree, checkout)
  // Chromium использует Unix-сокеты, поэтому временная папка должна иметь короткий путь.
  const temp = mkdtempSync('/tmp/at-')
  try {
    for (const [i, command] of [...run.setup, ...checks].entries()) {
      if (stop()) break
      const log = `check-${i + 1}.txt`
      const started=Date.now()
      const argv=run.delivery ? ['bwrap','--unshare-all','--die-with-parent','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--dev','/dev','--proc','/proc','--bind',checkout,checkout,'--bind',artifacts,artifacts,'--bind',temp,temp,'--chdir',checkout,'--',...command.argv] : sandboxCommand(command.argv, checkout, artifacts, temp)
      const out = await captureProcess(argv, checkout, '',
        Math.max(100, remaining()), stop, checkEnv(artifacts, checkout, temp))
      await cleanGroup()
      let integrityError = /(?:bwrap:|bubblewrap:).*(?:denied|permitted|failed|not found|no such file)/i.test(out.stderr) ? 'Не запустилась изоляция команды проверки'
        : /Socket path too long/.test(out.stdout + out.stderr) ? 'Браузер не открыл Unix-сокет из-за длины пути' : ''
      if (!stop()) {
        try { verifyMaterialization(run, attempt.tree, checkout) }
        catch (error) { integrityError = publicError(error) }
      }
      durableWrite(join(artifacts, log), redact(redactCodex([
        `Снимок ${attempt.tree}`, command.label, `Код выхода: ${out.code}`, out.failed ?? '', integrityError,
        out.stdout.slice(-100_000), out.stderr,
      ].join('\n'))))
      const status = out.timeout ? 'timeout' : out.failed || out.code === null || integrityError ? 'error' : out.code !== 0 ? 'fail' : 'pass'
      const count=out.stdout.match(/(?:^|\n)(?:ℹ |# )?tests (\d+)\b|test result: .*? (\d+) passed/m)
      const tests=count?Number(count[1]??count[2]):undefined
      if(run.delivery && (tests===0||/no tests (?:found|collected)/i.test(out.stdout+out.stderr)))integrityError='Empty test run'
      result.push({ ...command, tests, durationMs:Date.now()-started, exitCode: out.code, status:integrityError?'error':status, artifact: log })
      if(integrityError)break
      if (status !== 'pass') break
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
    rmSync(checkout, { recursive: true, force: true })
  }
  return result
}
function listArtifacts(root: string): string[] {
  return readdirSync(root).filter(name => {
    if (!artifactName.test(name) || !/\.(?:txt|log|json|png|jpe?g|webp|webm|mp4)$/i.test(name)) return false
    const s = lstatSync(join(root, name))
    if (!s.isFile() || s.size > artifactLimit || s.nlink !== 1) return false
    if (/\.(?:txt|log|json)$/i.test(name)) {
      if (s.size > 500_000) return false
      durableWrite(join(root, name), redact(redactCodex(readFileSync(join(root, name), 'utf8'))))
    }
    return true
  }).slice(0, 100)
}
async function worker(jobPath: string): Promise<void> {
  fstatSync(leaseFd)
  const job = JSON.parse(readFileSync(jobPath, 'utf8')) as Job
  const { run, attempt, input } = job
  const dir = attemptDir(run, attempt.id)
  const self = proc(process.pid)
  if (self?.group !== process.pid || self.session !== process.pid) throw new Error('Внешний процесс не изолирован в собственной группе')
  if (run.mode === 'fixture' && run.goal === 'окно старта' && attempt.role === 'pm') {
    durableWrite(join(dir, 'fixture-before-manifest'), 'Файловая блокировка унаследована')
    await sleep(900)
  }
  durableWrite(join(dir, 'process.json'), JSON.stringify({ group: self.group, start: self.start, boot: bootId() } satisfies Manifest))
  let stopping = false
  process.on('SIGTERM', () => { stopping = true })
  process.on('SIGINT', () => { stopping = true })
  const stop = () => stopping || proc(job.owner)?.start !== job.ownerStart || proc(job.owner)?.state === 'Z'
  const start = Date.now()
  const remaining = () => run.timeoutMs - (Date.now() - start)
  const artifacts = artifactRoot(run, attempt.id)
  mkdirSync(artifacts, { recursive: true, mode: 0o700 })
  const schemaPath = join(dir, 'schema.json'), outputPath = join(dir, '.final-message')
  let outcome: Outcome
  try {
    if (stop()) throw new Error('Рантайм остановлен до старта дочернего процесса')
    const checks = await verifiedChecks(job, artifacts, stop, remaining)
    if (stop()) outcome = { ok: false, kind: 'interrupted', reason: 'Рантайм остановлен во время проверки', checks }
    else if (checks.some(c => c.status === 'error' || c.status === 'timeout') ||
      checks.slice(1, run.setup.length + 1).some(c => c.status !== 'pass')) {
      const dead = checks.find(c => c.status !== 'pass')!
      outcome = { ok: false, kind: dead.status === 'timeout' ? 'timeout' : 'environment',
        reason: 'Не выполнена подготовка или изоляция проверки: ' + dead.label, checks }
    }
    else if (remaining() <= 0) outcome = { ok: false, kind: 'timeout', reason: 'Истёк лимит времени попытки', checks }
    else {
      const independent=run.delivery && attempt.role==='reviewer' && run.mode!=='fixture'
      durableWrite(schemaPath, JSON.stringify(independent?internalSchema:roleSchema(attempt.role)))
      const evidence = checks.length ? '\n\nФактические результаты рантайма:\n' + JSON.stringify(checks.map(c => ({
        label: c.label, status: c.status, exitCode: c.exitCode, excerpt: readFileSync(join(artifacts, c.artifact), 'utf8').slice(-6500),
      }))) : ''
      const qaDesk = attempt.role === 'qa' && run.mode !== 'fixture' ? join(dir, 'qa-work') : undefined
      if (qaDesk) mkdirSync(qaDesk, { recursive: true, mode: 0o700 })
      const callRoot = qaDesk ?? input.cwd
      const qaContext = qaDesk
        ? `QA: снимок материалов доступен только для чтения в ${input.cwd}. У него намеренно нет метаданных Git. Читай файлы и запускай команды с рабочим каталогом снимка. Текущий каталог — отдельная рабочая папка CLI, а артефакты складывай только в ${artifacts}.\n\n`
        : ''
      const call = run.mode === 'fixture'
        ? { argv: [process.execPath, fileURLToPath(new URL('../tests/fixture-agent.ts', import.meta.url)), jobPath, outputPath], stdin: '' }
        : codexJob({ cwd: callRoot, artifacts, schemaPath, outputPath, model: attempt.model, write: attempt.role === 'implementer', artifactsOnly: attempt.role === 'qa', prompt: qaContext + input.prompt + evidence })
      const argv = run.mode === 'fixture' ? call.argv : [
        'bwrap', '--unshare-pid', '--die-with-parent', '--sync-fd', String(leaseFd),
        ...(run.delivery ? ['--ro-bind','/usr','/usr','--ro-bind','/etc','/etc','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--dev','/dev','--tmpfs','/tmp',
          '--bind',callRoot,callRoot,'--bind',dir,dir,'--bind',process.env.CODEX_HOME??join(homedir(),'.codex'),process.env.CODEX_HOME??join(homedir(),'.codex')]
          : ['--bind', '/', '/', '--dev-bind', '/dev', '/dev']), '--proc', '/proc',
        ...(attempt.role === 'qa' ? ['--ro-bind', input.cwd, input.cwd] : []),
        '--', ...call.argv,
      ]
      let seq = 0
      const activity = (line: string) => {
        try {
          const event = JSON.parse(line) as { type?: string; item?: { type?: string; command?: string } }
          const detail = event.type === 'thread.started' ? 'Сессия Codex запущена'
            : event.type === 'item.started' && event.item?.type === 'command_execution' && typeof event.item.command === 'string'
              ? 'Команда: ' + redact(redactCodex(event.item.command)).slice(0, 170)
              : event.type === 'item.completed' && event.item?.type === 'file_change' ? 'Codex закончил операцию с файлами'
              : undefined
          if (detail) durableWrite(join(dir, 'activity.json'), JSON.stringify({ seq: ++seq, detail }))
        } catch { /* Терминальный парсер отдельно проверяет целостность потока. */ }
      }
      const env=run.delivery?Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|LANG|HOME|CODEX_HOME|USER|TERM|TZ|LC_\w+)$/.test(k))):process.env
      const out = await captureProcess(argv, callRoot, call.stdin, remaining(), stop, env, activity)
      await cleanGroup()
      const final = existsSync(outputPath) && statSync(outputPath).size <= 512_000 ? readFileSync(outputPath, 'utf8') : ''
      const parsed = parseCodex(out.stdout, final, out.code, out.stderr)
      const review=independent ? parsed.value : undefined
      if(independent && new Ajv().validate(internalSchema,review)){
        const v=review as {verdict:string;findings:{blocking:boolean}[];verified:string[]}
        const blocking=v.findings.some(f=>f.blocking)
        if(v.verdict==='BLOCKED'||v.verdict==='REQUEST_CHANGES'&&blocking||v.verdict==='APPROVE'&&!blocking&&v.verified.some(x=>x.trim()))
          parsed.value={verdict:v.verdict==='BLOCKED'?'blocked':blocking?'fail':'pass',summary:v.verdict,
            findings:v.findings.map(f=>JSON.stringify(f)),evidence:v.verified}
      } else if(independent) parsed.value=undefined
      const metadata = { checks, review:review && sanitized(review), session: parsed.session, actions: parsed.actions.map(({ command, exitCode }) => ({ command, exitCode })) }
      if (out.timeout) outcome = { ...metadata, ok: false, kind: 'timeout', reason: 'Истёк лимит времени попытки' }
      else if (stop()) outcome = { ...metadata, ok: false, kind: 'interrupted', reason: 'Рантайм остановлен во время работы Codex' }
      else if (out.failed || /^bwrap:/m.test(out.stderr)) outcome = { ...metadata, ok: false, kind: 'environment', reason: 'Не запустился исполняемый файл Codex' }
      else if (parsed.kind) outcome = { ...metadata, ok: false, kind: parsed.kind, reason: parsed.reason }
      else if (!validRoleResult(attempt.role, parsed.value)) outcome = { ...metadata, ok: false, kind: 'invalid', reason: 'Финальный ответ не соответствует схеме роли' }
      else {
        const value = sanitized(parsed.value)
        outcome = { ...metadata, ok: true, value }
        if (attempt.role === 'qa' && parsed.actions.length) {
          durableWrite(join(artifacts, 'qa-commands.txt'), `Снимок ${attempt.tree}\n` + JSON.stringify(parsed.actions, null, 2))
        }
      }
    }
  } catch (error) {
    outcome = { ok: false, kind: stop() ? 'interrupted' : 'environment', reason: publicError(error) }
  } finally {
    await cleanGroup()
    rmSync(outputPath, { force: true })
    rmSync(jobPath, { force: true })
  }
  outcome.artifacts = listArtifacts(artifacts)
  durableWrite(join(dir, 'result.json'), JSON.stringify(outcome))
}
if (process.argv[2] === '--job' && process.argv[3] && /^guardian\.(ts|js)$/.test(basename(process.argv[1]))) {
  await worker(process.argv[3]).catch(() => { process.exit(1) })
}
