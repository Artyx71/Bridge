import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative } from 'node:path'
import { profiles, stamp } from './domain.ts'
import type { Command, Models, Profile, Project, Run } from './domain.ts'
import { redact } from './safety.ts'
import { git } from './workspace.ts'
import type { Store } from './storage.ts'
import type { Runner } from './runner.ts'

export interface RunOptions {
  delivery?: NonNullable<Run['delivery']> & { id:string; parent:string }
  goal: string
  models?: Models
  checks?: Command[]
  setup?: Command[]
  gates?: string[]
  finalApproval?: string
  timeoutMs?: number
  maxRetries?: number
  mode?: Run['mode']
}
export const modelPattern = /^[\w][\w./:@+-]{0,149}$/
export const idPattern = /^[a-f0-9-]{36}$/
export const clean = (s: string) => redact(s.trim())
export function modelSettings(values: string[]): Models {
  const models: Models = {}
  for (const value of values) {
    const index = value.indexOf('=')
    const profile = value.slice(0, index) as Profile
    const model = value.slice(index + 1)
    if (index < 0 || !profiles.includes(profile) || !modelPattern.test(model)) throw new Error('Укажите --model профиль=идентификатор')
    models[profile] = model
  }
  return models
}
export function parseCommands(values: string[]): Command[] {
  return values.map(value => {
    let argv: unknown
    try { argv = JSON.parse(value) } catch { throw new Error('Команда должна быть JSON-массивом аргументов') }
    if (!Array.isArray(argv) || !argv.length || argv.length > 30 || argv.some(a => typeof a !== 'string' || a.includes('\0') || a.length > 1000)
      || !argv[0]) throw new Error('Команда должна быть непустым JSON-массивом строк')
    if (argv.some(a => redact(a) !== a) || redact(argv.join(' ')) !== argv.join(' ')) throw new Error('Не передавайте секреты в аргументах команды')
    return { label: argv.join(' '), argv }
  })
}
export function createRun(store: Store, project: Project, options: RunOptions): Run {
  if (!options.goal.trim() || options.goal.length > 64000) throw new Error('Цель должна содержать от 1 до 64 000 символов')
  const id = options.delivery?.id ?? randomUUID()
  const at = stamp()
  const repo = project.passport.root
  const fromRepo = relative(repo, store.home)
  if (!fromRepo || (!fromRepo.startsWith('../') && fromRepo !== '..' && !isAbsolute(fromRepo))) {
    throw new Error('Хранилище трекера должно находиться вне checkout целевого проекта')
  }
  const base = options.delivery?.parent ?? git(repo, ['rev-parse', '--verify', 'HEAD'])
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const dir = join(store.home, 'runs', id)
  const run: Run = {
    id, repo, dir, delivery: options.delivery, worktree: join(dir, 'worktree'), branch: `autopilot/${id}`, base,
    goal: clean(options.goal), passport: { ...project.passport, head: base, branch },
    status: 'queued', paused: false, tasks: [], attempts: [], decisions: [], notes: [],
    models: { ...project.models, ...options.models }, checks: options.checks ?? project.checks, setup: options.setup ?? project.setup,
    requiredGates: [...new Set((options.gates ?? []).map(clean).filter(Boolean))],
    finalApproval: options.finalApproval && clean(options.finalApproval),
    timeoutMs: options.timeoutMs ?? 900_000, maxRetries: options.maxRetries ?? 2,
    finalGeneration: 0, createdAt: at, updatedAt: at, mode: options.mode ?? 'codex',
  }
  store.create(run)
  return run
}

export function updateRunChecks(store: Store, id: string, checks: Command[] | undefined, setup: Command[] | undefined): Run {
  return store.change(id, 'user.checks', run => {
    if (run.delivery) throw Error('Delivery checks are profile-owned')
    if (run.status === 'done' || run.status === 'running' && !run.paused
      || run.attempts.some(a => a.status === 'intent' || a.status === 'running')) {
      throw new Error('Сначала поставьте запуск на паузу и дождитесь завершения активных попыток')
    }
    const next = { checks: checks ?? run.checks, setup: setup ?? run.setup }
    if (JSON.stringify(next.checks) === JSON.stringify(run.checks) &&
      JSON.stringify(next.setup) === JSON.stringify(run.setup)) return
    run.checks = next.checks
    run.setup = next.setup
    run.checkRevision = (run.checkRevision ?? 0) + 1
  }, 'Изменена конфигурация следующих проверок QA')
}

export type Action = { action: 'pause' | 'resume' | 'approve' | 'clarify' | 'rework' | 'model'; taskId?: string; decisionId?: string; text?: string; model?: string; choice?: string }
const actions: Action['action'][] = ['pause', 'resume', 'approve', 'clarify', 'rework', 'model']
export function parseAction(raw: unknown): Action {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Некорректное действие')
  const a = raw as Action
  if (!actions.includes(a.action)) throw new Error('Неизвестное действие')
  for (const [k,v] of Object.entries(a)) {
    if (!['action', 'taskId', 'decisionId', 'text', 'model', 'choice'].includes(k) || typeof v !== 'string' || v.length > 8000) {
      throw new Error('Недопустимый параметр действия')
    }
  }
  return a
}

export function changeByUser(store: Store, id: string, a: Action): Run {
  return store.change(id, 'user.' + a.action, run => {
    const at = stamp()
    const task = a.taskId && run.tasks.find(t => t.id === a.taskId)
    if (a.taskId && !task) throw new Error('Задача не найдена')
    if (a.action === 'pause') {
      if (run.status !== 'done') run.paused = true
    } else if (a.action === 'resume') {
      if (run.status !== 'done') run.paused = false
    } else if (a.action === 'approve') {
      const decision = run.decisions.find(d => d.id === a.decisionId)
      if (!decision || decision.status === 'superseded') throw new Error('Это решение больше не актуально')
      if (decision.status === 'approved') return
      const choice = a.choice ?? decision.recommendation
      if (!decision.options.includes(choice)) throw new Error('Выберите предложенный вариант')
      decision.status = 'approved'
      decision.approvedAt = at
      decision.choice = choice
    } else if (a.action === 'model') {
      if (run.status === 'done') throw new Error('Запуск уже завершён')
      if (!task || (a.model && !modelPattern.test(a.model))) throw new Error('Модель следующей попытки недействительна')
      task.overrideModel = a.model || undefined
    } else {
      const text = clean(a.text ?? '')
      if (!text) throw new Error('Введите текст уточнения')
      if (a.action === 'clarify') {
        run.notes.push({ at, text, taskId: a.taskId, kind: 'clarification' })
        return
      }
      if (run.status === 'done') throw new Error('Ветка уже зафиксирована. Для дополнительных правок начните новый запуск')
      if (!task) throw new Error('Выберите задачу для переделки')
      run.notes.push({ at, text, taskId: a.taskId, kind: 'rework' })
      const affected = new Set([task.id])
      let size = 0
      while (size !== affected.size) {
        size = affected.size
        for (const t of run.tasks) if (t.dependsOn.some(d => affected.has(d))) affected.add(t.id)
      }
      for (const t of run.tasks) if (affected.has(t.id)) {
        t.generation++
        t.status = t.id === task.id ? 'ready' : 'planned'
        t.tree = undefined
        t.before = undefined
        t.reason = undefined
        if (t.id === task.id) t.remark = text
      }
      for (const d of run.decisions) if (d.taskIds[0] === '@final' || affected.has(d.taskIds[0])) d.status = 'superseded'
      run.finalTree = undefined
      run.finalGeneration++
      run.reason = undefined
      run.status = 'queued'
    }
  }, a.taskId ?? a.decisionId ?? '')
}
export function useAction(store: Store, runner: Runner, id: string, a: Action): Run {
  if (store.get(id).delivery) throw Error('Use delivery controls')
  const run = changeByUser(store, id, a)
  if (!run.paused && run.status !== 'done' && ['resume', 'approve', 'rework'].includes(a.action)) {
    // Ответ API возвращается до синхронных операций Git с большим снимком.
    setImmediate(() => void runner.start(id, a.action === 'resume').catch(error => {
      store.change(id, 'run.error', current => {
        current.status = 'blocked'
        current.reason = clean(error instanceof Error ? error.message : String(error)).slice(0, 1000)
      })
    }))
  }
  return run
}
