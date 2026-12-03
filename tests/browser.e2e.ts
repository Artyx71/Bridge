import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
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

test('Доска через реальный HTTP сохраняет действия, видит остановку и восстанавливает подключение', { timeout: 50000 }, async t => {
  const f = projectFixture({ goal: 'браузерная проверка', gates: ['Подтвердить фрагмент'], finalApproval: 'Финальный просмотр' })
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
  t.after(() => {
    for (const c of clients) if (c.exitCode === null && c.signalCode === null) c.kill('SIGTERM')
    f.remove()
  })
  const first = start()
  await health()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined) })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(9000)
    const pageErrors: string[] = []
    page.on('pageerror', e => pageErrors.push(String(e)))
    await page.goto(origin + '/?run=' + f.run.id)
    await page.getByText('Тестовый адаптер', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click()
    await page.getByRole('button', { name: 'Пауза', exact: true }).click()
    await page.getByText('На паузе', { exact: true }).waitFor()
    assert.equal(f.store.get(f.run.id).paused, true)
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click()
    await page.getByRole('heading', { name: 'Подтвердить фрагмент', exact: true }).waitFor()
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
    await page.getByText(second.tree.slice(0, 12), { exact: true }).waitFor()
    const exit = new Promise(resolve => first.once('exit', resolve))
    first.kill('SIGTERM')
    await exit
    await page.getByText('Нет подключения', { exact: true }).waitFor()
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
