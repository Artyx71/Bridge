import { readFileSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Attempt, Run } from '../src/domain.ts'

const [input, final] = process.argv.slice(2)
const { run, attempt } = JSON.parse(readFileSync(input, 'utf8')) as { run: Run; attempt: Attempt }
const log = (type: string, extra: object = {}) => writeSync(1, JSON.stringify({ type, ...extra }) + '\n')
const isFirst = !run.attempts.some(a => a.id !== attempt.id && a.role === attempt.role && a.taskId === attempt.taskId)
const scenario = run.goal
const verdict = { verdict: 'pass', summary: 'Критерии подтверждены контролируемым агентом', findings: [], evidence: ['cat result.txt вывел сохранённый результат'] }
log('thread.started', { thread_id: 'fixture-' + attempt.id })
log('turn.started')
let value: unknown
if (attempt.role === 'pm') {
  if (scenario === 'сбой процесса') process.exit(16)
  if (scenario === 'нет модели') { log('turn.failed', { error: { message: 'model_not_found' } }); process.exit(1) }
  if (scenario === 'таймаут') await sleep(60000)
  value = scenario === 'неверная схема' ? { bad: true } :
    { result: 'Файл результата', deliverables: ['Файл result.txt'], criteria: ['Сохранён ожидаемый текст'], gates: run.requiredGates }
} else if (attempt.role === 'orchestrator') {
  value = { tasks: [{ id: 'write', title: 'Добавить результат', description: 'Создать result.txt', criteria: ['Текст сохранён'],
    dependsOn: [], gate: run.requiredGates[0] ?? '', profile: 'standard' }], note: '' }
} else if (attempt.role === 'implementer') {
  writeFileSync(join(process.cwd(), 'result.txt'), 'сохранённый результат\n' +
    (scenario === 'браузерная проверка' && attempt.generation > 0 ? 'уточнённая версия\n' : ''))
  if (scenario === 'браузерная проверка' && isFirst) await sleep(3500)
  if (scenario.includes('падение писателя') && isFirst) await sleep(60000)
  value = { status: 'changed', summary: 'Файл записан', remaining: [], doubts: [], backlog: [],
    decision: { question: '', options: [], recommendation: '', evidence: [] } }
} else if (run.delivery && run.checks[0]?.argv[0]==='grep' && ['qa','reviewer'].includes(attempt.role)){
  const content=readFileSync('file0.txt','utf8')
  if(!/^revision [12]\n$/.test(content))process.exit(10)
  value={...verdict,summary:'Synthetic '+attempt.role,evidence:['file0.txt contained '+content.trim()]}
} else if (attempt.role === 'reviewer') {
  if (scenario.includes('падение проверки') && attempt.taskId === 'write' && isFirst) {
    writeFileSync(join(run.dir, 'review-started'), attempt.id)
    await sleep(60000)
  }
  value = verdict
} else if (attempt.role === 'qa') {
  if (scenario === 'браузерная проверка' && attempt.taskId === 'write') {
    // Пустой тестовый пиксель нужен только для проверки маршрута артефакта.
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC3sAAAAASUVORK5CYII=', 'base64')
    for (const viewport of ['desktop', 'portrait']) {
      writeFileSync(join(dirname(input), 'artifacts', `fixture-${viewport}-waterline.png`), pixel)
    }
  }
  if (!readFileSync(join(process.cwd(), 'result.txt'), 'utf8').startsWith('сохранённый результат')) process.exit(10)
  log('item.completed', { item: { type: 'command_execution', command: 'cat result.txt', exit_code: 0, aggregated_output: 'сохранённый результат' } })
  value = verdict
} else value = { approach: 'Проверить содержимое', risks: [], checks: [] }
writeFileSync(final, JSON.stringify(value), { mode: 0o600 })
log('turn.completed')
