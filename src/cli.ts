#!/usr/bin/env node
import { delivery } from './delivery-cli.ts'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { capabilities, codexJob, configuredDefaultModel, parseCodex } from './codex.ts'
import { Guardian, leaseCommand } from './guardian.ts'
import { createHttp } from './http.ts'
import { Runner } from './runner.ts'
import { changeByUser, createRun, idPattern, modelSettings, parseAction, parseCommands, updateRunChecks } from './service.ts'
import { publicError } from './safety.ts'
import { Store } from './storage.ts'
import { git, inspectProject } from './workspace.ts'
import type { Project } from './domain.ts'

const cliFile = fileURLToPath(import.meta.url)
const defaultHome = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'autopilot-tracker')
const usage = `Локальный Autopilot
  delivery init|doctor|scan|plan|simulate|start|pause|resume|status|queue|review|reconcile|artifacts|retry|handshake|stop
    [--project JSON] [--repo ПАПКА] [--issue N] [--once] [--foreground] [--dry-run | --apply] [--json]
  init --repo ПАПКА [--probe] [--model standard=ИМЯ] [--check '["npm","run","check"]']
  run --repo ПАПКА "Цель" | --spec ФАЙЛ
      [--gate "Этап"] [--final-approval "Финал"] [--model профиль=ИМЯ]
      [--setup '["npm","ci"]'] [--check '["npm","test"]'] [--foreground]
  open [ID]   Возвращает URL доски и запускает рантайм
  resume ID [--foreground]
  status [ID]   Состояние из SQLite, сервер не нужен
  checks ID --check JSON [--setup JSON]   Исправить конфигурацию проверки остановленного запуска
  act ID --action pause|resume|clarify|rework|approve|model [--task ID] [--decision ID] [--choice ВАРИАНТ] [--text ТЕКСТ] [--next-model ИМЯ]
  serve   Доска на 127.0.0.1 в текущем терминале
  stop    Остановить рантайм, данные не удаляются
Все команды принимают --home ПАПКА --port ЧИСЛО. По умолчанию порт 4583.
`
const options = {
  project:{type:'string'}, issue:{type:'string'}, once:{type:'boolean'}, apply:{type:'boolean'}, 'dry-run':{type:'boolean'},json:{type:'boolean'},
  home: { type: 'string' }, port: { type: 'string' }, repo: { type: 'string' }, spec: { type: 'string' },
  model: { type: 'string', multiple: true }, check: { type: 'string', multiple: true }, setup: { type: 'string', multiple: true },
  gate: { type: 'string', multiple: true }, 'final-approval': { type: 'string' }, timeout: { type: 'string' },
  retries: { type: 'string' }, foreground: { type: 'boolean' }, probe: { type: 'boolean' }, 'no-checks': { type: 'boolean' },
  action: { type: 'string' }, task: { type: 'string' }, decision: { type: 'string' },
  choice: { type: 'string' }, text: { type: 'string' }, 'next-model': { type: 'string' }, help: { type: 'boolean', short: 'h' },
} as const

const print = (value: unknown) => console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
function numeric(raw: string | undefined, fallback: number, min: number, max: number) {
  const number = raw === undefined ? fallback : Number(raw)
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`Укажите целое число в диапазоне ${min}–${max}`)
  return number
}
function call(origin: string, pathname: string, body?: unknown) {
  return fetch(origin + pathname, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json', 'X-Autopilot': 'local' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(body === undefined ? 2500 : 15000),
  })
}
async function request(origin: string, path: string, body?: unknown) {
  const res = await call(origin, path, body)
  const data = await res.json() as { error?: string; instance?: string }
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
  return data
}
function withLease(home: string, args: string[], detached: boolean, log?: number) {
  return spawn('sh', ['-c', leaseCommand, 'autopilot-lease', join(home, args[0]==='_delivery'?'delivery.lock':'runtime.lock'),
    process.execPath, '--disable-warning=ExperimentalWarning', cliFile, ...args], {
    stdio: detached ? ['ignore', log ?? 'ignore', log ?? 'ignore'] : 'inherit', detached,
  })
}
async function ensureDaemon(home: string, port: number, instance: string) {
  const origin = `http://127.0.0.1:${port}`
  const connected = async () => {
    let identity: string | undefined
    try { identity = (await request(origin, '/api/health')).instance } catch { return false }
    if (identity !== instance) throw new Error('Порт уже обслуживает другое хранилище')
    return true
  }
  if (await connected()) return
  const path = join(home, 'runtime.log')
  const log = openSync(path, 'a', 0o600)
  const child = withLease(home, ['_serve', '--home', home, '--port', String(port)], true, log)
  closeSync(log)
  let exit: number | null | undefined, failure = ''
  child.once('error', (err) => { failure = publicError(err) })
  child.once('exit', (code) => { exit = code })
  child.unref()
  for (let i = 0; i < 30; i++) {
    await sleep(125)
    if (await connected()) return
    if (failure || exit !== undefined && exit !== 73) break
  }
  if (exit === 73) throw new Error('Рантайм или предыдущий дочерний процесс удерживает блокировку. Дождитесь его остановки или откройте доску на исходном порту.')
  throw new Error(`Loopback-доска не запустилась. ${failure || `Лог: ${path}`}`)
}

async function probe(cwd: string, model?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-probe-'))
  const schemaPath = join(dir, 'schema.json'), outputPath = join(dir, 'final.json')
  try {
    writeFileSync(schemaPath, JSON.stringify({
      type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'],
    }), { mode: 0o600 })
    const job = codexJob({ cwd, artifacts: dir, schemaPath, outputPath, model, write: false,
      prompt: 'Верни только {"ok":true}. Не обращайся к файлам и не запускай команды.' })
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null; timeout: boolean }>(resolveResult => {
      const child = spawn(job.argv[0], job.argv.slice(1), { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = '', stderr = '', timeout = false
      const timer = setTimeout(() => {
        timeout = true
        if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* Процесс уже завершён. */ }
      }, 45000)
      child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout = (stdout + c).slice(-200000) })
      child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr = (stderr + c).slice(-8000) })
      child.stdin.on('error', () => {})
      child.on('error', () => { stderr += 'ENOENT' })
      child.stdin.end(job.stdin)
      child.on('close', code => { clearTimeout(timer); resolveResult({ stdout, stderr, code, timeout }) })
    })
    if (result.timeout) throw new Error('Истёк лимит времени локальной пробы Codex')
    const parsed = parseCodex(result.stdout, existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '', result.code, result.stderr)
    if ((parsed.value as { ok?: unknown } | undefined)?.ok !== true) throw new Error(parsed.reason ?? 'Не получен валидный финальный ответ')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  process.umask(0o077)
  const { positionals, values: v } = parseArgs({ options, allowPositionals: true })
  const [command = 'help', ...args] = positionals
  if (v.help || command === 'help') { print(usage); return }
  const requestedHome = resolve(v.home ?? defaultHome)
  mkdirSync(requestedHome, { recursive: true, mode: 0o700 })
  const home = realpathSync(requestedHome)
  const port = numeric(v.port, 4583, 1024, 65535)
  const origin = `http://127.0.0.1:${port}`
  const instance = createHash('sha256').update(home).digest('hex').slice(0, 20)
  const showBoard = (id?: string) => print(origin + (id ? `/?run=${encodeURIComponent(id)}` : '/'))
  const app = () => ensureDaemon(home, port, instance)
  const inside = (args2: string[]) => new Promise<number>(resolveResult => {
    const child = withLease(home, args2, false)
    if(args2[0]==='_delivery')for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>child.kill(signal))
    child.on('error', err => { console.error(publicError(err)); resolveResult(1) })
    child.on('exit', code => {
      if (code === 73) console.error('Рантайм или дочерний процесс всё ещё удерживает блокировку. Повторный запуск не начат.')
      resolveResult(code ?? 1)
    })
  })
  const id = (value?: string) => {
    if (!value || !idPattern.test(value)) throw new Error('Укажите ID запуска из status')
    return value
  }
  if(command==='delivery' && ['start','reconcile','retry','handshake'].includes(args[0])){
    const flags=['--home',home]
    for(const key of ['project','repo','issue'] as const)if(v[key]!==undefined)flags.push('--'+key,v[key])
    for(const key of ['dry-run','once','foreground','apply'] as const)if(v[key])flags.push('--'+key)
    process.exitCode=await inside(['_delivery',args[0],...flags])
    return
  }
  if (command === 'open') { await app(); showBoard(args[0] && id(args[0])); return }
  if (command === 'serve') { process.exitCode = await inside(['_serve', '--home', home, '--port', String(port)]); return }
  if (command === 'stop') { await request(origin, '/api/stop', {}); print('Сигнал остановки отправлен рантайму'); return }
  const store = new Store(home)
  const guardian = () => new Guardian((run, attempt, detail) =>
    store.event(run.id, 'codex.activity', `${attempt.role} · ${detail}`))
  if (command === '_serve') {
    if (process.env.AUTOPILOT_WRITER_LEASE !== '1') throw new Error('Рантайм требует файловую блокировку')
    const runner = new Runner(store, guardian())
    const stop = () => { server.close(); process.exit(0) }
    const server = createHttp(store, runner, port, instance, stop)
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    await new Promise<void>((fulfilled, rejected) => {
      server.once('error', rejected)
      server.listen(port, '127.0.0.1', fulfilled)
    })
    showBoard()
    return
  }
  try {
    if(command==='delivery'||command==='_delivery'){
      if(command==='_delivery'&&process.env.AUTOPILOT_WRITER_LEASE!=='1')throw Error('Missing delivery lease')
      print(await delivery(store,args[0]??'status',v))
    } else if (command === 'init') {
      const passport = inspectProject(resolve(v.repo ?? process.cwd()))
      const previous = store.project(passport.root)
      const localDefault = configuredDefaultModel()
      const models = { ...(localDefault ? { standard: localDefault } : {}), ...previous?.models, ...modelSettings(v.model ?? []) }
      const project: Project = {
        passport, models,
        checks: v['no-checks'] ? [] : v.check ? parseCommands(v.check) : previous?.checks ?? passport.checks,
        setup: v.setup ? parseCommands(v.setup) : previous?.setup ?? [],
        codex: { state: 'unverified' },
      }
      try {
        project.codex = { ...capabilities(), state: 'unverified' }
        if (v.probe) {
          const candidates = [...new Set([models.orchestrator ?? models.standard, ...Object.values(models)])]
          for (const model of candidates) await probe(passport.root, model)
          project.codex.state = 'verified'
        }
      } catch (error) {
        project.codex.state = 'failed'
        project.codex.reason = publicError(error)
      }
      store.saveProject(project)
      print({ ...project, verify: 'Команды проекта обнаружены. Ни одна из них не запускалась при init.',
        roles: [
          'PM фиксирует обязательные части и точки решения',
          'Оркестратор составляет граф и выбирает разрешённые профили',
          'Исполнитель единственный пишет в отдельной копии',
          'QA и ревьюер проверяют один снимок независимо',
          'Техлид подключается при сложном или повторяющемся дефекте',
        ],
        next: {
          task: 'Короткую цель передайте в кавычках. Для подробной создайте task.md в любом удобном месте и передайте его через --spec.',
          run: 'Из корня целевого Git-проекта: autopilot run --spec /путь/к/task.md',
          dashboard: 'autopilot open',
          recovery: 'autopilot resume ID',
          help: 'Полный путь и шаблон — README.md и examples/task.md в папке трекера',
        } })
    } else if (command === 'run') {
      const root = git(resolve(v.repo ?? process.cwd()), ['rev-parse', '--show-toplevel'])
      const project = store.project(root)
      if (!project) throw new Error('Для checkout ещё не выполнен init')
      if (v.spec && args.length) throw new Error('Передайте цель или --spec, без дублирования')
      const run = createRun(store, project, {
        goal: v.spec ? readFileSync(resolve(v.spec), 'utf8') : args.join(' '),
        models: modelSettings(v.model ?? []), checks: v['no-checks'] ? [] : v.check ? parseCommands(v.check) : undefined,
        setup: v.setup ? parseCommands(v.setup) : undefined, gates: v.gate, finalApproval: v['final-approval'],
        timeoutMs: numeric(v.timeout, 900, 1, 7200) * 1000, maxRetries: numeric(v.retries, 2, 0, 8),
      })
      print({ id: run.id, result: run.goal.slice(0, 650), requiredGates: run.requiredGates, finalApproval: run.finalApproval,
        checks: run.checks.map(c => c.label), branch: run.branch, worktree: run.worktree,
        framing: 'PM зафиксирует обязательные части и критерии до первой правки' })
      if (v.foreground) process.exitCode = await inside(['_resume', run.id, '--home', home])
      else { await app(); await request(origin, `/api/runs/${run.id}/actions`, { action: 'resume' }); showBoard(run.id) }
    } else if (command === 'resume') {
      const runId = id(args[0])
      store.get(runId)
      if (v.foreground) process.exitCode = await inside(['_resume', runId, '--home', home])
      else { await app(); await request(origin, `/api/runs/${runId}/actions`, { action: 'resume' }); showBoard(runId) }
    } else if (command === '_resume') {
      if (process.env.AUTOPILOT_WRITER_LEASE !== '1') throw new Error('Запуск требует файловую блокировку')
      const runId = id(args[0])
      const end = () => process.exit(130)
      process.on('SIGINT', end)
      process.on('SIGTERM', end)
      if (store.get(runId).delivery) throw Error('Use delivery controls')
      changeByUser(store, runId, { action: 'resume' })
      await new Runner(store, guardian()).start(runId, true)
      const run = store.get(runId)
      print({ id: run.id, status: run.status, reason: run.reason, finalCommit: run.finalCommit, branch: run.branch })
      if (run.status === 'blocked') process.exitCode = 1
    } else if (command === 'checks') {
      if (!v.check && !v.setup && !v['no-checks']) throw new Error('Укажите новую конфигурацию проверок')
      const run = updateRunChecks(store, id(args[0]), v['no-checks'] ? [] : v.check ? parseCommands(v.check) : undefined,
        v.setup ? parseCommands(v.setup) : undefined)
      print({ id: run.id, checks: run.checks, setup: run.setup, status: run.status, checkRevision: run.checkRevision })
    } else if (command === 'status') {
      if (args[0]) { const run = store.get(id(args[0])); print({ run, events: store.events(run.id) }) }
      else print(store.list().map(r => ({ id: r.id, repo: r.repo, status: r.status, paused: r.paused, reason: r.reason, finalCommit: r.finalCommit })))
    } else if (command === 'act') {
      const runId = id(args[0])
      const fields = Object.fromEntries(Object.entries({ action: v.action, taskId: v.task, decisionId: v.decision, choice: v.choice, text: v.text, model: v['next-model'] }).filter(([, value]) => value !== undefined))
      const a = parseAction(fields)
      await app()
      await request(origin, `/api/runs/${runId}/actions`, a)
      showBoard(runId)
    } else throw new Error('Неизвестная команда. Справка: autopilot help')
  } finally { store.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch(error => { console.error(publicError(error)); process.exitCode = 1 })
}
