import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { stamp } from './domain.ts'
import type { Event, Project, Run } from './domain.ts'

export class Store {
  readonly db: DatabaseSync
  readonly home: string
  constructor(home: string) {
    this.home = home
    mkdirSync(home, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(home, 'state.sqlite'))
    this.db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
    this.tx(() => {
      const row = this.db.prepare('PRAGMA user_version').get()
      if (row?.user_version === 0) this.db.exec(`
        CREATE TABLE projects (root TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE runs (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE events (
          id INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          at TEXT NOT NULL, type TEXT NOT NULL, detail TEXT NOT NULL
        );
        CREATE INDEX events_run_id ON events (run_id,id);
        PRAGMA user_version=1;
      `)
      if (row?.user_version === 0 || row?.user_version === 1) this.db.exec(`
        CREATE TABLE delivery (repo TEXT, issue INTEGER, payload TEXT NOT NULL, PRIMARY KEY(repo,issue));
        CREATE TABLE delivery_log (id INTEGER PRIMARY KEY, repo TEXT, issue INTEGER, at TEXT, reason TEXT, payload TEXT);
        CREATE INDEX delivery_history ON delivery_log(repo,issue,id);
        CREATE TABLE delivery_control (repo TEXT, issue INTEGER, paused INTEGER, PRIMARY KEY(repo,issue));
        PRAGMA user_version=2;
      `)
      if([0,1,2].includes(Number(row?.user_version)))this.db.exec(`
        CREATE TABLE verification_events (
          id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), input TEXT NOT NULL,
          payload TEXT NOT NULL, UNIQUE(run_id,input)
        );
        CREATE TABLE review_receipts(request TEXT PRIMARY KEY, repo TEXT, issue INTEGER, reviewer TEXT, at TEXT);
        PRAGMA user_version=3;
      `)
      else if (row?.user_version !== 3) throw new Error('Версия SQLite не поддерживается')
    })
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  project(root: string): Project | undefined {
    const row = this.db.prepare('SELECT payload FROM projects WHERE root=?').get(root)
    return row ? JSON.parse(String(row.payload)) : undefined
  }
  saveProject(project: Project): void {
    this.db.prepare('INSERT INTO projects VALUES (?,?) ON CONFLICT(root) DO UPDATE SET payload=excluded.payload')
      .run(project.passport.root, JSON.stringify(project))
  }
  create(run: Run): void {
    this.tx(() => {
      this.db.prepare('INSERT INTO runs VALUES (?,?)').run(run.id, JSON.stringify(run))
      this.event(run.id, 'run.created', 'Запуск сохранён до создания рабочей копии')
    })
  }
  get(id: string): Run {
    const row = this.db.prepare('SELECT payload FROM runs WHERE id=?').get(id)
    if (!row) throw new Error('Запуск не найден')
    return JSON.parse(String(row.payload))
  }
  list(): Run[] {
    return this.db.prepare('SELECT payload FROM runs ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.payload)))
  }
  change(id: string, type: string, fn: (run: Run) => void, detail = ''): Run {
    return this.tx(() => {
      const run = this.get(id)
      const before = JSON.stringify(run)
      fn(run)
      if (JSON.stringify(run) === before) return run
      run.updatedAt = stamp()
      this.db.prepare('UPDATE runs SET payload=? WHERE id=?').run(JSON.stringify(run), id)
      this.event(id, type, detail)
      return run
    })
  }
  event(id: string, type: string, detail = ''): void {
    this.db.prepare('INSERT INTO events(run_id,at,type,detail) VALUES (?,?,?,?)').run(id, stamp(), type, detail)
  }
  events(id: string): Event[] {
    return this.db.prepare('SELECT id,at,type,detail FROM events WHERE run_id=? ORDER BY id DESC LIMIT 200').all(id) as unknown as Event[]
  }
  close(): void { this.db.close() }
}
