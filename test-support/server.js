// A server with an empty database and one login per role, for each test file that imports this.
import { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../server/app.js'
import { loadConfig } from '../server/config.js'
import { openDb } from '../server/db.js'
import { hashPassword, newTotpSecret } from '../server/security.js'

export const password = 'correct-horse-battery'
export let db, base, secret, reportsDir
let server, close

export const at = text => Date.parse(text + '+05:30')

/** A tiny browser: keeps its own cookies. */
export function client() {
  const jar = new Map()
  return async function call(path, { method = 'GET', body, headers = {}, csrf = true } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(csrf && method !== 'GET' ? { 'x-pos': '1' } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...headers,
      },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    })
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=')
      jar.set(name, value)
    }
    if (res.headers.get('content-type')?.includes('spreadsheetml')) {
      return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) }
    }
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { /* empty or not JSON */ }
    return { status: res.status, data, headers: res.headers, text }
  }
}

export async function staffClient(username, extra = {}) {
  const call = client()
  const res = await call('/api/staff/login', { method: 'POST', body: { username, password, ...extra } })
  assert.equal(res.status, 200, res.text)
  return call
}

export const dish = name => db.prepare('SELECT * FROM dishes WHERE name = ?').get(name)
export const order = (items, extra = {}) => ({ method: 'POST', body: { items, ...extra } })
export const one = name => [{ dishId: dish(name).id, qty: 1 }]

before(async () => {
  db = openDb(':memory:')
  const config = loadConfig({})
  config.limits.loginsPer15Min = 1000
  config.reportsDir = mkdtempSync(join(tmpdir(), 'pos-reports-'))
  reportsDir = config.reportsDir
  const made = createApp({ db, config })
  close = made.close
  server = made.app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  secret = newTotpSecret()
  const hash = await hashPassword(password)
  const add = db.prepare('INSERT INTO staff (username, pass_hash, role, totp_secret) VALUES (?, ?, ?, ?)')
  add.run('admin', hash, 'admin', null)
  add.run('counter1', hash, 'staff', null)
  add.run('cook', hash, 'kitchen', null)
  add.run('secure', hash, 'staff', secret)
  add.run('target', hash, 'staff', null)
})

after(() => {
  rmSync(reportsDir, { recursive: true, force: true })
  close()
  server.closeAllConnections()
  server.close()
})
