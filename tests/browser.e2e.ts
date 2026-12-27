import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { RunOptions } from '../src/service.ts'
import { chromium } from 'playwright'
import { leaseCommand } from '../src/guardian.ts'
import { git } from '../src/workspace.ts'
import { projectFixture } from './test-project.ts'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>((ok, fail) => server.close(err => err ? fail(err) : ok()))
  return address.port
}

async function openFixtureServer(t: TestContext, options: RunOptions) {
  const f = projectFixture(options)
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const clients: ReturnType<typeof spawn>[] = []
  const start = () => {
    const child = spawn('sh', ['-c', leaseCommand, 'test', join(f.home, 'runtime.lock'), process.execPath,
      '--disable-warning=ExperimentalWarning', cli, '_serve', '--home', f.home, '--port', String(port)],
    { stdio: 'ignore' })
    clients.push(child)
    return child
  }
  async function health() {
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(origin + '/api/health')).ok) return } catch { /* Слушатель ещё не готов. */ }
      await sleep(40)
    }
    assert.fail('Рантайм не открыл loopback')
  }
  t.after(async () => {
    await Promise.all(clients.map(c => new Promise<void>(resolve => {
      if (c.exitCode !== null || c.signalCode !== null) return resolve()
      c.once('exit', () => resolve())
      c.kill('SIGTERM')
    })))
    f.remove()
  })
  return { f, origin, start, health }
}

function launchBrowser() {
  return chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined) })
}

test('Доска через реальный HTTP сохраняет действия, видит остановку и восстанавливает подключение', { timeout: 55000 }, async t => {
  const { f, origin, start, health } = await openFixtureServer(t, {
    goal: 'браузерная проверка', gates: ['Подтвердить фрагмент'], finalApproval: 'Финальный просмотр',
  })

  const first = start()
  await health()
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(9000)
    const pageErrors: string[] = []
    const mutations: string[] = []
    page.on('request', request => { if (request.method() === 'POST') mutations.push(request.postDataJSON().action) })
    page.on('pageerror', e => pageErrors.push(String(e)))
    await page.goto(origin + '/?run=' + f.run.id)
    await page.getByText('Тестовый адаптер', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click()
    await page.getByRole('button', { name: 'Пауза', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: /^Продолжить/ }).count(), 0)
    await page.getByRole('button', { name: 'Пауза', exact: true }).click()
    await page.getByText('На паузе', { exact: true }).waitFor()
    assert.equal(f.store.get(f.run.id).paused, true)
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click()
    await page.getByRole('heading', { name: 'Подтвердить фрагмент', exact: true }).waitFor()
    const focus = page.locator('.run-focus')
    await focus.getByText('QA прошёл', { exact: true }).waitFor()
    await focus.getByText('Ревью принято', { exact: true }).waitFor()
    await focus.getByText('Нужен человек', { exact: true }).waitFor()
    await focus.getByText('Закрыто задач 0 из 1', { exact: true }).waitFor()
    const openDecision = focus.getByRole('button', { name: 'Открыть решение' })
    const beforeOpen = mutations.length
    const savedDecision = f.store.get(f.run.id).decisions[0]
    await openDecision.click()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'decision-' + savedDecision.id)
    assert.equal(mutations.length, beforeOpen)
    assert.equal(f.store.get(f.run.id).decisions[0].status, 'pending')
    assert.equal(await page.getByRole('button', { name: /^Продолжить/ }).count(), 0)
    assert.equal(await page.getByText(/Варианты — Одобрить|Рекомендация — Одобрить/).count(), 0)
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    const caseCard = page.locator('#decision-' + savedDecision.id)
    const boardArea = page.getByRole('region', { name: 'Колонки доски задач' })
    assert.ok((await caseCard.boundingBox())!.y < (await boardArea.boundingBox())!.y)
    const image = caseCard.getByRole('link', { name: /Кадр · десктоп/ })
    const popup = page.waitForEvent('popup')
    await image.click()
    const proofPage = await popup
    await proofPage.waitForLoadState()
    assert.match(proofPage.url(), /artifacts\/.+\/fixture-desktop-waterline\.png$/)
    assert.equal((await proofPage.request.get(proofPage.url())).headers()['content-type'], 'image/png')
    await proofPage.close()
    await caseCard.getByRole('button', { name: 'Открыть отчёт · QA' }).click()
    const qa = f.store.get(f.run.id).attempts.find(a => a.role === 'qa' && a.tree === savedDecision.tree)
    assert.ok(qa)
    const qaDetails = page.getByRole('dialog').locator('#attempt-' + qa.id)
    await qaDetails.getByText('Критерии подтверждены контролируемым агентом', { exact: true }).waitFor()
    assert.equal(await qaDetails.getAttribute('open'), '')
    await page.getByRole('dialog').getByRole('button', { name: 'Закрыть карточку' }).click()
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: 'Доска', exact: true }).click()
    const board = page.getByRole('region', { name: 'Колонки доски задач' })
    for (const column of ['План', 'Готово к старту', 'В работе', 'На проверке', 'Готово']) {
      assert.equal(await board.getByRole('heading', { name: column, exact: true }).count(), 1)
    }
    await board.getByRole('button', { name: /Добавить результат/ }).click()
    const drawer = page.getByRole('dialog')
    await drawer.getByText('Критерии приёмки').waitFor()
    await drawer.getByText(/^Diff /).click()
    await drawer.getByText(/diff --git a\/result.txt b\/result.txt/).waitFor()
    const input = drawer.getByRole('textbox')
    await input.fill('Сохранить это уточнение')
    await drawer.getByRole('button', { name: 'Добавить уточнение' }).click()
    await drawer.getByText('Сохранить это уточнение', { exact: false }).waitFor()
    const before = f.store.get(f.run.id).decisions[0]
    await input.fill('Подготовить следующую версию')
    await drawer.getByRole('button', { name: 'Попросить переделать' }).click()
    await drawer.getByText('Подготовить следующую версию', { exact: false }).first().waitFor()
    await drawer.getByRole('button', { name: 'Закрыть карточку' }).click()
    await page.getByRole('heading', { name: 'Подтвердить фрагмент', exact: true }).waitFor()
    let second = f.store.get(f.run.id).decisions.find(d => d.status === 'pending' && d.id !== before.id)
    for (let i = 0; !second && i < 100; i++) {
      await sleep(50)
      second = f.store.get(f.run.id).decisions.find(d => d.status === 'pending' && d.id !== before.id)
    }
    assert.ok(second && second.tree !== before.tree)
    await page.locator('#decision-' + second.id).getByRole('heading', { name: 'Подтвердить фрагмент' }).waitFor()
    const exit = new Promise(resolve => first.once('exit', resolve))
    first.kill('SIGTERM')
    await exit
    await page.getByText('Нет подключения', { exact: true }).waitFor()
    await focus.getByRole('heading', { name: 'Нет связи с сервером' }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Одобрить', exact: true }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: /^Продолжить/ }).count(), 0)
    start()
    await health()
    await page.getByText('Локальное подключение', { exact: true }).waitFor()
    await page.getByRole('heading', { name: 'Подтвердить фрагмент', exact: true }).waitFor()
    assert.equal(f.store.get(f.run.id).decisions.filter(d => d.status === 'pending').length, 1)
    await page.getByRole('button', { name: 'Одобрить', exact: true }).click()
    await page.getByRole('heading', { name: 'Финальный просмотр', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Одобрить', exact: true }).click()
    await page.getByRole('button', { name: 'Сводка', exact: true }).click()
    await page.getByRole('heading', { name: 'Итог в Git', exact: true }).waitFor()
    await page.getByText('Завершён', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: /^Продолжить/ }).count(), 0)
    await page.getByRole('button', { name: 'Доска', exact: true }).click()
    await focus.getByRole('button', { name: 'Открыть итог Git' }).click()
    await page.getByRole('heading', { name: 'Итог в Git' }).waitFor()
    const result = f.store.get(f.run.id)
    assert.equal(result.status, 'done')
    assert.ok(result.finalCommit)
    assert.match(git(f.repo, ['show', `${result.finalCommit}:result.txt`]), /уточнённая версия/)
    const desktop = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    assert.equal(desktop, true)
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.deepEqual(pageErrors, [])
  } finally { await browser.close() }
})

test('На узком экране техническая ошибка и отклонённый результат дают разные действия', { timeout: 35000 }, async t => {
  const { f, origin, start, health } = await openFixtureServer(t, { goal: 'Сверка после остановки' })
  const tree = 'a'.repeat(40)
  const old = 'b'.repeat(40)
  f.store.change(f.run.id, 'test.fixture', run => {
    run.status = 'running'
    run.workspaceTree = tree
    run.tasks.push({ id: 'target', title: 'Проверить кадр', description: 'Проверить тестовый снимок', criteria: [],
      dependsOn: [], gate: '', profile: 'standard', status: 'checking', generation: 1, tree })
    run.attempts.push({ id: 'interrupted-review', role: 'reviewer', taskId: 'target', generation: 1,
      tree, status: 'interrupted', startedAt: new Date().toISOString() })
  })
  start()
  await health()
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    page.setDefaultTimeout(9000)
    const mutations: string[] = []
    page.on('request', request => { if (request.method() === 'POST') mutations.push(request.postDataJSON().action) })
    await page.goto(origin + '/?run=' + f.run.id)
    const focus = page.locator('.run-focus')
    await focus.getByRole('button', { name: 'Продолжить проверку' }).waitFor()
    f.store.change(f.run.id, 'test.fixture', run => {
      run.status = 'blocked'
      run.tasks[0].status = 'blocked'
      run.attempts.push({ id: 'failed-qa', role: 'qa', taskId: 'target', generation: 1, tree, status: 'failed',
        startedAt: new Date().toISOString(), outcome: { ok: false, kind: 'environment', reason: 'Не запустилась изоляция QA' } })
    })
    await focus.getByRole('heading', { name: 'Технический блокер' }).waitFor()
    await focus.getByText('Не запустилась изоляция QA').waitFor()
    assert.equal(await focus.getByRole('button', { name: 'Открыть задачу', exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: /^Продолжить/ }).count(), 0)
    f.store.change(f.run.id, 'test.fixture', run => {
      run.paused = true
      run.tasks[0].tree = undefined
      run.tasks[0].before = tree
      const base = { taskId: 'target', generation: 1, status: 'succeeded' as const, startedAt: new Date().toISOString() }
      run.attempts.push(
        { ...base, id: 'old-qa', role: 'qa', tree: old, outcome: { ok: true, value: {
          verdict: 'pass', summary: 'QA старого дерева', findings: [], evidence: [],
        } } },
        { ...base, id: 'rejected-review', role: 'reviewer', tree, outcome: { ok: true, value: {
          verdict: 'fail', summary: 'Нужна правка', findings: ['Прыжок камеры после resize'], evidence: [],
        } } },
      )
    })
    await focus.getByRole('heading', { name: 'Результат требует переделки' }).waitFor()
    await focus.getByText('Прыжок камеры после resize').waitFor()
    await focus.getByText('QA не подтверждён', { exact: true }).waitFor()
    const board = page.getByRole('region', { name: 'Колонки доски задач' })
    assert.ok((await focus.boundingBox())!.y < (await board.boundingBox())!.y)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await focus.getByRole('button', { name: 'Попросить переделать', exact: true }).click()
    assert.deepEqual(mutations, [])
    const drawer = page.getByRole('dialog')
    await drawer.getByRole('heading', { name: 'Проверить кадр' }).waitFor()
    assert.equal(await drawer.getByRole('textbox').evaluate(el => el === document.activeElement), true)
    await drawer.getByRole('textbox').fill('Исправить прыжок после изменения размера')
    await drawer.getByRole('button', { name: 'Попросить переделать', exact: true }).click()
    await drawer.getByText('Исправить прыжок после изменения размера', { exact: false }).first().waitFor()
    assert.deepEqual(mutations, ['rework'])
    const state = f.store.get(f.run.id)
    assert.equal(state.tasks[0].generation, 2)
    assert.equal(state.paused, true)
    assert.equal(state.notes.at(-1)?.kind, 'rework')
  } finally { await browser.close() }
})

test('Delivery shows blocked state, pause persists and no merge action exists',async t=>{
  const {f,origin,start,health}=await openFixtureServer(t,{goal:'delivery'})
  const {snapshot,paused}=await import('../src/journal.ts')
  snapshot(f.store,'example/demo',{base:'a'.repeat(40),scanned:new Date().toISOString(),items:[],open:[]})
  start()
  await health()
  const browser=await launchBrowser()
  try{
    const page=await browser.newPage({viewport:{width:390,height:844}})
    page.setDefaultTimeout(5000)
    await page.goto(origin+'/?delivery=1')
    await page.getByText(/EXTERNAL_REVIEW_NOT_VERIFIED/).waitFor()
    await page.getByRole('button',{name:'Пауза проекта'}).click()
    await page.getByRole('button',{name:'Продолжить проект'}).waitFor()
    assert.ok(paused(f.store,'example/demo'))
    assert.equal(await page.getByRole('button',{name:/merge/i}).count(),0)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  }finally{await browser.close()}
})

test('Delivery criterion matrix via keyboard at 1440 and 390',async t=>{
  const {f,origin,start,health}=await openFixtureServer(t,{goal:'verification'})
  const {snapshot,checkpoint}=await import('../src/journal.ts')
  const {readFileSync}=await import('node:fs')
  const dir=process.env.BRIDGE_BROWSER_EVIDENCE
  const job=dir?JSON.parse(readFileSync(join(dir,'../pilot/pilot.json'),'utf8')):{
    repository:'example/demo',issue:1,key:'T-000',runId:f.run.id,base:f.run.base,iteration:1,
    packet:JSON.stringify({verification:{acceptanceCriteria:[{id:'AC-1',expected:'file'}],scenarios:[{name:'output'}],requiredChecks:[['true']]}})
  }
  snapshot(f.store,job.repository,{base:job.base,scanned:new Date().toISOString(),items:[],open:[]})
  checkpoint(f.store,job,'implementing','Synthetic demonstration')
  checkpoint(f.store,job,'blocked','Учебный пример · ожидается проверка владельца')
  start()
  await health()
  const browser=await launchBrowser()
  try{
    const context=await browser.newContext({viewport:{width:1440,height:940},recordVideo:dir?{dir,size:{width:1440,height:940}}:undefined})
    const page=await context.newPage()
    page.setDefaultTimeout(4000)
    await page.goto(origin+'/?delivery=1')
    const summary=page.locator('summary').filter({hasText:'T-000'})
    if(dir)await sleep(700)
    await summary.focus()
    await page.keyboard.press('Enter')
    const matrix=page.getByRole('table',{name:'Критерии приёмки'})
    await matrix.getByText('output',{exact:true}).waitFor()
    if(dir)await matrix.getByText('verified',{exact:true}).waitFor()
    else await matrix.getByText('missing',{exact:true}).waitFor()
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:940})
      await matrix.scrollIntoViewIfNeeded()
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      if(dir)await sleep(1400)
      if(dir)await page.screenshot({path:join(dir,width+'.png'),fullPage:true})
    }
    await page.getByText('Журнал проверок',{exact:true}).click()
    if(dir)await sleep(1200)
    await page.reload()
    await summary.waitFor()
    await context.close()
    if(dir)await page.video()!.saveAs(join(dir,'journey.webm'))
  }finally{await browser.close()}
})
