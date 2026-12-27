// Synthetic integration fixture. The only delivered input is the revision file.
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

test('output', async (t) => {
  const db = new DatabaseSync('/tmp/fixture.db')
  t.after(() => db.close())
  db.exec('CREATE TABLE revisions(value TEXT PRIMARY KEY)')
  const cli = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const fs = require('node:fs')
    if(fs.existsSync('file0.txt'))process.stdout.write(fs.readFileSync('file0.txt','utf8').trim())
  `,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(cli.status, 0)
  assert.equal(cli.stderr, '')
  const server = createServer((req, res) => {
    if (req.url !== '/revision') {
      res.writeHead(404).end()
      return
    }
    db.prepare('INSERT OR IGNORE INTO revisions VALUES(?)').run(cli.stdout)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(db.prepare('SELECT value FROM revisions').get()))
  })
  t.after(() => server.close())
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  assert.equal((await fetch(url + '/other')).status, 404)
  const before = db.prepare('SELECT count(*) n FROM revisions').get().n
  assert.equal(before, 0)
  const responses = await Promise.all([fetch(url + '/revision'), fetch(url + '/revision')])
  const after = db.prepare('SELECT count(*) n FROM revisions').get().n
  assert.equal(after, 1)
  t.diagnostic(JSON.stringify({ cli: cli.status, http: responses.map((r) => r.status), before, after }))
  for (const response of responses) {
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/json')
    assert.match((await response.json()).value, /^revision [12]$/, 'expected output')
  }
})
