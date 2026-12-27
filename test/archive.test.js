import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { client, db, one, order, password, reportsDir, staffClient } from '../test-support/server.js'
import { openDb } from '../server/db.js'
import { expireStale, today } from '../server/orders.js'
import { buildReport, salesStats } from '../server/reports.js'
import { changeTestData, previewTestData } from '../server/testData.js'
import { soldByDish } from '../server/trending.js'

const url = '/api/staff/test-data'
const reset = url + '?action=reset'
const restore = url + '?action=restore'
const post = body => ({ method: 'POST', body: { current: password, ...body } })
const confirm = (preview, ids) => post(ids
  ? { action: 'reset', confirmation: 'RESET', revision: preview.revision, ids }
  : { action: 'restore', confirmation: 'RESTORE', revision: preview.revision })

test('only admins can review or change test data', async () => {
  for (const [call, status] of [[client(), 401], [await staffClient('counter1'), 403], [await staffClient('cook'), 403]]) {
    for (const action of ['reset', 'restore']) {
      assert.equal((await call(url + '?action=' + action)).status, status)
      assert.equal((await call(url, post({ action, confirmation: action.toUpperCase() }))).status, status)
    }
  }
  const admin = await staffClient('admin')
  assert.equal((await admin(url, { ...post({ action: 'reset' }), csrf: false })).status, 403)
  assert.deepEqual((await admin(reset)).data.orders, [])
  assert.equal((await admin(restore)).status, 409)
})

test('confirmed reset archives only reviewed test tickets, then restores without losing new sales', async () => {
  const admin = await staffClient('admin')
  const till = await staffClient('counter1')
  const orders = '/api/staff/orders'
  const add = async name => (await till(orders, order(one(name)))).data.id
  const pay = async id => assert.equal((await till(orders + '/' + id + '/enable', post({ method: 'cash' }))).status, 204)
  const first = await add('Milk Tea')
  const real = await add('Black Tea')
  const unpaid = await add('Milk Tea')
  const stale = (await admin(reset)).data
  await pay(first)
  await pay(real)
  assert.equal((await admin(url, confirm(stale, [first]))).status, 409, 'payment since preview')
  const preview = (await admin(reset)).data
  const request = confirm(preview, [first, unpaid])
  const { day, totalPaise } = preview.orders.find(o => o.id === real)
  const stats = async () => (await admin('/api/staff/stats?period=day&date=' + day)).data
  const bill = orders + '/' + first + '/bill'
  const receipt = (await till(bill)).data
  const billing = (await admin('/api/staff/billing')).data
  const file = 'report-day-' + day + '.xlsx'
  writeFileSync(join(reportsDir, file), buildReport(db, day, day))
  const saved = '/api/staff/reports/files/' + file
  const sheet = async path => strFromU8(unzipSync((await admin(path)).bytes)['xl/worksheets/sheet4.xml'])
  assert.match(await sheet(saved), /Milk Tea/)

  for (const overrides of [{ current: 'wrong' }, { confirmation: '' }, { ids: [] }, { ids: [first, first] }, { ids: [first, 'unknown'] }]) {
    assert.equal((await admin(url, post({ ...request.body, ...overrides }))).status, 400)
  }
  assert.equal((await stats()).orders, 2)
  assert.equal((await admin(url, request)).data.count, 2)
  assert.equal((await admin(url, request)).status, 409)
  assert.equal((await stats()).canRestore, true)
  assert.deepEqual((await till(orders)).data.map(o => o.id), [real])
  assert.deepEqual((await till('/api/staff/bills?day=' + day)).data.bills.map(b => b.id), [real])
  for (const path of [bill, orders + '/' + first + '/kot']) {
    assert.equal((await till(path)).status, 404)
    assert.equal((await till(path + '/printed', post({}))).status, 404)
  }
  assert.equal((await till(orders + '/' + unpaid + '/enable', post({ method: 'cash' }))).status, 404)
  assert.equal(expireStale(db, { expiryMinutes: 15 }, Date.now() + 3600000), 0)
  for (const period of ['day', 'week', '2weeks', 'month']) {
    const report = salesStats(db, period, day)
    assert.deepEqual([report.orders, report.totalPaise], [1, totalPaise])
    assert.deepEqual(report.dishes.map(d => d.name), ['Black Tea'])
  }
  for (const path of [saved, '/api/staff/reports/download?period=day&date=' + day]) {
    const xml = await sheet(path)
    assert.doesNotMatch(xml, /Milk Tea/)
    assert.match(xml, /Black Tea/)
  }
  assert.equal(soldByDish(db).has(one('Milk Tea')[0].dishId), false)
  assert.deepEqual((await admin('/api/staff/billing')).data, billing)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bills').get().n, 2)
  const undo = confirm((await admin(restore)).data)
  const fresh = await add('Black Tea')
  await pay(fresh)
  assert.equal((await till(orders + '/' + fresh + '/bill')).data.bill.token, 4)
  assert.equal((await till(orders + '/' + fresh + '/kot')).data.kot.number, 3)
  assert.equal((await admin(url, post({ ...undo.body, confirmation: 'RESET' }))).status, 400)
  assert.equal((await admin(url, undo)).data.count, 2)
  assert.equal((await stats()).canRestore, false)
  assert.equal((await admin('/api/staff/report')).data.totals.orders, 3)
  assert.deepEqual((await till(bill)).data, receipt)
  assert.match(await sheet(saved), /Milk Tea/)
  assert.deepEqual(db.prepare("SELECT action FROM audit WHERE who = 'admin' AND action LIKE 'test.%' ORDER BY id")
    .all().map(row => row.action), ['test.reset', 'test.restore'])
})

test('one page at a time, zero sales after the last reset, restore newest first', () => {
  const own = openDb(':memory:')
  const staff = { username: 'admin' }
  const add = own.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise,
                          paid_method, paid_at, guest_hash, created_at, updated_at)
                          VALUES (?, ?, ?, 'collected', 5000, 0, 5000, 'upi', 1, '', 1, 1)`)
  const day = today()
  for (let i = 1; i <= 101; i++) add.run(String(i), day, i)
  const page = previewTestData(own, 'reset')
  assert.equal(page.more, true)
  assert.deepEqual(previewTestData(own, 'reset', 1).orders.map(o => o.id), ['101'])
  const apply = req => changeTestData(own, staff, req.body)
  apply(confirm(page, page.orders.map(o => o.id)))
  apply(confirm(previewTestData(own, 'reset'), ['101']))
  const stats = salesStats(own, 'week', day)
  assert.deepEqual([stats.orders, stats.totalPaise, stats.dishes, stats.hours], [0, 0, [], []])
  assert.equal(apply(confirm(previewTestData(own, 'restore'))).count, 1)
  assert.equal(apply(confirm(previewTestData(own, 'restore'))).count, 100)
  assert.throws(() => apply(confirm(page, ['1'])), /Orders changed/)
  own.close()
})
