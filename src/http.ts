import { dashboard } from './delivery-cli.ts'
import { pause,read } from './journal.ts'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactName, readArtifact } from './guardian.ts'
import { knownSnapshot, snapshotDiff } from './workspace.ts'
import { idPattern, parseAction, useAction } from './service.ts'
import { publicError, redact } from './safety.ts'
import type { Runner } from './runner.ts'
import type { Store } from './storage.ts'

const limit = 24 * 1024
const web = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../dist/web' : '../web', import.meta.url))
const types: Record<string, string> = {
  txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', json: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', webm: 'video/webm', mp4: 'video/mp4',
}
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
}
const data = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } })
const file = (buffer: Buffer, ext: string, extra: Record<string, string> = {}) =>
  new Response(new Uint8Array(buffer), { headers: { ...headers, 'Content-Type': types[ext] ?? 'application/octet-stream', ...extra } })

export function handler(store: Store, runner: Runner, origin: string, instance: string, shutdown: () => void = () => {}) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.origin !== origin || request.headers.get('sec-fetch-site') === 'cross-site') return data({ error: 'Доступ разрешён только с loopback-адреса доски' }, 403)
    if (request.method === 'POST' && (
      request.headers.get('x-autopilot') !== 'local' ||
      request.headers.get('origin') && request.headers.get('origin') !== origin ||
      !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')
    )) return data({ error: 'Запрос не принадлежит локальной доске' }, 403)
    if (request.method !== 'POST' && request.method !== 'GET') return data({ error: 'Метод недоступен' }, 405)
    try {
      if (request.method === 'GET') {
        if(url.pathname==='/api/delivery')return data(dashboard(store))
        if (url.pathname === '/api/health') return data({ instance })
        if (url.pathname === '/api/runs') return data({ runs: store.list() })
        if (url.pathname === '/') {
          if (!existsSync(join(web, 'index.html'))) return data({ error: 'Соберите доску: npm run build' }, 503)
          return file(readFileSync(join(web, 'index.html')), 'html')
        }
        const asset = /^\/assets\/([\w.-]+\.(js|css))$/.exec(url.pathname)
        if (asset && existsSync(join(web, 'assets', asset[1]))) return file(readFileSync(join(web, 'assets', asset[1])), asset[2])
      }
      if(request.method==='POST'&&url.pathname==='/api/delivery'){
        const {repo,issue,paused}=await request.json()
        if(typeof repo!=='string'||!Number.isSafeInteger(issue)||issue<0||typeof paused!=='boolean'||!read(store,repo))throw Error('Invalid control')
        pause(store,repo,issue,paused)
        return data({ok:true})
      }
      if (request.method === 'POST' && url.pathname === '/api/stop') {
        setImmediate(shutdown)
        return data({ ok: true })
      }
      const route = /^\/api\/runs\/([a-f0-9-]{36})(?:\/(diff|actions|artifacts)(?:\/([a-zA-Z0-9-]+)\/([^/]+))?)?$/.exec(url.pathname)
      if (!route || !idPattern.test(route[1])) return data({ error: 'Маршрут не найден' }, 404)
      const [, id, resource, attempt, filename] = route
      const run = store.get(id)
      if (request.method === 'GET' && !resource) return data({ run, events: store.events(id), active: runner.active(id) })
      if (request.method === 'GET' && resource === 'diff' && !attempt) {
        const tree = url.searchParams.get('tree') ?? run.finalTree ?? run.workspaceTree
        if (!tree) return data({ diff: '' })
        if (!knownSnapshot(run, tree)) return data({ error: 'Снимок не найден' }, 404)
        return data({ diff: redact(snapshotDiff(run, tree)).slice(0, 600_000) })
      }
      if (request.method === 'GET' && resource === 'artifacts' && attempt && filename) {
        const name = decodeURIComponent(filename)
        if (!artifactName.test(name)) return data({ error: 'Артефакт не найден' }, 404)
        const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
        const bytes = readArtifact(run, attempt, name)
        return file(bytes, ext, { 'Content-Disposition': (types[ext] ? 'inline' : 'attachment') + `; filename="${name}"` })
      }
      if (request.method === 'POST' && resource === 'actions' && !attempt) {
        const raw = await request.text()
        if (Buffer.byteLength(raw) > limit) return data({ error: 'Запрос слишком длинный' }, 413)
        return data({ run: useAction(store, runner, id, parseAction(JSON.parse(raw))) })
      }
      return data({ error: 'Маршрут не найден' }, 404)
    } catch (error) {
      const message = publicError(error)
      return data({ error: message }, /не найден/i.test(message) ? 404 : 400)
    }
  }
}
export function createHttp(store: Store, runner: Runner, port: number, instance: string, shutdown: () => void) {
  const origin = `http://127.0.0.1:${port}`
  const handle = handler(store, runner, origin, instance, shutdown)
  return createServer(async (req, res) => {
    if (req.headers.host !== `127.0.0.1:${port}` || !req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(403, headers).end()
      return
    }
    try {
      const body: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > limit) { res.writeHead(413, headers).end(); return }
        body.push(chunk)
      }
      const request = new Request(origin + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v ?? ''])),
        body: req.method === 'POST' ? Buffer.concat(body).toString('utf8') : undefined,
      })
      const response = await handle(request)
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch { if (!res.headersSent) res.writeHead(400, headers); res.end() }
  })
}
