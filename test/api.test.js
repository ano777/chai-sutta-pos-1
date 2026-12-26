import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, scryptSync } from 'node:crypto'
import { strFromU8, unzipSync } from 'fflate'
import { getBilling } from '../server/billing.js'
import { openDb } from '../server/db.js'
import { hashPassword, totpCode, totpStep, verifyPassword } from '../server/security.js'
import { periodRange, salesStats, writeDueReports } from '../server/reports.js'
import { resetStock, writeSetting } from '../server/schedule.js'
import { at, base, client, db, dish, one, order, password, secret, staffClient } from '../test-support/server.js'

describe('cross-site requests', () => {
  test('changes need the custom header and a matching origin', async () => {
    const guest = await staffClient('counter1')
    assert.equal((await guest('/api/staff/orders', { ...order(one('Black Tea')), csrf: false })).status, 403)
    assert.equal((await guest('/api/staff/orders', { ...order(one('Black Tea')), headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await guest('/api/staff/orders', { ...order(one('Black Tea')), headers: { origin: base } })).status, 201)
  })
})

describe('staff', () => {
  test('staff routes need a login', async () => {
    const stranger = client()
    for (const path of ['/api/menu', '/api/config', '/api/staff/orders', '/api/staff/bills', '/api/staff/menu', '/api/staff/report', '/api/staff/events', '/api/staff/me']) {
      assert.equal((await stranger(path)).status, 401, path)
    }
    assert.equal((await stranger('/api/staff/dishes/1', { method: 'PATCH', body: { inStock: false } })).status, 401)
    const forged = await stranger('/api/staff/orders', { headers: { cookie: 'pos_staff=made-up' } })
    assert.equal(forged.status, 401)
  })

  test('logout ends the session', async () => {
    const boss = await staffClient('admin')
    assert.equal((await boss('/api/staff/me')).status, 200)
    assert.equal((await boss('/api/staff/logout', { method: 'POST' })).status, 204)
    assert.equal((await boss('/api/staff/me')).status, 401)
  })

  test('two-step login: needs a correct code, and a code works once', async () => {
    const login = code => client()('/api/staff/login', { method: 'POST', body: { username: 'secure', password, code } })
    assert.equal((await login()).status, 401)
    const good = totpCode(secret, totpStep())
    assert.equal((await login(good)).status, 200)
    assert.equal((await login(good)).status, 401)
  })

  test('repeated wrong passwords lock the login', async () => {
    const attacker = client()
    const attempt = pw => attacker('/api/staff/login', { method: 'POST', body: { username: 'target', password: pw } })
    for (let i = 0; i < 5; i++) assert.equal((await attempt('wrong-password')).status, 401)
    assert.equal((await attempt(password)).status, 429)
  })
})

describe('users', () => {
  const create = (who, body) => who('/api/staff/users', { method: 'POST', body })

  test('only the admin can see or change users', async () => {
    for (const name of ['counter1', 'cook']) {
      const who = await staffClient(name)
      assert.equal((await who('/api/staff/users')).status, 403, name)
      assert.equal((await create(who, { username: 'sneaky', password, role: 'staff' })).status, 403)
      assert.equal((await who('/api/staff/users/1', { method: 'DELETE' })).status, 403)
    }
    assert.equal((await client()('/api/staff/users')).status, 401)
  })

  test('the admin adds, resets and removes staff', async () => {
    const admin = await staffClient('admin')
    assert.equal((await create(admin, { username: 'newcook', password: 'short', role: 'kitchen' })).status, 400)
    assert.equal((await create(admin, { username: 'newboss', password, role: 'admin' })).status, 400)
    assert.equal((await create(admin, { username: 'newboss', password, role: 'manager' })).status, 400, 'there are no managers any more')
    const made = await create(admin, { username: 'newcook', password, role: 'kitchen' })
    assert.equal(made.status, 201, made.text)
    assert.equal((await create(admin, { username: 'NEWCOOK', password, role: 'kitchen' })).status, 409)

    const list = await admin('/api/staff/users')
    assert.ok(!list.text.includes('pass'), 'no password data is sent out')

    const cook = await staffClient('newcook')
    assert.equal((await admin(`/api/staff/users/${made.data.id}/password`, { method: 'POST', body: { password: 'another-long-one' } })).status, 204)
    assert.equal((await cook('/api/staff/me')).status, 401, 'a new password ends the old session')

    const again = client()
    assert.equal((await again('/api/staff/login', { method: 'POST', body: { username: 'newcook', password: 'another-long-one' } })).status, 200)
    assert.equal((await admin(`/api/staff/users/${made.data.id}`, { method: 'DELETE' })).status, 204)
    assert.equal((await again('/api/staff/me')).status, 401, 'removal ends the session')
  })

  test('an admin login cannot be removed from the screen', async () => {
    const admin = await staffClient('admin')
    const self = (await admin('/api/staff/users')).data.find(u => u.username === 'admin')
    assert.equal((await admin(`/api/staff/users/${self.id}`, { method: 'DELETE' })).status, 403)
  })
})

describe('passwords', () => {
  const login = (who, username, pw) => who('/api/staff/login', { method: 'POST', body: { username, password: pw } })
  const post = (who, path, body) => who(path, { method: 'POST', body })
  const stored = name => db.prepare('SELECT pass_hash FROM staff WHERE username = ?').get(name).pass_hash

  test('are stored as salted scrypt hashes, never as text', async () => {
    const [a, b] = [await hashPassword(password), await hashPassword(password)]
    assert.match(a, /^scrypt\$32768\$8\$3\$/)
    assert.notEqual(a, b, 'the same password hashes differently each time')
    assert.ok(!a.includes(password))
    assert.equal(await verifyPassword(password, a), true)
    assert.equal(await verifyPassword('wrong-password', a), false)
  })

  test('an older hash still works and is upgraded at login', async () => {
    const salt = randomBytes(16)
    const key = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
    db.prepare('INSERT INTO staff (username, pass_hash, role) VALUES (?, ?, ?)')
      .run('oldtimer', `${salt.toString('base64')}:${key.toString('base64')}`, 'kitchen')
    assert.equal((await login(client(), 'oldtimer', password)).status, 200)
    assert.match(stored('oldtimer'), /^scrypt\$32768\$8\$3\$/)
    assert.equal((await login(client(), 'oldtimer', password)).status, 200)
  })

  test('a temporary password must be changed before anything else', async () => {
    const admin = await staffClient('admin')
    assert.equal((await post(admin, '/api/staff/users', { username: 'temp-cook', password, role: 'kitchen' })).status, 201)
    const cook = client()
    assert.equal((await login(cook, 'temp-cook', password)).data.mustChange, true)
    assert.equal((await cook('/api/staff/orders')).status, 403)
    assert.equal((await post(cook, '/api/staff/password', { current: 'not-it-at-all', next: 'my-own-password' })).status, 400)
    assert.equal((await post(cook, '/api/staff/password', { current: password, next: 'short' })).status, 400)
    assert.equal((await post(cook, '/api/staff/password', { current: password, next: password })).status, 400)
    assert.equal((await post(cook, '/api/staff/password', { current: password, next: 'my-own-password' })).status, 204)
    assert.equal((await cook('/api/staff/orders')).status, 200)
  })

  test('changing a password logs out other devices', async () => {
    db.prepare('INSERT INTO staff (username, pass_hash, role) VALUES (?, ?, ?)').run('two-devices', await hashPassword(password), 'kitchen')
    const phone = await staffClient('two-devices')
    const tablet = await staffClient('two-devices')
    assert.equal((await post(phone, '/api/staff/password', { current: password, next: 'a-brand-new-one' })).status, 204)
    assert.equal((await phone('/api/staff/me')).status, 200)
    assert.equal((await tablet('/api/staff/me')).status, 401)
  })

  test('the admin recovers with a one-use code', async () => {
    db.prepare('INSERT INTO staff (username, pass_hash, role, totp_secret) VALUES (?, ?, ?, ?)').run('forgetful', await hashPassword(password), 'admin', null)
    const admin = await staffClient('forgetful')
    assert.equal((await post(admin, '/api/staff/recovery-codes', { current: 'wrong-one-here' })).status, 400)
    const made = await post(admin, '/api/staff/recovery-codes', { current: password })
    assert.equal(made.data.codes.length, 6)
    const code = made.data.codes[0]
    const saved = JSON.stringify(db.prepare('SELECT * FROM recovery_codes').all())
    assert.ok(!saved.includes(code) && !saved.includes(code.replaceAll('-', '')), 'codes are stored hashed')

    const recover = body => post(client(), '/api/staff/recover', { username: 'forgetful', password: 'recovered-password', ...body })
    assert.equal((await recover({ code: 'AAAA-BBBB-CCCC-DDDD' })).status, 401)
    assert.equal((await recover({ code, username: 'admin' })).status, 401, 'a code works only for its own account')
    assert.equal((await recover({ code: code.toLowerCase() })).status, 204)
    assert.equal((await admin('/api/staff/me')).status, 401, 'old sessions end')
    assert.equal((await recover({ code })).status, 401, 'a code cannot be used twice')
    assert.equal((await login(client(), 'forgetful', password)).status, 401)
    assert.equal((await login(client(), 'forgetful', 'recovered-password')).status, 200)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get().n, 5)
  })

  test('only the admin gets recovery codes, and guessing is locked out', async () => {
    const till = await staffClient('counter1')
    assert.equal((await post(till, '/api/staff/recovery-codes', { current: password })).status, 403)
    const guess = () => post(client(), '/api/staff/recover', { username: 'guessed', code: 'AAAA-BBBB-CCCC-DDDD', password: 'whatever-password' })
    for (let i = 0; i < 5; i++) assert.equal((await guess()).status, 401)
    assert.equal((await guess()).status, 429)
  })
})

const HOURS = { closed: false, open: '11:00', close: '22:30' }

describe('opening hours', () => {
  test('only the admin can change them, and bad times are refused', async () => {
    const admin = await staffClient('admin')
    const body = { hours: Array(7).fill(HOURS), stockReset: { enabled: true, time: '06:00' } }
    for (const name of ['counter1', 'cook']) {
      const who = await staffClient(name)
      assert.equal((await who('/api/staff/schedule')).status, 403, name)
      assert.equal((await who('/api/staff/schedule', { method: 'PUT', body })).status, 403, name)
    }
    assert.equal((await admin('/api/staff/schedule', { method: 'PUT', body: { ...body, hours: Array(7).fill({ ...HOURS, open: '25:00' }) } })).status, 400)
    assert.equal((await admin('/api/staff/schedule', { method: 'PUT', body })).status, 204)
    assert.deepEqual((await admin('/api/staff/schedule')).data, body)
  })
})

describe('morning stock reset', () => {
  test('runs once a day and leaves removed dishes alone', () => {
    const own = openDb(':memory:')
    const stock = () => own.prepare('SELECT in_stock FROM dishes WHERE id IN (1, 2) ORDER BY id').all().map(d => d.in_stock)
    const soldOut = () => own.exec('UPDATE dishes SET in_stock = 0 WHERE id IN (1, 2); UPDATE dishes SET removed = 1 WHERE id = 2')
    assert.equal(resetStock(own, at('2026-12-14T07:00:00')), 0) // first start changes nothing
    soldOut()
    assert.equal(resetStock(own, at('2026-12-14T23:00:00')), 0, 'already ran today')
    assert.equal(resetStock(own, at('2026-12-15T05:59:00')), 0, 'too early')
    assert.equal(resetStock(own, at('2026-12-15T06:00:00')), 1)
    assert.deepEqual(stock(), [1, 0])
    soldOut()
    assert.equal(resetStock(own, at('2026-12-15T09:00:00')), 0)
    writeSetting(own, 'schedule', { hours: Array(7).fill(HOURS), stockReset: { enabled: false, time: '06:00' } })
    assert.equal(resetStock(own, at('2026-12-16T09:00:00')), 0, 'switched off')
  })
})

describe('reports', () => {
  const sheets = buffer => Object.fromEntries(Object.entries(unzipSync(new Uint8Array(buffer))).map(([k, v]) => [k, strFromU8(v)]))

  test('week, two weeks and month cover the right days', () => {
    assert.deepEqual(periodRange('week', '2026-12-16'), ['2026-12-14', '2026-12-20'])
    assert.deepEqual(periodRange('2weeks', '2026-12-16'), ['2026-12-03', '2026-12-16'])
    assert.deepEqual(periodRange('month', '2027-02-10'), ['2027-02-01', '2027-02-28'])
    assert.throws(() => periodRange('month', '2027-13-01'))
  })

  test('a download is a real spreadsheet, for the admin only', async () => {
    const till = await staffClient('counter1')
    const { data } = await till('/api/staff/orders', order(one('Black Tea')))
    await till(`/api/staff/orders/${data.id}/enable`, { method: 'POST', body: { method: 'cash' } })
    const { day } = db.prepare('SELECT day FROM orders WHERE id = ?').get(data.id)
    const path = `/api/staff/reports/download?period=day&date=${day}`
    assert.equal((await client()(path)).status, 401)
    assert.equal((await (await staffClient('cook'))(path)).status, 403)
    const login = await fetch(base + '/api/staff/login', { method: 'POST', headers: { 'x-pos': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) })
    const res = await fetch(base + path, { headers: { cookie: login.headers.getSetCookie()[0].split(';')[0] } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-disposition'), new RegExp(`attachment; filename="report-day-${day}\\.xlsx"`))
    const files = sheets(await res.arrayBuffer())
    assert.match(files['xl/workbook.xml'], /Summary.*By day.*Dishes.*Orders/)
    assert.match(files['xl/worksheets/sheet3.xml'], /Black Tea/)
  })

  test('are saved by themselves after closing, and names cannot reach other files', async () => {
    const own = openDb(':memory:')
    const dir = mkdtempSync(join(tmpdir(), 'pos-auto-'))
    const add = own.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, paid_method, paid_at, paid_by, guest_hash, created_at, updated_at)
                             VALUES (?, ?, 1, 'collected', 5000, 0, 5000, 'cash', ?, 'x', 'g', ?, ?)`)
    const sunday = '2027-01-31' // also the last day of its month
    add.run('11111111-1111-1111-1111-111111111111', sunday, 1, at(sunday + 'T12:00:00'), 1)
    writeSetting(own, 'report_final', '2027-01-30')
    writeDueReports(own, dir, at(sunday + 'T22:45:00'))
    assert.deepEqual(readdirSync(dir), [], 'still within half an hour of closing')
    writeDueReports(own, dir, at(sunday + 'T23:00:00'))
    assert.deepEqual(readdirSync(dir).sort(), [
      'report-2weeks-2027-01-18_to_2027-01-31.xlsx',
      'report-day-2027-01-31.xlsx',
      'report-month-2027-01-01_to_2027-01-31.xlsx',
      'report-week-2027-01-25_to_2027-01-31.xlsx',
    ])
    rmSync(dir, { recursive: true, force: true })

    const boss = await staffClient('admin')
    assert.equal((await boss('/api/staff/reports/files')).status, 200)
    for (const name of ['..%2F..%2Fpackage.json', 'report-day-2027-01-31.xlsx', 'package.json']) {
      assert.equal((await boss(`/api/staff/reports/files/${name}`)).status, 404, name)
    }
  })
})

describe('sales figures', () => {
  test('cover the period and compare with the one before', () => {
    const own = openDb(':memory:')
    const add = own.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, paid_method, paid_at, paid_by, guest_hash, created_at, updated_at)
                             VALUES (?, ?, ?, ?, 0, 0, ?, 'upi', 1, 'x', 'g', ?, 1)`)
    // Monday 14 December 2026 and the two days after; the week before for comparison.
    add.run('a', '2026-12-14', 1, 'collected', 10000, at('2026-12-14T13:15:00'))
    add.run('b', '2026-12-16', 1, 'ready', 5000, at('2026-12-16T13:45:00'))
    add.run('c', '2026-12-16', 2, 'cancelled', 7000, at('2026-12-16T18:00:00'))
    add.run('d', '2026-12-07', 1, 'collected', 6000, at('2026-12-07T12:00:00'))
    add.run('e', '2026-12-12', 1, 'collected', 9000, at('2026-12-12T12:00:00'))
    const week = salesStats(own, 'week', '2026-12-16', at('2026-12-16T20:00:00'))
    assert.deepEqual([week.from, week.to, week.orders, week.totalPaise], ['2026-12-14', '2026-12-20', 2, 15000])
    assert.equal(week.days.length, 7)
    assert.deepEqual(week.hours, [{ hour: 13, orders: 2, totalPaise: 15000 }])
    assert.equal(week.refunds.totalPaise, 7000)
    // Three days in, so only Monday to Wednesday of last week are compared.
    assert.deepEqual([week.previous.from, week.previous.to, week.previous.totalPaise], ['2026-12-07', '2026-12-09', 6000])
    assert.equal(salesStats(own, 'month', '2026-12-16', at('2027-01-05T10:00:00')).totalPaise, 30000)
    assert.equal(salesStats(own, '2weeks', '2026-12-16').days.length, 14)
  })
})

describe('upgrading an older database', () => {
  const upgrade = (setup, check) => {
    const dir = mkdtempSync(join(tmpdir(), 'pos-'))
    const path = join(dir, 'old.db')
    const old = new DatabaseSync(path)
    old.exec(setup)
    old.close()
    openDb(path).close()
    const upgraded = openDb(path) // opened twice: the change must happen once and then stay put
    check(upgraded)
    upgraded.close()
    rmSync(dir, { recursive: true, force: true })
  }
  const staffTable = (roles, extra = '') => `CREATE TABLE staff (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN (${roles})), totp_secret TEXT, totp_last_step INTEGER NOT NULL DEFAULT 0${extra});`

  test('owner becomes admin, cashier becomes staff, kitchen stays, managers are removed', () => {
    upgrade(`${staffTable("'owner','manager','cashier','kitchen'", ', must_change INTEGER NOT NULL DEFAULT 0')}
      INSERT INTO staff (username, pass_hash, role, totp_secret, must_change) VALUES
        ('top', 'a:b', 'owner', 'SECRET', 0), ('mid', 'x:y', 'manager', NULL, 0), ('till', 'x:y', 'cashier', NULL, 0), ('cook', 'x:y', 'kitchen', NULL, 1);
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
      INSERT INTO sessions VALUES ('s', 2, 9999999999999);
      CREATE TABLE recovery_codes (code_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE);
      INSERT INTO recovery_codes VALUES ('keep', 1);`, db => {
      assert.deepEqual(db.prepare('SELECT username, role, must_change AS m FROM staff ORDER BY id').all().map(s => `${s.username}:${s.role}:${s.m}`),
        ['top:admin:0', 'till:staff:0', 'cook:kitchen:1'])
      assert.deepEqual({ ...db.prepare("SELECT pass_hash AS p, totp_secret AS t FROM staff WHERE username = 'top'").get() }, { p: 'a:b', t: 'SECRET' })
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get().n, 1)
      assert.deepEqual(db.prepare("SELECT detail FROM audit WHERE action = 'staff.remove'").all().map(a => JSON.parse(a.detail).username), ['mid'])
      assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
      assert.throws(() => db.exec("INSERT INTO staff (username, pass_hash, role) VALUES ('x', 'x', 'manager')"))
    })
  })

  test('the first databases, without later columns, are upgraded too', () => {
    upgrade(`${staffTable("'manager','kitchen'")} INSERT INTO staff (username, pass_hash, role) VALUES ('cook', 'x:y', 'kitchen');`, db => {
      assert.equal(db.prepare('SELECT must_change FROM staff').get().must_change, 0)
    })
  })

  test('the old brand name in saved billing settings is replaced, a name the shop chose is not', () => {
    for (const [before, after] of [['Chai Sutta Chronicles', '99 Xpress'], ['99 express', '99 Xpress'], ['My Shop', 'My Shop']]) {
      upgrade(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO settings VALUES ('billing', '${JSON.stringify({ taxPercent: 12, business: { name: before, phone: '1' } })}');`, db => {
        assert.deepEqual(getBilling(db).business.name, after)
        assert.deepEqual([getBilling(db).taxPercent, getBilling(db).business.phone], [12, '1'])
      })
    }
  })
})
