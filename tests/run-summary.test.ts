import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Attempt, Decision, Outcome, Run, Task } from '../src/domain.ts'
import { checkResults, currentAttempt, decisionDetails, mediaEvidence, summarizeRun } from '../web/run-summary.ts'

const tree = 'a'.repeat(40)
const another = 'b'.repeat(40)
const task: Task = {
  id: 'dive', title: 'Переход от буя', description: 'Проверить вид', criteria: [], dependsOn: [],
  gate: 'Первый живой 3D-фрагмент', profile: 'visual', status: 'checking', generation: 2, tree,
}
const pass = { verdict: 'pass', summary: 'Вид подтверждён', findings: [], evidence: [] }
function attempt(role: Attempt['role'], outcome: Outcome = { ok: true, value: pass }, overrides: Partial<Attempt> = {}): Attempt {
  return { id: role, role, taskId: task.id, tree, status: 'succeeded', startedAt: '', generation: 2, checkRevision: 3, outcome, ...overrides }
}
const decision: Decision = {
  id: 'visual', title: task.gate, tree, reason: 'Пользователь проверяет изображение', taskIds: [task.id],
  status: 'pending', options: ['Одобрить'], recommendation: 'Одобрить', evidence: [], createdAt: '',
}
function fixture(overrides: Partial<Run> = {}): Run {
  return { id: 'run', repo: '/repo', dir: '/root', worktree: '/worktree', branch: 'autopilot/run', base: 'c'.repeat(40),
    goal: 'Цель', passport: { root: '/repo', head: '', branch: 'main', manifests: [], instructions: [], ci: [], workflows: [], checks: [], notes: [] },
    status: 'waiting', paused: false, tasks: [{ ...task }], attempts: [attempt('qa'), attempt('reviewer')],
    decisions: [{ ...decision }], notes: [], models: {}, checks: [], setup: [], requiredGates: [], timeoutMs: 1000, maxRetries: 0,
    finalGeneration: 0, workspaceTree: tree, checkRevision: 3, createdAt: '', updatedAt: '', mode: 'fixture', ...overrides }
}

test('Актуальные QA и ревью дают ссылку на решение, но не закрывают задачу и не возобновляют запуск', () => {
  const run = fixture()
  const summary = summarizeRun(run, true, true)
  assert.equal(summary.kind, 'decision')
  assert.equal(summary.checks.qa?.verdict, 'pass')
  assert.equal(summary.checks.reviewer?.verdict, 'pass')
  assert.deepEqual(summary.action, { kind: 'decision', id: decision.id, label: 'Открыть решение' })
  assert.equal(run.tasks[0].status, 'checking')
  assert.equal(run.decisions[0].status, 'pending')
})

test('Устаревшие дерево, поколение и конфигурация QA не дают принять прежнее решение', async t => {
  for (const [label, change] of [
    ['другое дерево', { tree: another }], ['другое поколение', { generation: 1 }],
    ['прежняя конфигурация', { checkRevision: 2 }],
  ] as const) {
    await t.test(label, () => {
      const qa = attempt('qa', undefined, change)
      const run = fixture({ attempts: [qa, attempt('reviewer')] })
      assert.equal(currentAttempt(run, qa), false)
      assert.equal(checkResults(run, task.id, tree).qa, undefined)
      assert.equal(decisionDetails(run, decision).current, false)
      assert.equal(summarizeRun(run, true, false).action?.kind, 'task')
    })
  }
})

test('Проверки независимой задачи не обесцениваются снимком рабочего дерева другой задачи', () => {
  const run = fixture({ workspaceTree: another, status: 'running' })
  assert.equal(decisionDetails(run, decision).current, true)
  assert.equal(summarizeRun(run, true, true).kind, 'decision')
})

test('Конкретный отказ в ревью открывает переделку, техническая ошибка не предлагает слепой повтор', () => {
  const blocked = { ...task, status: 'blocked' as const, tree: undefined, before: tree }
  const rejected = attempt('reviewer', { ok: true, value: {
    ...pass, verdict: 'fail', findings: ['Маркер сохраняется после resize'],
  } })
  const run = fixture({ tasks: [blocked], status: 'blocked', decisions: [], attempts: [attempt('qa'), rejected] })
  const result = summarizeRun(run, true, false)
  assert.equal(result.kind, 'result')
  assert.equal(result.reason, 'Маркер сохраняется после resize')
  assert.equal(result.blockedProof?.attempt.id, rejected.id)
  assert.deepEqual(result.action, { kind: 'task', id: task.id, label: 'Попросить переделать', rework: true })

  const failing = attempt('qa', { ok: false, kind: 'environment', reason: 'Не работает изоляция QA' }, { status: 'failed' })
  const technical = summarizeRun({ ...run, attempts: [failing] }, true, false)
  assert.equal(technical.kind, 'technical')
  assert.match(technical.next, /bubblewrap/)
  assert.equal(technical.action?.kind, 'task')
  assert.equal(technical.checks.qa, undefined)
})

test('Технический итог проверочной команды важнее текста успешного QA', () => {
  const check = { label: 'npm test', argv: ['npm', 'test'] }
  const qa = attempt('qa', { ok: true, value: pass, checks: [{ ...check, exitCode: 1, status: 'fail', artifact: 'check.txt' }] })
  const run = fixture({ checks: [check], attempts: [qa, attempt('reviewer')] })
  assert.equal(checkResults(run, task.id, tree).qa?.verdict, 'fail')
  assert.equal(decisionDetails(run, decision).current, false)
})

test('Остановка, пауза, активность, офлайн и завершение различаются по действию', () => {
  const run = fixture({ status: 'running', decisions: [], attempts: [
    attempt('qa'), attempt('reviewer', undefined, { status: 'interrupted', outcome: undefined }),
  ] })
  const stopped = summarizeRun(run, true, false)
  assert.equal(stopped.action?.label, 'Продолжить проверку')
  assert.equal(stopped.checks.qa?.verdict, 'pass')
  assert.equal(summarizeRun({ ...run, paused: true }, true, false).title, 'На паузе')
  assert.equal(summarizeRun({ ...run, paused: true }, true, true).title, 'Пауза запрошена')
  assert.equal(summarizeRun(run, true, true).action?.kind, 'task')
  assert.equal(summarizeRun(run, false, false).action, undefined)
  assert.equal(summarizeRun({ ...run, status: 'done' }, true, false).action?.kind, 'git')
})

test('Ссылки на кадры привязаны к попытке и не строятся из строки решения', () => {
  const qa = attempt('qa', { ok: true, value: pass, artifacts: ['check.txt', 'dive-portrait-waterline.png'] })
  const run = fixture({ attempts: [qa, attempt('reviewer')] })
  const details = decisionDetails(run, { ...decision, evidence: ['ложный-desktop.png'] })
  assert.equal(details.attempts.length, 2)
  assert.deepEqual(mediaEvidence(details.attempts).map(x => [x.attempt.id, x.file, x.label]),
    [['qa', 'dive-portrait-waterline.png', 'Кадр · мобильный · ватерлиния']])
})

test('Отказ итогового ревью открывает переделку завершающей задачи', () => {
  const run = fixture({
    status: 'blocked', finalTree: tree, finalGeneration: 1, decisions: [],
    tasks: [{ ...task, status: 'done' }, { ...task, id: 'exit', title: 'Сверить итог', dependsOn: [task.id], status: 'done' }],
    attempts: [attempt('reviewer', { ok: true, value: {
      ...pass, verdict: 'fail', findings: ['Не сходятся итоговые данные'],
    } }, { taskId: '@final', generation: 1 })],
  })
  const summary = summarizeRun(run, true, false)
  assert.equal(summary.kind, 'result')
  assert.equal(summary.reason, 'Не сходятся итоговые данные')
  assert.deepEqual(summary.action, { kind: 'task', id: 'exit', label: 'Попросить переделать', rework: true })
})
