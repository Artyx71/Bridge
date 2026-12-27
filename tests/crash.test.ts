import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { statSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { leaseCommand } from '../src/guardian.ts'
import { git } from '../src/workspace.ts'
import { projectFixture } from './test-project.ts'
import type { RunOptions } from '../src/service.ts'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
function start(home: string, id: string) {
  const child = spawn('sh', ['-c', leaseCommand, 'test', join(home, 'runtime.lock'), process.execPath,
    '--disable-warning=ExperimentalWarning', cli, '_resume', id, '--home', home], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', x => { output += x })
  child.stderr.on('data', x => { output += x })
  const finished = new Promise<{ code: number | null; signal: string | null; output: string }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal, output }))
  })
  return { child, finished }
}
async function waitFor(fn: () => boolean, message: string, max = 18000) {
  const deadline = Date.now() + max
  while (Date.now() < deadline) { if (fn()) return; await sleep(30) }
  assert.fail(message)
}
const lockFree = (home: string) => spawnSync('flock', ['-n', join(home, 'runtime.lock'), 'true'], { stdio: 'ignore' }).status === 0
const file = (worktree: string) => join(worktree, 'result.txt')
const enough = { timeout: 35000 }
function scenario(t: { after: (fn: () => Promise<void>) => void }, opts: RunOptions) {
  const f = projectFixture(opts)
  const children: ReturnType<typeof start>[] = []
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await Promise.allSettled(children.map(c => c.finished))
    await waitFor(() => lockFree(f.home), 'Прежний процесс удерживает блокировку после остановки теста', 5000)
    f.remove()
  })
  return { ...f, launch: () => { const p = start(f.home, f.run.id); children.push(p); return p } }
}

test('SIGKILL во время правок сохраняет файл, повторное продолжение не запускает второго писателя', enough, async t => {
  const f = scenario(t, { goal: 'падение писателя' })
  writeFileSync(join(f.repo, 'README.md'), 'Личная незакоммиченная правка\n')
  const first = f.launch()
  await waitFor(() => existsSync(file(f.run.worktree)), 'Исполнитель не дошёл до записи файла')
  assert.equal(f.store.get(f.run.id).attempts.filter(a => a.role === 'implementer').length, 1)
  assert.equal((await f.launch().finished).code, 73)
  first.child.kill('SIGKILL')
  assert.equal((await first.finished).signal, 'SIGKILL')
  await waitFor(() => lockFree(f.home), 'Старая группа не освободила блокировку')
  assert.equal(readFileSync(file(f.run.worktree), 'utf8'), 'сохранённый результат\n')
  const final = await f.launch().finished
  assert.equal(final.code, 0, final.output)
  const state = f.store.get(f.run.id)
  assert.equal(state.status, 'done')
  assert.equal(state.attempts.filter(a => a.role === 'implementer').length, 1)
  assert.equal(state.attempts.find(a => a.role === 'implementer')?.status, 'interrupted')
  assert.equal(git(f.repo, ['show', `${state.finalCommit}:result.txt`]), 'сохранённый результат')
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), f.run.base)
  assert.equal(readFileSync(join(f.repo, 'README.md'), 'utf8'), 'Личная незакоммиченная правка\n')
  const attempts = state.attempts.length
  assert.equal((await f.launch().finished).code, 0)
  assert.equal(f.store.get(f.run.id).attempts.length, attempts)
})
for (const changed of [false, true]) {
  test(changed ? 'После изменения снимка старый QA не закрывает новый результат' :
    'SIGKILL после сохранения QA повторяет только прерванное ревью того же снимка', enough, async t => {
    const f = scenario(t, { goal: 'падение проверки' })
    const first = f.launch()
    await waitFor(() => existsSync(join(f.run.dir, 'review-started')) &&
      f.store.get(f.run.id).attempts.some(a => a.role === 'qa' && a.taskId === 'write' && a.status === 'succeeded'),
    'QA не сохранился до прерывания ревью')
    const qa = f.store.get(f.run.id).attempts.find(a => a.role === 'qa' && a.taskId === 'write')!
    first.child.kill('SIGKILL')
    assert.equal((await first.finished).signal, 'SIGKILL')
    await waitFor(() => lockFree(f.home), 'Старая группа ревью всё ещё удерживает блокировку')
    if (changed) writeFileSync(file(f.run.worktree), 'сохранённый результат\nновая строка\n')
    const final = await f.launch().finished
    assert.equal(final.code, 0, final.output)
    const result = f.store.get(f.run.id)
    assert.equal(result.status, 'done')
    const qas = result.attempts.filter(a => a.role === 'qa' && a.taskId === 'write')
    assert.equal(qas.length, changed ? 2 : 1)
    assert.equal(qas[0].id, qa.id)
    assert.equal(qas.at(-1)?.tree === qa.tree, !changed)
    assert.equal(result.attempts.filter(a => a.role === 'reviewer' && a.taskId === 'write').length, 2)
    assert.equal(result.attempts.filter(a => a.role === 'implementer').length, 1)
  })
}
for (const [goal, kind] of [['сбой процесса', 'environment'], ['нет модели', 'model'], ['неверная схема', 'invalid'], ['таймаут', 'timeout']]) {
  test(`Ошибка попытки «${goal}» не переводит запуск в «Готово»`, enough, async t => {
    const f = scenario(t, { goal, maxRetries: 0, timeoutMs: goal === 'таймаут' ? 1000 : 8000 })
    assert.equal((await f.launch().finished).code, 1)
    const state = f.store.get(f.run.id)
    assert.equal(state.status, 'blocked')
    assert.equal(state.attempts[0]?.outcome?.kind, kind)
    assert.ok(state.reason)
    assert.equal(state.finalCommit, undefined)
  })
}

test('Блокировка переживает SIGKILL между стартом охранного процесса и регистрацией его группы', enough, async t => {
  const f = scenario(t, { goal: 'окно старта' })
  const first = f.launch()
  let dir = ''
  await waitFor(() => {
    const attempt = f.store.get(f.run.id).attempts[0]
    if (!attempt) return false
    dir = join(f.run.dir, 'attempts', attempt.id)
    return existsSync(join(dir, 'fixture-before-manifest'))
  }, 'Не достигнуто окно до регистрации группы')
  assert.equal(existsSync(join(dir, 'process.json')), false)
  first.child.kill('SIGKILL')
  assert.equal((await first.finished).signal, 'SIGKILL')
  assert.equal((await f.launch().finished).code, 73)
  await waitFor(() => lockFree(f.home), 'Охранный процесс не освободил блокировку')
  const result = await f.launch().finished
  assert.equal(result.code, 0, result.output)
  assert.equal(f.store.get(f.run.id).status, 'done')
})

test('Команда QA открывает изолированный loopback и пишет наблюдаемый артефакт вне исходников', enough, async t => {
  const code = [
    'const {createServer}=require("node:http"); const fs=require("node:fs");',
    'if(process.env.TMPDIR.length>32)process.exit(3);',
    'fs.writeFileSync(process.env.TMPDIR+"/tmp-check","Отдельная временная папка");',
    'if(fs.readFileSync("result.txt","utf8")!=="сохранённый результат\\n")process.exit(1);',
    'const s=createServer((_,res)=>res.end("42"));',
    's.listen(0,"127.0.0.1",async()=>{try{const r=await fetch("http://127.0.0.1:"+s.address().port);',
    'if(await r.text()!=="42")process.exitCode=2;',
    'fs.writeFileSync(process.env.AUTOPILOT_ARTIFACTS+"/local-http.txt","Проверено содержимое ответа");',
    '}finally{s.close()}});',
  ].join(' ')
  const f = scenario(t, { goal: 'Фактическая команда QA', checks: [{ label: 'Проверка локального HTTP', argv: [process.execPath, '-e', code] }] })
  const result = await f.launch().finished
  assert.equal(result.code, 0, result.output)
  const state = f.store.get(f.run.id)
  assert.equal(state.status, 'done')
  const qas = state.attempts.filter(a => a.role === 'qa')
  assert.equal(qas.length, 2)
  assert.equal(qas[0].outcome?.checks?.[1].exitCode, 0)
  assert.equal(qas[0].outcome?.artifacts?.includes('local-http.txt'), true)
  assert.equal(qas[1].outcome?.artifacts?.includes('local-http.txt'), true)
  assert.match(readFileSync(join(f.run.dir, 'attempts', qas[1].id, 'artifacts', 'check-1.txt'), 'utf8'), /Сохранённая проверка снимка/)
  assert.equal(existsSync(join(f.run.worktree, 'local-http.txt')), false)
})

test('delivery scheduler holds one lease, respects pause after SIGTERM and restart',enough,async t=>{
  const f=projectFixture({goal:'unrelated'})
  const {pause,paused}=await import('../src/journal.ts')
  const profile=JSON.parse(readFileSync('profiles/eirona.example.json','utf8'))
  profile.policy.allowProductionWrites=true
  const path=join(f.temp,'project.json')
  writeFileSync(path,JSON.stringify(profile))
  pause(f.store,profile.repository,0,true)
  const lock=join(f.home,'delivery.lock')
  // Acquiring the lock to observe it races the scheduler during startup.
  const free=()=>{
    const inode=statSync(lock,{throwIfNoEntry:false})?.ino
    return !inode||!readFileSync('/proc/locks','utf8').split('\n').some(line=>line.includes(' FLOCK ')&&line.includes(':'+inode+' '))
  }
  const launch=()=>spawn(process.execPath,[cli,'delivery','start','--project',path,'--apply','--foreground','--home',f.home],{stdio:'ignore'})
  const first=launch()
  t.after(()=>{if(first.exitCode===null&&!first.signalCode)first.kill();f.remove()})
  await waitFor(()=>!free(),'lease')
  const duplicate=launch()
  await waitFor(()=>duplicate.exitCode!==null,'conflict')
  assert.equal(duplicate.exitCode,73)
  first.kill('SIGTERM')
  await waitFor(free,'release')
  const restarted=launch()
  try{
    await waitFor(()=>!free(),'restart')
    assert.ok(paused(f.store,profile.repository))
  }finally{restarted.kill('SIGTERM');await waitFor(free,'shutdown')}
})

test('delivery fixture uses real Guardian, restricted QA and verified snapshot', enough, t=>{
  const code='test -s result.txt && test ! -e /run/docker.sock && test ! -e /run/user && echo "tests 1"'
  const f=projectFixture({goal:'sample',checks:[{label:'check',argv:['/bin/sh','-c',code]}]})
  t.after(f.remove)
  f.store.change(f.run.id,'delivery.fixture',r=>{
    r.delivery={repository:'example/demo',issue:1,scope:['result.txt'],forbidden:[],hooks:false,maxAttempts:12,calls:12}
  })
  const worker=`
    import { Store } from './src/storage.ts'
    import { Guardian } from './src/guardian.ts'
    import { Runner } from './src/runner.ts'
    const s=new Store(process.argv[1])
    await new Runner(s,new Guardian()).start(process.argv[2])
    s.close()
  `
  const result=spawnSync('sh',['-c',leaseCommand,'test',join(f.home,'delivery.lock'),process.execPath,'--input-type=module','-e',worker,f.home,f.run.id],{encoding:'utf8',timeout:30000})
  assert.equal(result.status,0,result.stderr)
  const run=f.store.get(f.run.id)
  assert.equal(run.status,'done',run.reason)
  assert.equal(run.attempts.find(a=>a.role==='qa')?.outcome?.checks?.[1].tests,1)
})
