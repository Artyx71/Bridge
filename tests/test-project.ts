import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/storage.ts'
import { createRun } from '../src/service.ts'
import { git, inspectProject } from '../src/workspace.ts'
import type { RunOptions } from '../src/service.ts'

export function projectFixture(options: RunOptions) {
  const temp = mkdtempSync(join(tmpdir(), 'autopilot-test-'))
  const repo = join(temp, 'repo'), home = join(temp, 'state')
  mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Проверка автопилота'])
  git(repo, ['config', 'user.email', 'autopilot-test@example.invalid'])
  writeFileSync(join(repo, 'README.md'), 'Исходный README\n')
  git(repo, ['add', '--', 'README.md'])
  git(repo, ['commit', '-qm', 'Первый коммит'])
  const store = new Store(home)
  const project = { passport: inspectProject(repo), models: {}, checks: [], setup: [], codex: { state: 'unverified' as const } }
  store.saveProject(project)
  const run = createRun(store, project, { ...options, mode: 'fixture' })
  return { temp, repo, home, store, run, remove: () => { store.close(); rmSync(temp, { recursive: true, force: true }) } }
}
