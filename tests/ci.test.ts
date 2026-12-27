import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { verifyArtifact, diagnose } from '../src/ci.ts'
import type { Binding } from '../src/ci.ts'
import { hash } from '../src/planner.ts'

const binding: Binding = {
  schemaVersion: 1,
  repository: 'example/demo',
  pr: 91,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  testedSha: 'c'.repeat(40),
  runId: 101,
  runAttempt: 1,
  workflowPath: '.github/workflows/ci.yml',
}
function fixture(mode = '') {
  return execFileSync('python3', [
    '-I',
    '-c',
    `
import zipfile,io,sys,hashlib,warnings
warnings.simplefilter("ignore")
out=io.BytesIO()
m=sys.argv[1]
with zipfile.ZipFile(out,"w",compression=8) as z:
    sums=""
    for path,b in [("manifest.json",sys.argv[2].encode()),("result.json",b'{"passed":1}')]:
        z.writestr(path,b)
        sums+=hashlib.sha256(b).hexdigest()+"  "+path+"\\n"
    if m=="link":
        item=zipfile.ZipInfo("link")
        item.external_attr=0o120777<<16
        z.writestr(item,"/etc")
    elif m=="bomb":z.writestr("a",b"1"*999999)
    elif m and m!="sums":z.writestr(m,"x")
    z.writestr("SHA256SUMS",sums if m!="sums" else "bad")
sys.stdout.buffer.write(out.getvalue())
`,
    mode,
    JSON.stringify(binding),
  ])
}
function check(bytes: Buffer, required = ['result.json'], extra = {}, expected = binding) {
  return verifyArtifact(
    expected,
    required,
    {
      id: 5,
      name: 'sample',
      expired: false,
      expires_at: '2099-01-01T00:00:00Z',
      digest: 'sha256:' + hash(bytes),
      size_in_bytes: bytes.length,
      workflow_run: { id: 101, head_sha: binding.headSha, repository_id: 1, head_repository_id: 1 },
      ...extra,
    },
    bytes,
  )
}
test('CI reads actual files and rejects stale binding, expired metadata and missing required video', () => {
  const b = fixture()
  assert.equal(check(b).artifactId, 5)
  for (const field of ['repository', 'pr', 'headSha', 'baseSha', 'testedSha', 'runId', 'runAttempt', 'workflowPath'])
    assert.throws(() => check(b, undefined, {}, { ...binding, [field]: 'other' }))
  for (const metadata of [{ expired: true }, { digest: 'sha256:wrong' }, { expires_at: '2000-01-01' }, { id: 0 }])
    assert.throws(() => check(b, undefined, metadata))
  assert.throws(() => check(b, ['journey.webm']), /missing evidence/)
  assert.throws(() => check(Buffer.of(0)))
  for (const mode of ['link', 'bomb', '../bad', 'result.json', 'RESULT.json', 'sums'])
    assert.throws(() => check(fixture(mode)), /invalid|unsafe|limits/)
})
test('CI classifies observations without assuming a confirmed root cause', () => {
  for (const [text, category] of Object.entries({
    test: 'test',
    tsc: 'type',
    clippy: 'lint',
    flaky: 'flaky candidate',
    install: 'dependency',
    forbidden: 'permissions',
    panic: 'implementation',
    'runner lost': 'infrastructure',
    'bad gateway': 'provider outage',
    '???': 'unknown',
  })) {
    assert.equal(diagnose(text).category, category)
    assert.equal(diagnose(text).rootCause, null)
  }
})
