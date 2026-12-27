import { Delivery } from './delivery.tsx';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Run, Task, Attempt, Decision, Verdict } from '../src/domain.ts';
import { checkResults, currentAttempt, decisionDetails, mediaEvidence, roleNames, summarizeRun, taskSnapshot } from './run-summary.ts';
import { FINAL } from '../src/run-proofs.ts';
import { validRoleResult } from '../src/agent-schema.ts';
import './styles.css';

type RunEvent = { id: number; at: string; type: string; detail: string };
type RunDetail = { run: Run; events: RunEvent[]; active: boolean };
type Action = {
  action: 'pause' | 'resume' | 'approve' | 'clarify' | 'rework' | 'model';
  taskId?: string;
  decisionId?: string;
  text?: string;
  model?: string;
  choice?: string;
};
type SendAction = (action: Action) => Promise<boolean>;
type IconName = 'pilot' | 'pause' | 'play' | 'branch' | 'folder' | 'activity' | 'board' | 'warning' | 'close';

const iconPaths: Record<IconName, string> = {
  pilot: 'M12 3 4 20l8-5 8 5-8-17Z M12 9v6',
  pause: 'M9 5v14m6-14v14',
  play: 'm9 5 11 7-11 7V5Z',
  branch: 'M6 9v6m0 0v1a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-1M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm12 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM8 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  folder: 'M3 8a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  board: 'M4 5h16v14H4zM9 5v14m6-14v14',
  warning: 'M12 8v5m0 3h.01M10.3 4.9a2 2 0 0 1 3.4 0l7 12.1a2 2 0 0 1-1.7 3H5a2 2 0 0 1-1.7-3l7-12.1Z',
  close: 'm6 6 12 12M18 6 6 18',
};

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={iconPaths[name]} /></svg>;
}

const attemptNames: Record<Attempt['status'], string> = {
  intent: 'Запланирована', running: 'Активна', succeeded: 'Ответ получен', failed: 'Ошибка', interrupted: 'Прервана',
};
const stageNames = {
  planned: 'План', ready: 'Готово к старту', working: 'В работе', checking: 'На проверке', done: 'Готово',
} as const;
type Stage = keyof typeof stageNames;
const stages = Object.keys(stageNames) as Stage[];
const isActive = (attempt: Attempt) => attempt.status === 'intent' || attempt.status === 'running';
const fileLink = (runId: string, attemptId: string, file: string) =>
  `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(attemptId)}/${encodeURIComponent(file)}`;
const shortSha = (id: string) => id.slice(0, 12);
const basename = (path: string) => path.split('/').filter(Boolean).at(-1) || path;

function clock(value: string) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
    throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

function Badge({ children, tone = '' }: { children: React.ReactNode; tone?: string }) {
  return <span className={`status ${tone}`}>{children}</span>;
}

function Notice({ children, error = false }: { children: React.ReactNode; error?: boolean }) {
  return <p className={`banner${error ? ' error' : ''}`} role={error ? 'alert' : 'status'}><Icon name="warning" />{children}</p>;
}

function displayedStage(task: Task): Stage {
  if (task.status !== 'blocked') return task.status;
  return task.tree ? 'checking' : task.before ? 'working' : 'planned';
}

function taskBadges(task: Task, run: Run, runtimeActive: boolean) {
  const waiting = run.decisions.some((d) => d.taskIds.includes(task.id) && decisionDetails(run, d).current);
  const attempts = run.attempts.filter((a) => a.taskId === task.id && currentAttempt(run, a));
  const latest = new Map<Attempt['role'], Attempt>();
  for (const attempt of attempts) latest.set(attempt.role, attempt);
  const interrupted = task.status !== 'done' && [...latest.values()].some((a) => a.status === 'interrupted');
  const doubt = run.notes.findLast((n) => n.taskId === task.id && n.kind === 'doubt')?.text;
  return { waiting, interrupted, doubt, active: runtimeActive ? attempts.filter(isActive) : [] };
}

function Board({ run, active, open }: { run: Run; active: boolean; open: (id: string) => void }) {
  return <section className="section" aria-labelledby="board-title">
    <header className="section-head"><h2 id="board-title">Доска задач</h2><span className="section-count">{run.tasks.length} всего</span></header>
    <div className="board" tabIndex={0} role="region" aria-label="Колонки доски задач">
      {stages.map((stage) => {
        const tasks = run.tasks.filter((task) => displayedStage(task) === stage);
        return <section className="column" key={stage} aria-labelledby={`col-${stage}`}>
          <header className="column-head"><h3 id={`col-${stage}`}>{stageNames[stage]}</h3><span>{tasks.length}</span></header>
          <div className="column-cards">
            {!tasks.length && <span className="column-empty">Нет задач</span>}
            {tasks.map((task) => {
              const labels = taskBadges(task, run, active);
              return <button type="button" className="task-card" key={task.id} onClick={() => open(task.id)}>
                <span className="task-id">{task.id}</span>
                <span className="task-title">{task.title}</span>
                {labels.active.map((a) => <span className="task-caption" key={a.id}>{roleNames[a.role]}{a.model ? ` · ${a.model}` : ''}</span>)}
                {labels.waiting && <Badge tone="waiting">Ждёт решения</Badge>}
                {labels.interrupted && <Badge tone="waiting">Прервано</Badge>}
                {labels.doubt && <Badge tone="waiting">Есть сомнение</Badge>}
                {task.status === 'blocked' && <Badge tone="error">Заблокировано</Badge>}
                {labels.doubt && <span className="task-reason">{labels.doubt}</span>}
              </button>;
            })}
          </div>
        </section>;
      })}
    </div>
  </section>;
}

function CheckBadges({ checks, closed, waiting }: {
  checks: ReturnType<typeof checkResults>; closed?: boolean; waiting?: boolean;
}) {
  const tones = { pass: 'good', fail: 'error', blocked: 'waiting' } as const;
  const qa = { pass: 'QA прошёл', fail: 'QA не прошёл', blocked: 'QA заблокирован' };
  const review = { pass: 'Ревью принято', fail: 'Ревью отклонило изменения', blocked: 'Ревью заблокировано' };
  return <div className="badges proof-badges">
    <Badge tone={checks.qa && tones[checks.qa.verdict]}>{checks.qa ? qa[checks.qa.verdict] : 'QA не подтверждён'}</Badge>
    <Badge tone={checks.reviewer && tones[checks.reviewer.verdict]}>{checks.reviewer ? review[checks.reviewer.verdict] : 'Ревью не подтверждено'}</Badge>
    {waiting && <Badge tone="waiting">Нужен человек</Badge>}
    {closed && <Badge tone="good">Задача закрыта</Badge>}
  </div>;
}

function EvidenceLinks({ attempts, run, open, visual = false }: {
  attempts: Attempt[]; run: Run; open: (attempt: Attempt) => void; visual?: boolean;
}) {
  const media = mediaEvidence(attempts);
  const preferred = ['Запись', 'десктоп', 'мобильный'].flatMap(label => {
    const best = media.find(item => item.label.includes(label));
    return best ? [best] : [];
  });
  const featured = [...new Set([...preferred, ...media])].slice(0, 3);
  return <div className="evidence-links">
    {featured.map(({ attempt, file, label }) => <a key={attempt.id + file} href={fileLink(run.id, attempt.id, file)}
      title={file} target="_blank" rel="noreferrer">{label}</a>)}
    {attempts.map(attempt => <button key={attempt.id} type="button" className="link-button"
      onClick={() => open(attempt)}>Открыть отчёт · {roleNames[attempt.role]}</button>)}
    {!attempts.length && <span className="subtle">Доказательство не найдено.</span>}
    {visual && !featured.length && <span className="subtle">Кадры или запись не приложены.</span>}
  </div>;
}

function Decisions({ decisions, run, pending, send, open }: {
  decisions: Decision[]; run: Run; pending: boolean; send: SendAction; open: (attempt: Attempt) => void;
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  return <section className="section" aria-labelledby="decisions-title">
    <header className="section-head"><h2 id="decisions-title">Нужны решения</h2><span className="section-count">{decisions.length} ожидают</span></header>
    {!decisions.length ? <p className="empty-line">Решения не требуются.</p> : <div className="decisions">{decisions.map(d => {
      const details = decisionDetails(run, d);
      const checks = checkResults(run, d.taskIds[0], d.tree);
      return <article className="decision" id={'decision-' + d.id} tabIndex={-1} key={d.id}>
        <h3>{d.title}</h3>
        {details.isGate ? <CheckBadges checks={checks} waiting /> : <p>{d.reason}</p>}
        <EvidenceLinks attempts={details.attempts} run={run} open={open} visual={details.visual} />
        {details.isGate ? <>
          {checks.qa?.summary && <p className="decision-summary">{checks.qa.summary}</p>}
          {checks.reviewer?.summary && checks.reviewer.summary !== checks.qa?.summary &&
            <details><summary>Вывод ревью</summary><p>{checks.reviewer.summary}</p></details>}
        </> : d.evidence[0] && <p className="decision-summary">{d.evidence[0]}</p>}
        {d.options.length > 1 && <p>Рекомендация — {d.recommendation}</p>}
        <div className="decision-actions">
          {d.options.length > 1 && <label>Вариант для «{d.title}»
            <select disabled={pending} value={choices[d.id] ?? d.recommendation} onChange={(event) => {
              const choice = event.target.value;
              setChoices((current) => ({ ...current, [d.id]: choice }));
            }}>{d.options.map((option) => <option key={option}>{option}</option>)}</select>
          </label>}
          <button className="btn primary" type="button" disabled={pending}
            onClick={() => void send({ action: 'approve', decisionId: d.id, choice: choices[d.id] ?? d.recommendation })}>Одобрить</button>
        </div>
        <details className="decision-meta"><summary>Задача и снимок</summary>
          <p>{details.task?.title ?? 'Итог в Git'} · <code>{d.tree}</code></p>
        </details>
      </article>;
    })}</div>}
  </section>;
}

function Activity({ events }: { events: RunEvent[] }) {
  const recent = [...events].sort((a, b) => b.id - a.id).slice(0, 6);
  return <section className="section" aria-labelledby="activity-title">
    <header className="section-head"><h2 id="activity-title">Активность</h2></header>
    {!recent.length ? <p className="empty-line">Событий пока нет.</p> : <ol className="activity">{recent.map((e) => <li key={e.id}>
      <Icon name="activity" size={14} /><span className="event-text">{e.detail || e.type}</span><time dateTime={e.at}>{clock(e.at)}</time>
    </li>)}</ol>}
  </section>;
}

function Brief({ run }: { run: Run }) {
  const brief = run.brief;
  return <details className="brief section">
    <summary>Рамка запуска</summary>
    <div className="brief-content">
      {brief ? <>
        <p>{brief.result}</p>
        <div className="brief-columns">
          <BulletList title="Обязательные части" items={brief.deliverables} />
          <BulletList title="Критерии" items={brief.criteria} />
          <BulletList title="Точки одобрения" items={brief.gates} />
        </div>
      </> : <p>Проверяемые критерии появятся здесь после ответа PM.</p>}
      <h3>Исходная цель</h3>
      <p className="run-goal">{run.goal}</p>
    </div>
  </details>;
}

function BulletList({ title, items }: { title: string; items: string[] }) {
  return items.length ? <div><h3>{title}</h3><ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul></div> : null;
}

function Diff({ runId, tree }: { runId: string; tree: string | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<{ diff?: string; error?: string }>({});
  useEffect(() => {
    if (!expanded || !tree) return;
    const controller = new AbortController();
    setState({});
    const url = `/api/runs/${encodeURIComponent(runId)}/diff?tree=${encodeURIComponent(tree)}`;
    void json<{ diff: string }>(url, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setState(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ error: error instanceof Error ? error.message : 'Diff недоступен.' });
    });
    return () => controller.abort();
  }, [runId, tree, expanded]);
  if (!tree) return <p>Подтверждённого снимка пока нет.</p>;
  return <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
    <summary>Diff <code>{shortSha(tree)}</code></summary>
    <div className="details-body">
      {state.error ? <Notice error>{state.error}</Notice> : state.diff === undefined ? <p>Загрузка diff…</p> : state.diff
        ? <pre>{state.diff}</pre> : <p>Нет изменений относительно исходного коммита.</p>}
    </div>
  </details>;
}

function AttemptDetails({ attempt, run, expanded = false }: { attempt: Attempt; run: Run; expanded?: boolean }) {
  const outcome = attempt.outcome;
  const checks = outcome?.checks ?? [];
  const checkedFiles = new Set(checks.map((check) => check.artifact).filter(Boolean));
  const artifacts = (outcome?.artifacts ?? []).filter((file) => !checkedFiles.has(file));
  const verdict = (attempt.role === 'qa' || attempt.role === 'reviewer') && outcome?.ok && validRoleResult(attempt.role, outcome.value)
    ? outcome.value as Verdict : undefined;
  const [opened, setOpened] = useState(expanded);
  return <details id={'attempt-' + attempt.id} open={opened} onToggle={e => setOpened(e.currentTarget.open)}>
    <summary>{roleNames[attempt.role]} · {attemptNames[attempt.status]}{!currentAttempt(run, attempt) && ' · История'} <time className="attempt-meta" dateTime={attempt.startedAt}>{clock(attempt.startedAt)}</time></summary>
    <div className="details-body">
      {verdict?.summary && <p>{verdict.summary}</p>}
      {!!verdict?.findings?.length && <ul>{verdict.findings.map((item, i) => <li key={i}>{item}</li>)}</ul>}
      <dl className="detail-metadata">
        <dt>Попытка</dt><dd><code>{attempt.id}</code></dd>
        <dt>Модель</dt><dd>{attempt.model || 'Настройка Codex по умолчанию'}</dd>
        {attempt.tree && <><dt>Снимок</dt><dd><code>{attempt.tree}</code></dd></>}
        {attempt.endedAt && <><dt>Окончание</dt><dd><time dateTime={attempt.endedAt}>{clock(attempt.endedAt)}</time></dd></>}
        {outcome?.session && <><dt>Сессия</dt><dd><code>{outcome.session}</code></dd></>}
      </dl>
      {outcome?.reason && <p className="attempt-line">{outcome.reason}</p>}
      {!!checks.length && <ul className="attempt-line">{checks.map((check, i) => <li key={i}>
        {check.label} · {check.status}{check.exitCode != null ? ` · код ${check.exitCode}` : ''}
        {check.artifact && <> · <a href={fileLink(run.id, attempt.id, check.artifact)} target="_blank" rel="noreferrer">Артефакт проверки</a></>}
      </li>)}</ul>}
      {!!outcome?.actions?.length && <ul className="attempt-line">{outcome.actions.map((action, i) => <li key={i}><code>{action.command}</code> · код {action.exitCode ?? 'не получен'}</li>)}</ul>}
      {!!artifacts.length && <ul className="attempt-line">{artifacts.map((file) => <li key={file}><a href={fileLink(run.id, attempt.id, file)} target="_blank" rel="noreferrer">{file}</a></li>)}</ul>}
      {outcome?.value != null && <details><summary>Структурированный ответ</summary><div className="details-body"><pre>{JSON.stringify(outcome.value, null, 2)}</pre></div></details>}
    </div>
  </details>;
}

function ActionForm({ taskId, pending, send, rework = false }: { taskId?: string; pending: boolean; send: SendAction; rework?: boolean }) {
  const [text, setText] = useState('');
  async function submit(action: 'clarify' | 'rework') {
    const submitted = text;
    if (submitted.trim() && await send({ action, taskId, text: submitted.trim() })) {
      setText((current) => current === submitted ? '' : current);
    }
  }
  return <form onSubmit={(event) => { event.preventDefault(); void submit(rework ? 'rework' : 'clarify'); }}>
    <label className="form-label">Уточнение{taskId ? ' или причина переделки' : ' к цели'}<textarea value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} /></label>
    <div className="form-row">
      <button className="btn" type={rework ? "button" : "submit"} onClick={rework ? () => void submit("clarify") : undefined} disabled={pending || !text.trim()}>Добавить уточнение</button>
      {taskId && <button className={rework ? "btn primary" : "btn"} type={rework ? "submit" : "button"} disabled={pending || !text.trim()} onClick={rework ? undefined : () => void submit('rework')}>Попросить переделать</button>}
    </div>
  </form>;
}

function Drawer({ run, task, active, pending, error, close, send, initial }: {
  run: Run; active: boolean; task: Task; pending: boolean; error: string | null; close: () => void; send: SendAction;
  initial: { attemptId?: string; rework?: boolean };
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const labels = taskBadges(task, run, active);
  const attempts = run.attempts.filter((a) => a.taskId === task.id).slice().reverse();
  const notes = run.notes.filter((n) => n.taskId === task.id);
  const tree = taskSnapshot(run, task);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    const target = initial.rework ? dialog?.querySelector('textarea')
      : initial.attemptId ? document.getElementById('attempt-' + initial.attemptId)?.querySelector('summary') : undefined;
    target?.scrollIntoView({ block: 'center' });
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    return () => { if (dialog?.open) dialog.close(); };
  }, [initial]);
  return <dialog ref={ref} aria-labelledby="drawer-title" onCancel={(event) => { event.preventDefault(); close(); }} onClick={(event) => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left) close(); } }}>
    <header className="drawer-head">
      <div><span className="task-id">{task.id}</span><h2 id="drawer-title">{task.title}</h2></div>
      <button type="button" className="btn icon" onClick={close} aria-label="Закрыть карточку"><Icon name="close" /></button>
    </header>
    <div className="drawer-body">
      <section>
        <div className="badges">
          <Badge tone={task.status === 'done' ? 'good' : ''}>{task.status === 'blocked' ? 'Заблокировано' : stageNames[task.status]}</Badge>
          {labels.interrupted && <Badge tone="waiting">Прервано</Badge>}
          {labels.doubt && <Badge tone="waiting">Есть сомнение</Badge>}
        </div>
        <CheckBadges checks={checkResults(run, task.id, tree)} closed={task.status === 'done'} waiting={labels.waiting} />
        {task.description && <p>{task.description}</p>}
        {task.reason && <Notice>{task.reason}</Notice>}
        {labels.doubt && labels.doubt !== task.reason && <p>{labels.doubt}</p>}
        <dl className="detail-metadata attempt-line">
          <dt>Зависимости</dt><dd>{task.dependsOn.length ? task.dependsOn.map((id) => `${id} · ${run.tasks.find((t) => t.id === id)?.title ?? id}`).join(', ') : 'Нет'}</dd>
          {task.gate && <><dt>Точка одобрения</dt><dd>{task.gate}</dd></>}
          <dt>Профиль</dt><dd>{task.profile}</dd>
          {task.overrideModel && <><dt>Следующая попытка</dt><dd>{task.overrideModel}</dd></>}
          {labels.active.map((attempt) => <React.Fragment key={attempt.id}><dt>Активная роль</dt><dd>{roleNames[attempt.role]} · {attempt.model || 'Модель по умолчанию'}</dd></React.Fragment>)}
          {tree && <><dt>Снимок</dt><dd><code>{tree}</code></dd></>}
        </dl>
      </section>
      <section>{task.criteria.length ? <BulletList title="Критерии приёмки" items={task.criteria} /> : <p>Критерии ещё не записаны.</p>}</section>
      <section><h3>История попыток и доказательства</h3>{attempts.length ? attempts.map((attempt) => <AttemptDetails key={attempt.id} attempt={attempt} run={run} expanded={initial.attemptId === attempt.id} />) : <p>Попыток пока нет.</p>}</section>
      <section><h3>Изменения</h3><Diff key={tree ?? 'none'} runId={run.id} tree={tree} /></section>
      {!!notes.length && <section><h3>Заметки</h3><ul>{notes.map((n, i) => <li key={i}><time dateTime={n.at}>{clock(n.at)}</time> · {n.text}</li>)}</ul></section>}
      <section><h3>Действия</h3>{error && <Notice error>{error}</Notice>}<ActionForm taskId={task.id} pending={pending} send={send} rework={initial.rework} /></section>
    </div>
  </dialog>;
}

function RunDashboard({ detail, online, runs, select, send, pending, error }: {
  detail: RunDetail; online: boolean; runs: Run[]; select: (id: string) => void; send: SendAction; pending: boolean; error: string | null;
}) {
  const { run, events, active } = detail;
  const [view, setView] = useState<'summary' | 'board'>('summary');
  const [drawer, setDrawer] = useState<{ id: string; attemptId?: string; rework?: boolean } | null>(null);
  const [jump, setJump] = useState<{ id: string } | null>(null);
  const task = run.tasks.find(t => t.id === drawer?.id);
  const summary = summarizeRun(run, online, active);
  const decisions = run.decisions.filter(d => decisionDetails(run, d).current);
  const finalAttempts = run.attempts.filter(a => a.taskId === FINAL).slice().reverse();
  const sourceTitle = run.goal.trim().split('\n')[0]?.replace(/^#{1,6}\s+/, '') || 'Запуск';
  const title = sourceTitle.length > 104 ? sourceTitle.slice(0, 100).trimEnd() + '…' : sourceTitle;
  const locked = pending || !online;
  const openTask = (id: string) => setDrawer({ id });
  function go(id: string) {
    setView('summary');
    setJump({ id });
  }
  useEffect(() => {
    if (!jump) return;
    const target = document.getElementById(jump.id);
    if (!target) return;
    if (target instanceof HTMLDetailsElement) {
      target.open = true;
      target.querySelector('summary')?.focus({ preventScroll: true });
    } else target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }, [jump, view]);
  function openAttempt(attempt: Attempt) {
    if (attempt.taskId === FINAL) go('attempt-' + attempt.id);
    else setDrawer({ id: attempt.taskId, attemptId: attempt.id });
  }
  function primary() {
    const action = summary.action;
    if (!action) return;
    if (action.kind === 'decision') go('decision-' + action.id);
    if (action.kind === 'task') setDrawer({ id: action.id, rework: action.rework, attemptId: action.attemptId });
    if (action.kind === 'resume') void send({ action: 'resume' });
    if (action.kind === 'git') go('final-result');
  }
  return <>
    <header className="run-hero">
      <div>
        <p className="eyebrow">Текущий запуск</p>
        <h1 className="run-title" title={sourceTitle}>{title}</h1>
        <div className="run-metadata">
          <Badge tone={run.mode === 'fixture' ? 'waiting' : ''}>{run.mode === 'fixture' ? 'Тестовый адаптер' : 'Codex'}</Badge>
          <span className="meta" title={run.repo}><Icon name="folder" size={14} />{basename(run.repo)}</span>
          <span className="meta"><Icon name="branch" size={14} /><code>{run.branch}</code></span>
          {run.finalCommit && <span className="meta">Коммит <code title={run.finalCommit}>{shortSha(run.finalCommit)}</code></span>}
        </div>
        {runs.length > 1 && <div className="run-selector"><select aria-label="Выбрать запуск" value={run.id} onChange={(e) => select(e.target.value)}>
          {runs.map((entry) => <option key={entry.id} value={entry.id}>{basename(entry.repo)} · {entry.goal.trim().split('\n')[0].slice(0, 90)}</option>)}
        </select></div>}
      </div>
    </header>
    {!task && error && <Notice error>{error}</Notice>}
    <section className={'run-focus focus-' + summary.kind} aria-labelledby="focus-title">
      <div className="focus-main">
        <p className="eyebrow">Сейчас</p>
        <h2 id="focus-title">{summary.title}</h2>
        {summary.task && <button className="link-button focus-task" type="button" onClick={() => openTask(summary.task!.id)}>{summary.task.title}</button>}
        <p className="focus-reason">{summary.reason.length > 230 && summary.action ? summary.reason.slice(0, 227).trimEnd() + '…' : summary.reason}</p>
        {summary.blockedProof && <EvidenceLinks attempts={[summary.blockedProof.attempt]} run={run} open={openAttempt} />}
      </div>
      <div>
        <p className="eyebrow">Что подтверждено</p>
        <p className="focus-progress">Закрыто задач {run.tasks.filter(t => t.status === 'done').length} из {run.tasks.length}</p>
        {(summary.task || summary.checks.qa || summary.checks.reviewer) &&
          <CheckBadges checks={summary.checks} waiting={Boolean(summary.decision)} />}
        {!!summary.activeAttempts.length && summary.kind === 'decision' &&
          <p className="subtle">Параллельно идут другие попытки ({summary.activeAttempts.length}).</p>}
      </div>
      <div>
        <p className="eyebrow">Дальше</p>
        <p className="focus-next">{summary.next}</p>
        {(summary.action || (active && !run.paused && online && run.status !== 'done')) && <div className="hero-actions">
          {summary.action && <button className="btn primary" type="button" disabled={summary.action.kind === 'resume' && locked} onClick={primary}>{summary.action.label}</button>}
          {active && !run.paused && online && run.status !== 'done' &&
            <button className="btn" type="button" disabled={locked} onClick={() => void send({ action: 'pause' })}><Icon name="pause" />Пауза</button>}
        </div>}
      </div>
    </section>
    <section className="dashboard" aria-label="Ход запуска">
      <div className="tabbar">
        <nav className="tabs" aria-label="Вид запуска">
          <button type="button" className="tab" aria-pressed={view === 'summary'} onClick={() => setView('summary')}><Icon name="activity" />Сводка</button>
          <button type="button" className="tab" aria-pressed={view === 'board'} onClick={() => setView('board')}><Icon name="board" />Доска</button>
        </nav>
        <details className="tab-info"><summary>Данные запуска</summary><code>{run.id}</code></details>
      </div>
      <Decisions decisions={decisions} run={run} pending={locked} send={send} open={openAttempt} />
      <Board run={run} active={online && active} open={openTask} />
      {view === 'summary' && <>
        <Activity events={events} />
        <Brief run={run} />
        {(run.status === 'done' || run.finalTree || finalAttempts.length > 0) && <section id="final-result" tabIndex={-1} className="section final-result">
          <header className="section-head"><h2>Итог в Git</h2></header>
          <dl className="detail-metadata"><dt>Ветка</dt><dd><code>{run.branch}</code></dd>{run.finalCommit && <><dt>Коммит</dt><dd><code>{run.finalCommit}</code></dd></>}<dt>Worktree</dt><dd><code>{run.worktree}</code></dd></dl>
          <Diff key={run.finalTree ?? 'none'} runId={run.id} tree={run.finalTree} />
          {finalAttempts.map(attempt => <AttemptDetails key={attempt.id + (jump?.id === 'attempt-' + attempt.id ? '-open' : '')}
            attempt={attempt} run={run} expanded={jump?.id === 'attempt-' + attempt.id} />)}
        </section>}
        <details className="brief section"><summary>Уточнение к запуску</summary><div className="brief-content"><ActionForm pending={locked} send={send} />
          {!!run.notes.filter((note) => !note.taskId).length && <ul className="run-notes">{run.notes.filter((note) => !note.taskId).map((note, i) => <li key={i}><time dateTime={note.at}>{clock(note.at)}</time> · {note.text}</li>)}</ul>}
        </div></details>
      </>}
    </section>
    {task && drawer && <Drawer key={drawer.id + (drawer.attemptId ?? '') + (drawer.rework ? '-rework' : '')}
      run={run} task={task} active={online && active} pending={locked} error={error} close={() => setDrawer(null)} send={send} initial={drawer} />}
  </>;
}

function Metric({ value, label }: { value: string | number; label: string }) {
  return <div className="metric"><div className="metric-value">{value}</div><div className="metric-label">{label}</div></div>;
}

function idFromURL() { return new URLSearchParams(location.search).get('run'); }
function App() {
  const [selected, setSelected] = useState(idFromURL);
  const [runs, setRuns] = useState<Run[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [connection, setConnection] = useState<'loading' | 'online' | 'offline'>('loading');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const refresh = useRef<() => void>(() => undefined);
  const [refreshVersion, setRefreshVersion] = useState(0);
  refresh.current = () => setRefreshVersion((v) => v + 1);

  function choose(id: string | null) {
    const url = new URL(location.href);
    if (id) url.searchParams.set('run', id); else url.searchParams.delete('run');
    history.replaceState(null, '', url.href);
    setActionError(null);
    setSelected(id);
  }

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let cycle = 0;
    async function poll() {
      try {
        if (cycle % 4 === 0 || !selected) {
          const result = await json<{ runs: Run[] }>('/api/runs', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
          if (controller.signal.aborted) return;
          setRuns(result.runs);
          if ((!selected || !result.runs.some((run) => run.id === selected)) && result.runs.length) {
            choose(result.runs[0].id);
            return;
          }
        }
        if (selected) {
          const result = await json<RunDetail>(`/api/runs/${encodeURIComponent(selected)}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
          if (controller.signal.aborted) return;
          setDetail(result);
        }
        setConnection('online');
        setConnectionError(null);
      } catch (error) {
        if (!controller.signal.aborted) {
          setConnection('offline');
          setConnectionError(error instanceof Error ? error.message : 'Ошибка подключения');
          cycle = -1;
        }
      } finally {
        if (!controller.signal.aborted) {
          cycle += 1;
          timer = setTimeout(() => { void poll(); }, 1400);
        }
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [selected, refreshVersion]);

  async function send(action: Action) {
    if (!selected || connection !== 'online' || lock.current) return false;
    lock.current = true;
    setPending(true);
    setActionError(null);
    try {
      await json<unknown>(`/api/runs/${encodeURIComponent(selected)}/actions`, {
        signal: AbortSignal.timeout(10000),
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Autopilot': 'local' }, body: JSON.stringify(action),
      });
      refresh.current();
      return true;
    } catch (error) {
      if (error instanceof TypeError || error instanceof DOMException) {
        setConnection('offline');
        setConnectionError('Не удалось подтвердить действие. Доска сверит состояние при подключении.');
        refresh.current();
      } else setActionError(error instanceof Error ? error.message : 'Не удалось сохранить действие.');
      return false;
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  const current = detail?.run.id === selected ? detail : null;
  return <>
    <header className="topbar"><div className="shell">
      <div className="brand"><span className="brand-mark"><Icon name="pilot" size={20} /></span>Автопилот</div><a href="/?delivery=1">Delivery</a>
      <span className="connection"><span className={`connection-dot${connection === 'online' ? '' : ' offline'}`} />{connection === 'online' ? 'Локальное подключение' : connection === 'offline' ? 'Нет подключения' : 'Подключение…'}</span>
    </div></header>
    <main className="shell">
      {connectionError && <Notice error>Доска не связалась с локальным сервером. Показываем последнее сохранённое состояние и повторяем подключение. {connectionError}</Notice>}
      {current ? <RunDashboard key={current.run.id} detail={current} online={connection === 'online'} runs={runs} select={choose} send={send} pending={pending} error={actionError} />
        : <div className="run-empty">
          <h1>{connection === 'loading' || selected ? 'Загрузка запуска…' : 'Нет сохранённых запусков'}</h1>
          {connection !== 'loading' && !selected && <p>Запустите автопилот из терминала в целевом репозитории. Доска подхватит состояние автоматически.</p>}
        </div>}
    </main>
  </>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Не найден контейнер приложения.');
createRoot(root).render(new URLSearchParams(location.search).has('delivery') ? <Delivery /> : <App />);
