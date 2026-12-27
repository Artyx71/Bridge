import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import type { CommandEvent, FailureKind } from './domain.ts';

const requiredOptions = [
  '--config', '--json', '--output-schema', '--output-last-message', '--model',
  '--cd', '--sandbox', '--add-dir', '--skip-git-repo-check', '--ignore-user-config',
];

function cliHelp(args: string[]): string {
  const result = spawnSync('codex', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8_000, maxBuffer: 256_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(result.error && 'code' in result.error && result.error.code === 'ENOENT'
      ? 'Codex CLI не найден в PATH.' : 'Не удалось прочитать справку установленного Codex CLI.');
  }
  return result.stdout.trim();
}

export function capabilities(): { version: string; flags: string[] } {
  const version = cliHelp(['--version']);
  const help = cliHelp(['exec', '--help']);
  const flags = [...new Set(help.match(/--[a-z][a-z-]+/g) ?? [])];
  const missing = requiredOptions.filter((option) => !flags.includes(option));
  if (!/\bcodex-cli\s+\d+\.\d+\.\d+/.test(version) || missing.length ||
      !help.includes('workspace-write') || !help.includes('read-only')) {
    throw new Error(`Установленный Codex CLI не подтверждает обязательные возможности: ${missing.join(', ') || 'версия или режим доступа'}.`);
  }
  return { version, flags: requiredOptions };
}

export function configuredDefaultModel(): string | undefined {
  try {
    const raw = readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const match = /^\s*model\s*=\s*(["'])([\w][\w./:@+-]{0,149})\1\s*(?:#.*)?$/.exec(line);
      if (match) return match[2];
    }
  } catch { /* Явный профиль или локальный выбор CLI остаются доступны. */ }
}

export function codexJob(input: {
  cwd: string; artifacts: string; schemaPath: string; outputPath: string;
  model?: string; write: boolean; artifactsOnly?: boolean; prompt: string;
}): { argv: string[]; stdin: string } {
  const argv = [
    'codex', 'exec', '--ignore-user-config', '--json', '--skip-git-repo-check',
    '--sandbox', (input.write || input.artifactsOnly) ? 'workspace-write' : 'read-only',
    '--cd', resolve(input.cwd), '--output-schema', resolve(input.schemaPath),
    '--output-last-message', resolve(input.outputPath),
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    '-c', 'features.hooks=false', '-c', 'features.plugins=false',
    '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
    '-c', 'shell_environment_policy.inherit="core"',
  ];
  if (input.artifactsOnly) argv.push('--add-dir', resolve(input.artifacts));
  if (input.write || input.artifactsOnly) argv.push(
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
  );
  if (input.model !== undefined) {
    if (!/^[\w][\w./:@+-]{0,149}$/.test(input.model)) throw new Error('Некорректный идентификатор модели Codex.');
    argv.push('--model', input.model);
  }
  argv.push('-');
  return { argv, stdin: input.prompt };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function redact(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, '[скрытый ключ]')
    .replace(/\bBearer\s+[^\s,;'"&]+/gi, 'Bearer [скрыто]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{9,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[скрыто]')
    .replace(/((?:api[_-]?key|token|password|passwd|secret)[\w-]*["']?\s*[=:]\s*|--(?:api[_-]?key|token|password|secret)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,]+)(?<!\$)/gi, '$1[скрыто]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[скрыто]@');
}

function processFailure(diagnostic: string): { reason: string; kind: FailureKind } {
  if (/model[_ ]not[_ ]found|(?:model|модель).{0,180}(?:not (?:available|supported|found|exist)|does not exist|unavailable|unsupported)|unsupported[_ ]model|does not have access to (?:the )?model/i.test(diagnostic)) {
    return { kind: 'model', reason: 'Codex отклонил запрошенную модель. Выберите доступную модель или проверьте доступ к ней.' };
  }
  if (/\b401\b|\b403\b|not logged in|access denied|unauthorized|authentication|failed to refresh|missing.*api key/i.test(diagnostic)) {
    return { kind: 'environment', reason: 'Codex не подтвердил авторизацию или доступ. Проверьте локальный вход и доступ к модели.' };
  }
  if (/read-only file system|permission denied|not permitted|sandbox|bubblewrap|failed to initialize|no such file|ENOENT|unexpected argument|error:.*config/i.test(diagnostic)) {
    return { kind: 'environment', reason: 'Codex не удалось запустить в этом окружении. Проверьте совместимость CLI, файловые права и доступность sandbox.' };
  }
  if (/\b429\b|rate limit|usage limit|quota exceeded/i.test(diagnostic)) return {kind:'environment', reason:'Codex rate limit'};
  if (/\b429\b|\b50[0234]\b|rate limit|stream disconnected|connection|transport|network|timed? out|reconnect/i.test(diagnostic)) {
    return { kind: 'transient', reason: 'Временный сбой соединения или сервиса Codex.' };
  }
  return { kind: 'environment', reason: 'Процесс Codex завершился ошибкой без подтверждённого результата.' };
}

export function parseCodex(events: string, lastMessage: string, exitCode: number | null, stderr: string): {
  session?: string; value?: unknown; reason?: string; kind?: FailureKind; actions: CommandEvent[];
} {
  let session: string | undefined;
  let completed = 0;
  let failed = false;
  let malformed = false;
  let afterTerminal = false;
  const diagnostics: string[] = [];
  const actions: CommandEvent[] = [];
  for (const line of events.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = record(JSON.parse(line));
      if (!event || typeof event.type !== 'string') { malformed = true; continue; }
      if ((completed || failed) && event.type !== 'error') afterTerminal = true;
      if (event.type === 'thread.started' && typeof event.thread_id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(event.thread_id)) {
        if (session !== undefined) malformed = true;
        session = event.thread_id;
      }
      if (event.type === 'turn.completed') completed++;
      if (event.type === 'turn.failed') failed = true;
      if (event.type === 'error' || event.type === 'turn.failed') {
        const detail = event.message ?? record(event.error)?.message;
        if (typeof detail === 'string') diagnostics.push(detail.slice(0, 4_000));
      }
      if (event.type === 'item.completed') {
        const item = record(event.item);
        if (item?.type === 'command_execution' && typeof item.command === 'string' &&
            typeof item.exit_code === 'number' && Number.isInteger(item.exit_code) && actions.length < 50) {
          const sensitive = /(?:\.codex|\.ssh|\.aws|\.env|printenv|auth\.json|credentials|private[_-]?key)/i.test(item.command);
          const output = !sensitive && typeof item.aggregated_output === 'string'
            ? redact(item.aggregated_output).trim().slice(-1800) : '';
          actions.push({ command: redact(item.command).slice(0, 500), exitCode: item.exit_code, ...(output ? { output } : {}) });
        }
      }
    } catch { malformed = true; }
  }
  const result = { session, actions };
  if (exitCode === null) return { ...result, kind: 'interrupted', reason: 'Процесс Codex прерван.' };
  if (exitCode !== 0 || failed) return { ...result, ...processFailure(`${diagnostics.join('\n')}\n${stderr.slice(-8_000)}`) };
  if (malformed || completed !== 1 || afterTerminal) {
    if (!malformed && !completed) return { ...result, kind: 'invalid', reason: 'В потоке Codex нет терминального события turn.completed.' };
    return { ...result, kind: 'invalid', reason: 'Поток событий Codex повреждён или содержит лишние события после завершения.' };
  }
  try {
    const value: unknown = JSON.parse(lastMessage);
    if (!record(value)) return { ...result, kind: 'invalid', reason: 'Финальный ответ Codex не является объектом JSON.' };
    return { ...result, value };
  } catch {
    return { ...result, kind: 'invalid', reason: 'Финальный JSON-ответ Codex отсутствует или повреждён.' };
  }
}
