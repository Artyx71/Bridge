import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Attempt, Outcome, PlanResult, Role, Run } from '../src/domain.ts'
import type { Guardian } from '../src/guardian.ts'
import { Runner } from '../src/runner.ts'
import { changeByUser } from '../src/service.ts'
import { Store } from '../src/storage.ts'
import { git } from '../src/workspace.ts'

const pass = { verdict: 'pass', summary: 'Критерии подтверждены', findings: [], evidence: ['node --test'] }
const gitCheck = {
  label: 'Git diff --check', argv: ['git', 'diff', '--check'], exitCode: 0,
  status: 'pass' as const, artifact: 'snapshot-diff-check.txt',
}
const qa: Outcome = {
  ok: true, value: pass, actions: [{ command: 'node --test', exitCode: 0 }], checks: [gitCheck],
  artifacts: [gitCheck.artifact, 'qa-commands.txt'],
}
const handoff: Outcome = {
  ok: true, value: { status: 'changed', summary: 'Правки записаны', remaining: [], doubts: [], backlog: [],
    decision: { question: '', options: [], recommendation: '', evidence: [] } },
}
const planned = (ids: string[]): PlanResult['tasks'] => ids.map(id => ({
  id, title: 'Задача ' + id, description: 'Создать результат ' + id, criteria: ['Результат сохранён'],
  dependsOn: [], gate: '', profile: 'standard',
}))
type Input = Parameters<Guardian['execute']>[2]
type Intercept = (attempt: Attempt, input: Input, index: number) => Outcome | Promise<Outcome> | undefined
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext, tasks: PlanResult['tasks'], opts: Partial<Run> = {}, intercept?: Intercept) {
  const temp = mkdtempSync(join(tmpdir(), 'autopilot-runner-'))
  const repo = join(temp, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Проверка'])
  git(repo, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(repo, 'base.txt'), 'исходная версия\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'Исходный снимок'])
  const base = git(repo, ['rev-parse', 'HEAD'])
  writeFileSync(join(repo, 'base.txt'), 'пользовательские изменения\n')

  const store = new Store(join(temp, 'state'))
  t.after(() => { store.close(); rmSync(temp, { recursive: true, force: true }) })
  const run: Run = {
    id: 'fixture', repo, dir: join(temp, 'run'), worktree: join(temp, 'run', 'checkout'), branch: 'autopilot/fixture', base,
    goal: 'Обновить проект', passport: { root: repo, head: base, branch: 'main', manifests: [], instructions: [],
      ci: [], workflows: [], checks: [], notes: [] },
    status: 'queued', paused: false, tasks: [], attempts: [], decisions: [], notes: [], models: {}, checks: [], setup: [],
    requiredGates: [], timeoutMs: 2000, maxRetries: 2, finalGeneration: 0, mode: 'fixture', createdAt: '', updatedAt: '', ...opts,
  }
  store.create(run)
  const calls: Attempt[] = []
  const count = (role: Role, id: string) => calls.filter(a => a.role === role && a.taskId === id).length
  const guardian: Guardian = {
    async execute(_run, a, input) {
      calls.push(a)
      const n = count(a.role, a.taskId)
      const supplied = await intercept?.(a, input, n)
      if (supplied) return supplied
      switch (a.role) {
        case 'pm': return { ok: true, value: { result: 'Обновлённый проект', deliverables: ['Рабочие файлы'],
          criteria: ['Результат сохранён'], gates: run.requiredGates } }
        case 'orchestrator': return { ok: true, value: { tasks, note: '' } }
        case 'lead': return { ok: true, value: { approach: 'Изолировать правку', risks: [], checks: [] } }
        case 'implementer':
          writeFileSync(join(input.cwd, a.taskId + '.txt'), 'правка ' + n + '\n')
          return handoff
        case 'qa': return qa
        case 'reviewer': return { ok: true, value: pass }
      }
    },
    recover() { return undefined },
  }
  const state = () => store.get(run.id)
  return { run, guardian, store, state, count, runner: () => new Runner(store, guardian) }
}

test('решение держит только зависимые задачи, отказ ревью возвращает работу, итог проходит своё согласование', async t => {
  const tasks = planned(['a', 'b', 'c'])
  tasks[0].gate = 'Первый фрагмент'
  tasks[2].dependsOn = ['a']
  const f = fixture(t, tasks, { requiredGates: [tasks[0].gate], finalApproval: 'Финальный снимок' }, (a, _, index) => {
    if (a.taskId === 'b' && a.role === 'reviewer' && index === 1) {
      return { ok: true, value: { ...pass, verdict: 'fail', findings: ['Нужна вторая правка'] } }
    }
  })
  let runner = f.runner()
  await runner.start(f.run.id)
  assert.equal(f.state().status, 'waiting')
  assert.deepEqual(f.state().tasks.map(t => [t.id, t.status]), [['a', 'checking'], ['b', 'done'], ['c', 'planned']])
  assert.equal(f.count('implementer', 'b'), 2)
  assert.equal(f.count('qa', 'b'), 2)
  const id = f.state().decisions[0].id
  assert.deepEqual(f.state().decisions[0].taskIds, ['a', 'c'])

  runner = f.runner()
  await runner.start(f.run.id, true)
  assert.deepEqual(f.state().decisions.map(d => d.id), [id])
  assert.equal(f.count('qa', 'a'), 1)
  f.store.change(f.run.id, 'user.approved', r => { r.decisions[0].status = 'approved' })
  await runner.start(f.run.id)
  assert.equal(f.state().status, 'waiting')
  assert.equal(f.state().tasks.find(t => t.id === 'c')?.status, 'done')
  assert.equal(f.state().decisions.at(-1)?.taskIds[0], '@final')
  assert.equal(f.state().finalCommit, undefined)
  f.store.change(f.run.id, 'user.approved', r => { r.decisions.at(-1)!.status = 'approved' })
  await runner.start(f.run.id)

  const result = f.state()
  assert.equal(result.status, 'done')
  assert.equal(f.count('qa', '@final'), 1)
  assert.equal(git(f.run.repo, ['rev-parse', f.run.branch]), result.finalCommit)
  assert.equal(git(f.run.repo, ['rev-parse', 'HEAD']), f.run.base)
  assert.equal(readFileSync(join(f.run.repo, 'base.txt'), 'utf8'), 'пользовательские изменения\n')
  assert.equal(git(f.run.repo, ['rev-parse', result.finalCommit + '^{tree}']), result.finalTree)
})

test('одно нажатие запускает одну попытку, при неопределённой живучести писателя правки не проверяются и не перезаписываются', async t => {
  let liveWriter = true
  const f = fixture(t, planned(['a']), {}, (a, input) => {
    if (a.role !== 'implementer') return
    writeFileSync(join(input.cwd, 'a.txt'), 'незакоммиченные правки\n')
    return Promise.reject(new Error('Защищённый писатель ещё может работать'))
  })
  f.guardian.recover = (_, a) => {
    if (a.role === 'implementer' && liveWriter) throw new Error('Писатель ещё жив')
    return undefined
  }
  let runner = f.runner()
  const original = runner.start(f.run.id)
  assert.equal(runner.start(f.run.id, true), original)
  await original
  assert.equal(f.state().status, 'blocked')
  assert.equal(f.state().attempts.at(-1)?.status, 'running')

  runner = f.runner()
  await runner.start(f.run.id, true)
  assert.equal(f.state().reason, 'Писатель ещё жив')
  assert.equal(f.count('implementer', 'a'), 1)
  assert.equal(f.count('qa', 'a'), 0)

  liveWriter = false
  await runner.start(f.run.id, true)
  assert.equal(f.state().status, 'done')
  assert.equal(f.count('implementer', 'a'), 1)
  assert.equal(f.count('qa', 'a'), 1)
  assert.equal(readFileSync(join(f.run.worktree, 'a.txt'), 'utf8'), 'незакоммиченные правки\n')
})

test('после прерванного ревью QA сохраняется только для того же снимка', async t => {
  for (const changed of [false, true]) {
    await t.test(changed ? 'изменённый снимок проходит обе проверки' : 'на том же снимке повторяется только ревью', async sub => {
      const f = fixture(sub, planned(['a']), { maxRetries: 0 }, (a, _, index) => {
        if (a.role === 'reviewer' && a.taskId === 'a' && index === 1) {
          return Promise.reject(new Error('Ревью прервано'))
        }
      })
      await f.runner().start(f.run.id)
      assert.equal(f.state().status, 'blocked')
      const firstQa = f.state().attempts.find(a => a.role === 'qa')
      assert.equal(firstQa?.status, 'succeeded')
      if (changed) writeFileSync(join(f.run.worktree, 'a.txt'), 'другая версия снимка\n')

      await f.runner().start(f.run.id, true)
      assert.equal(f.state().status, 'done')
      assert.equal(f.count('reviewer', 'a'), 2)
      assert.equal(f.count('qa', 'a'), changed ? 2 : 1)
      assert.equal(f.count('implementer', 'a'), 1)
      const q = f.state().attempts.filter(a => a.role === 'qa' && a.taskId === 'a').at(-1)
      assert.equal(q?.tree === firstQa?.tree, !changed)
      assert.equal(f.state().tasks[0].tree, q?.tree)
    })
  }
})

test('ошибка окружения, модели, таймаут и невалидная схема не подтверждают задачу', async t => {
  const failures: { title: string; outcome: Outcome; attempts: number }[] = [
    { title: 'ошибка запуска', outcome: { ok: false, kind: 'environment', reason: 'Codex не запустился' }, attempts: 1 },
    { title: 'нет модели', outcome: { ok: false, kind: 'model', reason: 'Модель недоступна' }, attempts: 1 },
    { title: 'таймаут', outcome: { ok: false, kind: 'timeout', reason: 'Истёк лимит' }, attempts: 2 },
    { title: 'неверный ответ', outcome: { ok: true, value: { status: 'changed' } }, attempts: 2 },
  ]
  for (const { title, outcome, attempts } of failures) {
    await t.test(title, async sub => {
      const f = fixture(sub, planned(['a']), { maxRetries: 1 }, a => a.role === 'implementer' ? outcome : undefined)
      await f.runner().start(f.run.id)
      assert.equal(f.state().status, 'blocked')
      assert.equal(f.state().tasks[0].status, 'blocked')
      assert.equal(f.count('implementer', 'a'), attempts)
      assert.equal(f.count('qa', 'a'), 0)
      assert.equal(f.state().finalCommit, undefined)
      assert.ok(f.state().reason)
    })
  }
})

test('вердикт QA без артефакта не заменяет результат проверки', async t => {
  const f = fixture(t, planned(['a']), { maxRetries: 0 }, a =>
    a.role === 'qa' ? { ...qa, artifacts: [gitCheck.artifact] } : undefined)
  await f.runner().start(f.run.id)
  assert.equal(f.state().status, 'blocked')
  assert.match(f.state().reason ?? '', /без наблюдаемого результата/)
  assert.equal(f.state().finalCommit, undefined)
})

test('новая сессия может передать сохранившиеся правки на проверку без искусственного изменения файла', async t => {
  const f = fixture(t, planned(['a']), {}, (a, input, index) => {
    if (a.role !== 'implementer') return
    if (index === 1) {
      writeFileSync(join(input.cwd, 'a.txt'), 'полезная правка первой попытки\n')
      return { ok: false, kind: 'timeout', reason: 'Лимит первой сессии' }
    }
    return handoff
  })
  await f.runner().start(f.run.id)
  assert.equal(f.state().status, 'done')
  assert.equal(f.count('implementer', 'a'), 2)
  assert.equal(f.state().attempts.find(a => a.role === 'implementer')?.status, 'failed')
  assert.equal(f.count('qa', 'a'), 1)
  assert.equal(readFileSync(join(f.run.worktree, 'a.txt'), 'utf8'), 'полезная правка первой попытки\n')
})

test('переделка зависимой задачи сохраняет принятое решение её предшественника и заменяет итоговое', async t => {
  const tasks = planned(['a', 'b'])
  tasks[0].gate = 'Первый фрагмент'
  tasks[1].dependsOn = ['a']
  const f = fixture(t, tasks, { requiredGates: [tasks[0].gate], finalApproval: 'Финальный снимок' })
  const runner = f.runner()
  await runner.start(f.run.id)
  const first = f.state().decisions[0]
  changeByUser(f.store, f.run.id, { action: 'approve', decisionId: first.id })
  await runner.start(f.run.id)
  const final = f.state().decisions.at(-1)!
  assert.equal(final.taskIds[0], '@final')

  changeByUser(f.store, f.run.id, { action: 'rework', taskId: 'b', text: 'Уточнить второй результат' })
  await runner.start(f.run.id)
  const current = f.state()
  assert.equal(current.status, 'waiting')
  assert.equal(current.decisions.find(d => d.id === first.id)?.status, 'approved')
  assert.equal(current.decisions.find(d => d.id === final.id)?.status, 'superseded')
  assert.notEqual(current.decisions.at(-1)?.tree, final.tree)
  assert.equal(current.decisions.at(-1)?.status, 'pending')
  assert.equal(f.count('implementer', 'a'), 1)
  assert.equal(f.count('implementer', 'b'), 2)
})

test('пауза сохраняет результат уже начатой попытки и не запускает новые шаги', async t => {
  const started = deferred<void>()
  const released = deferred<Outcome>()
  const f = fixture(t, planned(['a']), {}, (a, input) => {
    if (a.role !== 'implementer') return
    writeFileSync(join(input.cwd, 'a.txt'), 'правки до паузы\n')
    started.resolve()
    return released.promise
  })
  const runner = f.runner()
  const working = runner.start(f.run.id)
  await started.promise
  changeByUser(f.store, f.run.id, { action: 'pause' })
  assert.equal(runner.active(f.run.id), true)
  released.resolve(handoff)
  await working
  assert.equal(f.state().paused, true)
  assert.equal(f.state().tasks[0].status, 'checking')
  assert.equal(f.count('qa', 'a'), 0)
  await runner.start(f.run.id, true)
  assert.equal(f.state().status, 'done')
  assert.equal(f.count('implementer', 'a'), 1)
})

test('Успех служебной команды pwd не подтверждает критерий QA', async t => {
  const f = fixture(t, planned(['a']), { maxRetries: 0 }, a => {
    if (a.role === 'qa') return { ...qa, value: { ...pass, evidence: ["pwd"] }, actions: [{ command: "zsh -lc 'pwd'", exitCode: 0 }] }
  })
  await f.runner().start(f.run.id)
  assert.equal(f.state().status, 'blocked')
  assert.equal(f.state().attempts.find(a => a.role === 'qa')?.outcome?.kind, 'invalid')
  assert.equal(f.state().finalCommit, undefined)
})

test('Одинаковые отклонённые снимки не обнуляют лимит доработок', async t => {
  const f = fixture(t, planned(['a']), { maxRetries: 2 }, (a, input, index) => {
    if (a.role === 'implementer') {
      assert.ok(index <= 3, 'Повторный снимок не должен продлевать цикл')
      writeFileSync(join(input.cwd, 'a.txt'), 'версия ' + index % 2 + '\n')
      return handoff
    }
    if (a.role === 'reviewer') return { ok: true, value: { ...pass, verdict: 'fail', findings: ['Наблюдаемый дефект'] } }
  })
  await f.runner().start(f.run.id)
  assert.equal(f.state().status, 'blocked')
  assert.match(f.state().reason ?? '', /Исчерпаны доработки/)
  assert.equal(f.count('implementer', 'a'), 3)
})
