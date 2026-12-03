import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export function durableWrite(path: string, text: string): void {
  const temp = path + '.' + randomUUID() + '.tmp'
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, text)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  renameSync(temp, path)
  const folder = openSync(dirname(path), 'r')
  try { fsyncSync(folder) } finally { closeSync(folder) }
}

export function redact(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [скрыто]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[скрыто]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi, '$1[скрыто]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[скрыто]@')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

export function publicError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 1000)
}
