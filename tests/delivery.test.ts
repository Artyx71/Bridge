import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/storage.ts'
import { checkpoint, jobs, pause, paused } from '../src/journal.ts'
import type { Job } from '../src/journal.ts'

test('v1 → v2 retains run history, denies phase skips and persists pause', t=>{
  const dir=mkdtempSync(join(tmpdir(),'migration-'))
  const db=new DatabaseSync(join(dir,'state.sqlite'))
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,payload TEXT); INSERT INTO runs VALUES('old','{"attempts":[1],"decisions":[2]}'); PRAGMA user_version=1`)
  db.close()
  const s=new Store(dir)
  t.after(()=>{s.close();rmSync(dir,{recursive:true})})
  assert.deepEqual(s.get('old').attempts,[1])
  const j={repository:'a/b',issue:1} as Job
  checkpoint(s,j,'implementing','start')
  assert.throws(()=>checkpoint(s,j,'ready_for_human','skip'))
  assert.equal(jobs(s,'a/b')[0].phase,'implementing')
  pause(s,'a/b',0,true)
  assert.ok(paused(s,'a/b',1))
})
