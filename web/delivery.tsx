import React, { useEffect, useState } from 'react'
import type { VerificationPlan } from '../src/verification.ts'
import type { dashboard } from '../src/delivery-cli.ts'

type Data = ReturnType<typeof dashboard>
const labels: Record<string, string> = {
  'reserved by owner': 'В работе у владельца',
  'other executor': 'Другой исполнитель',
  'human gate': 'Решение человека',
  'unconfirmed roadmap/scope': 'Уточнить границы',
  'no opt-in': 'Нет разрешения',
  'Project unknown': 'Нет полей Project',
}
export function Delivery() {
  const [data, setData] = useState<Data>([])
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('Все')
  async function load(body?: object) {
    try {
      if (body) {
        const r = await fetch('/api/delivery', {
          method: 'POST',
          headers: { 'X-Autopilot': 'local', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!r.ok) throw Error()
      }
      const r = await fetch('/api/delivery')
      if (!r.ok) throw Error()
      setData(await r.json())
      setError('')
    } catch {
      setError('Нет связи с Bridge. Готовность не подтверждена.')
    }
  }
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 5000)
    return () => clearInterval(timer)
  }, [])
  const working = (status: string) => ['In Progress', 'Review', 'QA'].includes(status)
  return (
    <main className="shell delivery">
      <a href="/">← Автопилот</a>
      {error && <p role="alert">{error}</p>}
      {!data.length && <p>Для чтения проекта выполните autopilot delivery scan.</p>}
      {data.map(({ repo, plan, paused, ready, active, audit }) => {
        const { items, settings } = plan
        const root = 'https://github.com/' + repo
        const eligible = items.filter((i) => i.eligible).length
        const control = (issue: number, value: boolean) => (
          <button className="btn" onClick={() => void load({ repo, issue, paused: !value })}>
            {value ? 'Продолжить' : 'Пауза'} {issue ? '#' + issue : value ? 'проект' : 'проекта'}
          </button>
        )
        return (
          <section key={repo}>
            <div className="run-hero">
              <div>
                <p className="eyebrow">
                  Delivery · {settings?.dryRun ? 'Dry run' : 'Снимок'} · {plan.base.slice(0, 8)}
                </p>
                <h1 className="run-title">{repo}</h1>
              </div>
              {control(0, paused)}
            </div>
            <p className="subtle">
              {new Date(plan.scanned).toLocaleString('ru-RU')} · {settings?.provider} ·{' '}
              {settings?.external ?? 'EXTERNAL_REVIEW_NOT_VERIFIED'}
            </p>
            <div className="metrics">
              {[
                ['Можно начать', eligible],
                ['Заблокировано', items.length - eligible],
                ['Открытые PR', plan.open.length],
                ['В снимке очереди', error ? '—' : ready.length],
              ].map(([l, n]) => (
                <div key={l} className="metric">
                  <div className="metric-value">{n}</div>
                  <div className="metric-label">{l}</div>
                </div>
              ))}
            </div>
            {active.length > 0 && (
              <>
                <h2>Задачи и ревью</h2>

                {active.map((j) => (
                  <details key={j.issue}>
                    <summary>
                      {j.key} · {j.phase}
                      <small>{j.reason}</small>
                    </summary>
                    {control(j.issue, j.paused)} <a href={'/?run=' + j.runId}>Попытки и проверки</a>
                    <Matrix job={j} />
                    <details>
                      <summary>Задание</summary>
                      <pre>{j.packet}</pre>
                    </details>
                    <details>
                      <summary>История и замечания</summary>
                      {audit
                        .filter((a) => a.issue === j.issue)
                        .map((a, k) => (
                          <p key={k}>
                            {String(a.at)} · {String(a.reason)}
                          </p>
                        ))}
                      <pre>{JSON.stringify({ ...j, packet: undefined, evidence: undefined }, null, 2)}</pre>
                    </details>
                  </details>
                ))}
              </>
            )}
            <div className="delivery-grid">
              <div>
                <h2>Дорожная карта</h2>
                {['Все', 'Готовы', 'В работе', 'Паша'].map((x) => (
                  <button key={x} className={'btn ' + (x === filter ? 'primary' : '')} onClick={() => setFilter(x)}>
                    {x}
                  </button>
                ))}
                {items
                  .filter(
                    (i) =>
                      filter === 'Все' ||
                      (filter === 'Готовы'
                        ? i.eligible
                        : filter === 'В работе'
                          ? working(i.status)
                          : i.executor === filter || i.body.split('\n')[0].includes(filter)),
                  )
                  .sort((a, b) => Number(working(b.status)) - Number(working(a.status)) || a.issue - b.issue)
                  .map((i) => (
                    <details key={i.issue}>
                      <summary>
                        <b>
                          #{i.issue} · {i.title}
                        </b>
                        <small>
                          {i.milestone} · {i.priority} · {i.executor === '?' ? i.owners.join(', ') : i.executor} ·{' '}
                          {i.status}
                        </small>
                        <span>
                          {i.reasons
                            .filter((r) => !r.startsWith('Project '))
                            .map(
                              (r) => labels[r] ?? r.replace(' open', ' открыта').replace('overlap', 'Общие файлы с PR'),
                            )
                            .join(' · ')}
                        </span>
                      </summary>
                      <a href={root + '/issues/' + i.issue}>Открыть Issue</a>
                      <pre>{i.body}</pre>
                      <pre>
                        {JSON.stringify(
                          { dependencies: i.deps, confirmed: i.confirmed, scope: i.scope, checks: i.checks },
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  ))}
              </div>
              <aside>
                <h2>Очередь ручного merge</h2>
                <p>Снимок. Перед слиянием обновите через delivery queue.</p>
                {error || !ready.length ? (
                  <p>Нет подтверждённых PR</p>
                ) : (
                  ready.map((j, k) => (
                    <p key={j.issue}>
                      <a href={root + '/pull/' + j.pr}>
                        {k + 1}. {j.key} · PR #{j.pr}
                      </a>
                      <br />
                      {j.recheckAfterPrevious ? 'Перепроверить после merge' : 'CI, QA, ревью и архив проверены'}
                    </p>
                  ))
                )}
                {plan.open.length > 0 && (
                  <>
                    <h2>Открытые PR</h2>
                    {plan.open.map((pr) => (
                      <p key={pr.number}>
                        <a href={root + '/pull/' + pr.number}>
                          #{pr.number} · {pr.title}
                        </a>
                        <br />
                        <code>{pr.head.sha.slice(0, 8)}</code> · {pr.files.length} файлов
                        <br />
                        {pr.checks?.map((c) => c.name + ' · ' + (c.conclusion ?? c.status)).join(', ') ||
                          'Проверки не подтверждены'}
                      </p>
                    ))}
                  </>
                )}
                <h2>Ресурсы и настройки</h2>
                {settings && (
                  <>
                    <p>
                      Codex · {settings.resources.used} из {settings.resources.limit} запусков
                      <br />
                      Остаток недели · UNKNOWN
                      <br />
                      RAM · {settings.resources.ramMiB} МиБ
                      <br />
                      Диск · {settings.resources.diskMiB} МиБ
                    </p>
                    <details>
                      <summary>Ограничения</summary>
                      <pre>{JSON.stringify(settings.config, null, 2)}</pre>
                    </details>
                  </>
                )}
                <h2>Журнал</h2>
                {audit.slice(0, 8).map((a, k) => (
                  <p key={k}>
                    {String(a.at).slice(11, 19)} UTC · {String(a.reason)}
                  </p>
                ))}
              </aside>
            </div>
          </section>
        )
      })}
    </main>
  )
}

function Matrix({ job: j }: { job: Data[number]['active'][number] }) {
  let plan: VerificationPlan | undefined
  try {
    plan = JSON.parse(j.packet).verification
  } catch {
    return null
  }
  if (!plan) return <p>План проверок отсутствует</p>
  const events = j.evidence ?? []
  const last = events.at(-1)
  return (
    <>
      <p>
        Issue #{j.issue} · PR {j.pr ?? '—'} · Итерация {j.iteration} · QA {j.qaDigest?.slice(0, 10) ?? '—'} · CI{' '}
        {j.ci ?? '—'} · Reviewer {j.reviewerId ?? '—'}
      </p>
      <p>
        Base {j.base.slice(0, 10)} · HEAD {j.head?.slice(0, 10) ?? '—'} · Последний срез {last?.id.slice ?? '—'}
      </p>
      <div className="matrix" tabIndex={0} role="region" aria-label="Прокрутка критериев">
        <table>
          <caption>Критерии приёмки</caption>
          <thead>
            <tr>
              {['Критерий', 'Ожидаемый результат', 'Тест', 'Доказательства', 'Статус'].map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {plan.acceptanceCriteria.map((c, i) => {
              const rows = events.filter((e) => e.id.criterion === c.id)
              const green = rows.find((e) => e.id.phase === 'green' && e.id.tree === j.tree)
              return (
                <tr key={c.id}>
                  <th scope="row">{c.id}</th>
                  <td data-label="Ожидаемый результат">{c.expected}</td>
                  <td data-label="Тест">{plan.scenarios[i]?.name}</td>
                  <td data-label="Доказательства">{rows.map((e) => e.id.phase.toUpperCase()).join(' → ') || '—'}</td>
                  <td data-label="Статус">{rows.some(e => e.status==='failed') ? 'failed' : green?.status ?? (rows.length ? 'incomplete' : 'missing')}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <details>
        <summary>Журнал проверок</summary>
        <pre>
          {JSON.stringify({ checks: plan.requiredChecks, events, artifact: j.artifact, ci: j.ciDetails }, null, 2)}
        </pre>
      </details>
    </>
  )
}
