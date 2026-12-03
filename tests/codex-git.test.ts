import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codexJob, parseCodex } from '../src/codex.ts'
import {
  capture, ensureWorktree, finalize, git, inspectProject, knownSnapshot,
  materialize, snapshotDiff, verifyMaterialization,
} from '../src/workspace.ts'

const terminal = '{"type":"turn.completed"}\n'

test('Codex принимает только терминальный успех и финальный объект, скрывает секрет из метаданных', () => {
  const secret = 'sk-tracker-fixture-only-0000'
  const events = [
    { type: 'thread.started', thread_id: 'tracker-fixture-123' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'command_execution', command: `printf %s ${secret}`, exit_code: 3 } },
    { type: 'turn.completed' },
  ].map(e => JSON.stringify(e)).join('\n')
  const parsed = parseCodex(events, '{"ok":true}', 0, '')
  assert.equal(parsed.session, 'tracker-fixture-123')
  assert.deepEqual(parsed.value, { ok: true })
  assert.deepEqual(parsed.actions, [{ command: 'printf %s [скрыто]', exitCode: 3 }])
  assert.equal(JSON.stringify(parsed).includes(secret), false)
  assert.equal(parseCodex('', '{"ok":true}', 0, '').kind, 'invalid')
  assert.equal(parseCodex(terminal, '', 0, '').kind, 'invalid')
  assert.equal(parseCodex(terminal, '[]', 0, '').kind, 'invalid')
  assert.equal(parseCodex(terminal + '{"type":', '{"ok":true}', 0, '').kind, 'invalid')
  assert.equal(parseCodex(terminal + terminal, '{"ok":true}', 0, '').kind, 'invalid')
  assert.equal(parseCodex(terminal, '{"ok":true}', null, '').kind, 'interrupted')
  assert.equal(parseCodex(terminal, '{"ok":true}', 1, 'model_not_found').kind, 'model')
  assert.equal(parseCodex(terminal, '{"ok":true}', 1, 'read-only file system').kind, 'environment')
  assert.equal(parseCodex('{"type":"turn.failed","error":{"message":"connection lost"}}\n', '', 1, '').kind, 'transient')
})

test('Вызов Codex использует безопасный режим роли и передаёт подсказку только через stdin', () => {
  const input = { cwd: '/tmp/worktree', artifacts: '/tmp/artifacts', schemaPath: '/tmp/s.json', outputPath: '/tmp/out', prompt: 'Текст цели', model: 'allowed-model' }
  const qa = codexJob({ ...input, write: false })
  const implementer = codexJob({ ...input, write: true })
  assert.deepEqual(qa.argv.slice(0, 2), ['codex', 'exec'])
  assert(qa.argv.includes('read-only'))
  assert(implementer.argv.includes('workspace-write'))
  assert(implementer.argv.includes('sandbox_workspace_write.network_access=false'))
  assert(!implementer.argv.some(a => /dangerously|--trust|--add-dir|--resume/.test(a)))
  assert(qa.argv.includes('approval_policy="never"'))
  assert(!qa.argv.includes(input.prompt))
  assert.equal(qa.argv.at(-1), '-')
  assert.equal(qa.stdin, input.prompt)
  assert.throws(() => codexJob({ ...input, write: true, model: '--unsafe-option' }), /идентификатор модели/)
})

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'autopilot-git-test-'))
  const repo = join(folder, 'repo')
  const dir = join(folder, 'run')
  mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Tracker Test'])
  git(repo, ['config', 'user.email', 'tracker@example.invalid'])
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test","dev":"node index.mjs"}}')
  writeFileSync(join(repo, '.gitignore'), 'ignored-*\n')
  writeFileSync(join(repo, '.gitattributes'), 'base.txt export-ignore\n')
  writeFileSync(join(repo, 'base.txt'), 'original\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'base'])
  const passport = inspectProject(repo)
  const run = { id: 'git-test', repo, dir, worktree: join(dir, 'worktree'), branch: 'autopilot/git-test', base: passport.head }
  return { folder, repo, dir, passport, run }
}

test('Реальный Git сохраняет исходную папку, материализует точное дерево и сверяет итоговый коммит повторно', () => {
  const { folder, repo, dir, passport, run } = fixture()
  try {
    writeFileSync(join(repo, 'work.txt'), 'чужая правка')
    assert.deepEqual(passport.checks, [{ label: 'npm run test', argv: ['npm', 'run', 'test'] }])
    assert.deepEqual(passport.workflows, ['npm run dev'])
    ensureWorktree(run)
    ensureWorktree(run)
    writeFileSync(join(run.worktree, 'base.txt'), 'updated\n')
    writeFileSync(join(run.worktree, 'ignored-force'), 'forced\n')
    git(run.worktree, ['add', '-f', 'ignored-force'])
    writeFileSync(join(run.worktree, 'ignored-true'), 'omitted\n')
    writeFileSync(join(run.worktree, 'script.sh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(run.worktree, 'script.sh'), 0o755)
    symlinkSync('base.txt', join(run.worktree, 'link'))
    const stagedBefore = git(run.worktree, ['diff', '--cached'])
    const tree = capture(run)
    assert.equal(git(run.worktree, ['diff', '--cached']), stagedBefore)
    assert(knownSnapshot(run, tree))
    assert(!knownSnapshot({ ...run, id: 'other' }, tree))
    assert(snapshotDiff(run, tree).includes('+updated'))
    const clone = join(dir, 'clone')
    materialize(run, tree, clone)
    verifyMaterialization(run, tree, clone)
    assert.equal(readFileSync(join(clone, 'link'), 'utf8'), 'updated\n')
    assert.equal(readFileSync(join(clone, 'ignored-force'), 'utf8'), 'forced\n')
    assert.throws(() => readFileSync(join(clone, 'ignored-true')))
    writeFileSync(join(clone, 'generated-file'), 'Побочный файл от сборки')
    verifyMaterialization(run, tree, clone)
    writeFileSync(join(clone, 'base.txt'), 'wrong')
    assert.throws(() => verifyMaterialization(run, tree, clone), /изменила исходник/)
    const commit = finalize(run, tree)
    assert.equal(finalize(run, tree), commit)
    assert.equal(git(run.worktree, ['rev-parse', 'HEAD^']), passport.head)
    assert.equal(git(run.worktree, ['rev-parse', 'HEAD^{tree}']), tree)
    assert.equal(git(run.worktree, ['status', '--porcelain']), '')
    assert.equal(git(repo, ['rev-parse', 'HEAD']), passport.head)
    assert.equal(readFileSync(join(repo, 'work.txt'), 'utf8'), 'чужая правка')
    assert.equal(readFileSync(join(repo, 'base.txt'), 'utf8'), 'original\n')
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

test('Git-адаптер не затирает неполный checkout и не следует за ссылкой наружу', () => {
  const { folder, repo, dir, run } = fixture()
  try {
    ensureWorktree(run)
    const tree = capture(run)
    symlinkSync(repo, join(dir, 'redirect'))
    assert.throws(() => materialize(run, tree, join(dir, 'redirect', 'nested')), /содержит ссылку/)
    assert.throws(() => readFileSync(join(repo, 'nested', 'base.txt')))
    symlinkSync(repo, join(run.worktree, 'external-link'))
    const maliciousTree = capture(run)
    assert.throws(() => materialize(run, maliciousTree, join(dir, 'clone')), /абсолютную/)
    writeFileSync(join(run.worktree, 'base.txt'), 'сохранить\n')
    rmSync(join(dir, 'worktree-ready'))
    assert.throws(() => ensureWorktree(run), /checkout не чистый/)
    assert.equal(readFileSync(join(run.worktree, 'base.txt'), 'utf8'), 'сохранить\n')
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

test('Итоговый коммит не создаётся с новым значением, похожим на ключ', () => {
  const { folder, run } = fixture()
  try {
    ensureWorktree(run)
    writeFileSync(join(run.worktree, 'base.txt'), `OPENAI_API_KEY=sk-${'FakeFixture0'.repeat(4)}\n`)
    assert.throws(() => finalize(run, capture(run)), /похожее на секрет/)
    assert.equal(git(run.worktree, ['rev-parse', 'HEAD']), run.base)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

test('Отклоняющий pre-commit из настроенного каталога не обходится, ветка и правки сохраняются', () => {
  const { folder, repo, run } = fixture()
  try {
    ensureWorktree(run)
    const hooks = join(folder, 'custom-hooks')
    mkdirSync(hooks)
    const hook = join(hooks, 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho tracker-fixture-rejected >&2\nexit 13\n')
    chmodSync(hook, 0o755)
    git(repo, ['config', 'core.hooksPath', hooks])
    writeFileSync(join(run.worktree, 'base.txt'), 'сохранить\n')
    git(run.worktree, ['add', 'base.txt'])
    assert.throws(() => git(run.worktree, ['commit', '-qm', 'probe']), /tracker-fixture-rejected/)
    const tree = capture(run)
    assert.throws(() => finalize(run, tree), /активны Git-хуки pre-commit/)
    assert.equal(git(run.worktree, ['rev-parse', 'HEAD']), run.base)
    assert.equal(git(repo, ['rev-parse', 'HEAD']), run.base)
    assert.equal(readFileSync(join(run.worktree, 'base.txt'), 'utf8'), 'сохранить\n')
    assert.equal(capture(run), tree)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

test('Обязательная подпись блокирует автоматический коммит без перемещения ветки', () => {
  const { folder, repo, run } = fixture()
  try {
    ensureWorktree(run)
    git(repo, ['config', 'commit.gpgSign', 'true'])
    writeFileSync(join(run.worktree, 'base.txt'), 'требует подписи\n')
    const tree = capture(run)
    assert.throws(() => finalize(run, tree), /требует подпись commit.gpgSign/)
    assert.equal(git(run.worktree, ['rev-parse', 'HEAD']), run.base)
    assert.equal(capture(run), tree)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
