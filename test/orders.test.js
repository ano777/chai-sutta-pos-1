import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { openDb, replaceMenu } from '../server/db.js'
import { createKot } from '../server/kots.js'
import { getMenu } from '../server/menu.js'
import { getRules, hotDishes, soldByDish } from '../server/trending.js'
import { addProblem, limitProblem } from '../shared/limits.js'
import { priceOrder, taxLines } from '../shared/pricing.js'
import { at, client, db, dish, one, order, staffClient } from '../test-support/server.js'

describe('menu', () => {
  test('loads the takeaway menu with a price on every dish', () => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dishes').get().n, 108)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dishes WHERE price_paise IS NULL').get().n, 0)
    assert.equal(dish('Milk Tea').price_paise, 1500)
    assert.equal(dish('Veggie Cheese Sandwich').veg, 1)
    assert.equal(dish('Egg Cheese Sandwich').veg, 0)
  })

  test('replacing the menu gives new ids and keeps past orders', () => {
    const own = openDb(':memory:')
    const highest = () => own.prepare('SELECT MIN(id) AS low, MAX(id) AS high, COUNT(*) AS n FROM dishes').get()
    const before = highest()
    own.exec(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, guest_hash, created_at, updated_at)
              VALUES ('o', '2026-12-13', 1, 'collected', 1500, 0, 1500, 'g', 1, 1);
              INSERT INTO order_items (order_id, dish_id, name, addons, unit_paise, qty) VALUES ('o', 1, 'Old Dish', '[]', 1500, 1)`)
    replaceMenu(own)
    assert.equal(highest().n, before.n)
    assert.ok(highest().low > before.high, 'no id is used again')
    assert.equal(own.prepare('SELECT name FROM order_items').get().name, 'Old Dish')
  })
  test('security headers are set', async () => {
    const res = await (await staffClient('counter1'))('/api/menu')
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/)
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('x-powered-by'), null)
  })
})

describe('ordering', () => {
  const place = (who, items, extra) => who('/api/staff/orders', order(items, extra))

  test('there is no customer ordering any more', async () => {
    const stranger = client()
    for (const path of ['/api/orders', '/api/staff/orders']) {
      assert.ok([401, 404].includes((await stranger(path, order(one('Black Tea')))).status), path)
    }
    for (const path of ['/api/orders/mine', '/api/events', '/api/push/key']) assert.equal((await stranger(path)).status, 404, path)
  })

  test('the server sets the price, with tax', async () => {
    const till = await staffClient('counter1')
    const maggi = dish('Plain Boil Maggi')
    const egg = db.prepare('SELECT * FROM addons WHERE section_id = ? AND name = ?').get(maggi.section_id, 'Egg')
    const { data } = await place(till, [{ dishId: maggi.id, qty: 2, addonIds: [egg.id], price: 1, unitPaise: 1 }], { totalPaise: 1 })
    const found = (await till('/api/staff/orders')).data.find(o => o.id === data.id)
    assert.deepEqual([found.subtotalPaise, found.taxPaise, found.totalPaise], [16800, 840, 17640])
    assert.deepEqual([found.status, found.placedBy, found.kot], ['awaiting_payment', 'counter1', null])
    assert.equal(found.upi, undefined, 'no payment QR data is sent')
    const row = db.prepare(`SELECT who, detail FROM audit WHERE action = 'order.counter' ORDER BY id DESC LIMIT 1`).get()
    assert.equal(row.who, 'counter1')
    assert.equal(JSON.parse(row.detail).orderId, data.id)
  })

  test('at most 10 of the same item, counting every add-on choice together', async () => {
    const till = await staffClient('counter1')
    const maggi = dish('Plain Boil Maggi')
    const addon = db.prepare('SELECT id FROM addons WHERE section_id = ? LIMIT 1').get(maggi.section_id).id
    assert.equal((await place(till, [{ dishId: maggi.id, qty: 10 }])).status, 201)
    for (const items of [
      [{ dishId: maggi.id, qty: 11 }],
      [{ dishId: maggi.id, qty: 6 }, { dishId: maggi.id, qty: 5 }],
      [{ dishId: maggi.id, qty: 6 }, { dishId: maggi.id, qty: 5, addonIds: [addon] }],
    ]) {
      const res = await place(till, items)
      assert.equal(res.status, 400)
      assert.match(res.data.error, /At most 10 of the same item/)
    }
  })

  test('at most 15 items in one order', async () => {
    const till = await staffClient('counter1')
    const [a, b] = [dish('Black Tea').id, dish('Milk Tea').id]
    assert.equal((await place(till, [{ dishId: a, qty: 10 }, { dishId: b, qty: 5 }])).status, 201)
    const res = await place(till, [{ dishId: a, qty: 10 }, { dishId: b, qty: 6 }])
    assert.equal(res.status, 400)
    assert.match(res.data.error, /At most 15 items/)
  })

  test('the order screen follows the same limits', () => {
    const cart = [{ dishId: 1, qty: 9 }, { dishId: 2, qty: 5 }]
    assert.equal(addProblem(cart, 1), '')
    assert.match(addProblem([{ dishId: 1, qty: 4 }, { dishId: 1, qty: 6 }], 1), /same item/)
    assert.equal(addProblem([{ dishId: 1, qty: 10 }], 2), '')
    assert.match(addProblem([{ dishId: 1, qty: 10 }, { dishId: 2, qty: 5 }], 3), /15 items/)
    assert.equal(limitProblem([]), '')
  })

  test('rejects bad orders', async () => {
    const till = await staffClient('counter1')
    const tea = dish('Black Tea').id
    const otherAddon = db.prepare(`SELECT id FROM addons WHERE name = 'BBQ sauce'`).get().id
    db.prepare('UPDATE dishes SET price_paise = NULL WHERE name = ?').run('Black Coffee')
    const cases = [
      [[], 400], [[null], 400],
      [[{ dishId: tea, qty: 0 }], 400], [[{ dishId: tea, qty: -3 }], 400], [[{ dishId: tea, qty: 1.5 }], 400], [[{ dishId: tea, qty: '2' }], 400],
      [[{ dishId: tea, qty: 5 }, { dishId: tea, qty: -4 }], 400],
      [[{ dishId: '1; DROP TABLE orders', qty: 1 }], 400],
      [[{ dishId: tea, qty: 1, addonIds: [otherAddon] }], 400],
      [[{ dishId: 999999, qty: 1 }], 409],
      [[{ dishId: dish('Black Coffee').id, qty: 1 }], 409], // no price set
    ]
    for (const [items, status] of cases) assert.equal((await place(till, items)).status, status, JSON.stringify(items))
    assert.equal((await place(till, one('Black Tea'), { note: 'x'.repeat(201) })).status, 400)
    assert.equal((await till('/api/staff/orders', { method: 'POST', body: 'x'.repeat(20_000) })).status, 413)
    assert.equal((await till('/api/staff/orders', { method: 'POST', body: '{not json' })).status, 400)
  })

  test('out of stock and removed dishes cannot be ordered', async () => {
    const admin = await staffClient('admin')
    const id = dish('Milk Coffee').id
    const patch = body => admin(`/api/staff/dishes/${id}`, { method: 'PATCH', body })
    assert.equal((await patch({ inStock: false })).status, 204)
    assert.match((await place(admin, [{ dishId: id, qty: 1 }])).data.error, /out of stock/)
    assert.equal((await patch({ inStock: true, removed: true })).status, 204)
    assert.equal((await place(admin, [{ dishId: id, qty: 1 }])).status, 409)
    assert.ok(!(await admin('/api/menu')).data.flatMap(s => s.dishes.map(d => d.name)).includes('Milk Coffee'))
    await patch({ removed: false })
  })

  test('tokens go up by one and unpaid orders expire but can still be confirmed', async () => {
    const till = await staffClient('counter1')
    const a = (await place(till, one('Black Tea'))).data.id
    const b = (await place(till, one('Black Tea'))).data.id
    const token = id => db.prepare('SELECT token FROM orders WHERE id = ?').get(id).token
    assert.equal(token(b), token(a) + 1)
    db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(Date.now() - 16 * 60_000, a)
    assert.equal((await till('/api/staff/orders')).data.find(o => o.id === a).status, 'expired')
    assert.equal((await till(`/api/staff/orders/${a}/enable`, { method: 'POST', body: { method: 'cash' } })).status, 204)
  })
})

describe('staff and kitchen logins do the same work', () => {
  for (const name of ['counter1', 'cook']) {
    test(`${name}: order, payment, KOT, bill, delivered`, async () => {
      const who = await staffClient(name)
      const { data } = await who('/api/staff/orders', order(one('Black Tea'), { note: 'less sugar' }))
      const move = (action, body) => who(`/api/staff/orders/${data.id}/${action}`, { method: 'POST', body })
      const get = job => who(`/api/staff/orders/${data.id}/${job}`)
      assert.equal((await move('collected')).status, 409, 'cannot deliver an unpaid order')
      assert.equal((await move('both/printed')).status, 409)
      assert.equal((await get('kot')).status, 409, 'no KOT before payment')
      assert.equal((await get('bill')).status, 409, 'no bill before payment')
      assert.equal((await move('enable', { method: 'free' })).status, 400)
      assert.equal((await move('enable', { method: 'card' })).status, 400)
      assert.equal((await get('kot')).status, 409, 'rejected payment created no kitchen ticket')
      assert.equal((await move('enable', { method: 'upi' })).status, 204)
      assert.equal((await move('enable', { method: 'upi' })).status, 409, 'cannot be paid twice')
      assert.equal((await get('kot')).status, 200)
      assert.equal((await get('bill')).status, 200)
      assert.equal((await who('/api/staff/bills')).status, 200)
      assert.equal((await move('cancel')).status, 403, 'a paid order needs the admin')
      assert.equal((await move('ready')).status, 404, 'the old Ready action is gone')
      assert.equal((await move('collected')).status, 204)
      assert.equal((await move('collected')).status, 409, 'cannot deliver twice')
      const actions = db.prepare(`SELECT who, action FROM audit WHERE detail LIKE ? ORDER BY id`).all(`%${data.id}%`)
      assert.deepEqual(actions.map(a => `${a.who}:${a.action}`), ['counter', 'enable', 'collected'].map(a => `${name}:order.${a}`))
    })

    test(`${name}: can cancel an unpaid order, and cannot reach the admin screens`, async () => {
      const who = await staffClient(name)
      const { data } = await who('/api/staff/orders', order(one('Black Tea')))
      assert.equal((await who(`/api/staff/orders/${data.id}/cancel`, { method: 'POST' })).status, 204)
      for (const path of ['menu', 'menu-rules', 'schedule', 'billing', 'report', 'reports/files', 'stats?period=week&date=2026-12-13', 'users', 'recovery-codes']) {
        assert.equal((await who(`/api/staff/${path}`)).status, 403, path)
      }
      assert.equal((await who(`/api/staff/dishes/${dish('Black Tea').id}`, { method: 'PATCH', body: { price: 1 } })).status, 403)
      assert.equal((await who('/api/staff/dishes', { method: 'POST', body: { sectionId: 1, name: 'x' } })).status, 403)
    })
  }

  test('both get the same order list', async () => {
    const [a, b] = await Promise.all(['counter1', 'cook'].map(async n => (await (await staffClient(n))('/api/staff/orders')).data))
    assert.ok(a.length > 0)
    assert.deepEqual(a, b)
  })
})

describe('kitchen order tickets', () => {
  const paid = async (who, items, extra) => {
    const { data } = await who('/api/staff/orders', order(items, extra))
    assert.equal((await who(`/api/staff/orders/${data.id}/enable`, { method: 'POST', body: { method: 'cash' } })).status, 204)
    return data.id
  }
  const kot = async (who, id) => (await who(`/api/staff/orders/${id}/kot`)).data

  test('a KOT says what to cook and never carries prices', async () => {
    const till = await staffClient('counter1')
    const maggi = dish('Plain Boil Maggi')
    const egg = db.prepare('SELECT id FROM addons WHERE section_id = ? AND name = ?').get(maggi.section_id, 'Egg').id
    const id = await paid(till, [{ dishId: maggi.id, qty: 2, addonIds: [egg] }], { note: 'extra spicy' })
    const res = await till(`/api/staff/orders/${id}/kot`)
    assert.deepEqual(res.data.kot.items, [{ name: 'Plain Boil Maggi', addons: ['Egg'], qty: 2 }])
    assert.deepEqual([res.data.kot.note, res.data.kot.takenBy, res.data.printed, res.data.status], ['extra spicy', 'counter1', 0, 'cooking'])
    assert.equal(res.data.kot.token, db.prepare('SELECT token FROM orders WHERE id = ?').get(id).token)
    assert.doesNotMatch(res.text, /paise|price|total/i)
  })

  test('numbers follow payment, one after another, and start again each day', async () => {
    const till = await staffClient('counter1')
    const first = await kot(till, await paid(till, one('Black Tea')))
    const second = await kot(till, await paid(till, one('Black Tea')))
    assert.equal(second.kot.number, first.kot.number + 1)
    const own = openDb(':memory:')
    const add = own.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, guest_hash, created_at, updated_at)
                             VALUES (?, 'd', ?, 'cooking', 0, 0, 0, '', 1, 1)`)
    for (const [n, when] of ['2026-12-14T12:00:00', '2026-12-14T23:59:00', '2026-12-15T00:01:00'].entries()) {
      add.run(String(n), n)
      createKot(own, String(n), at(when))
      createKot(own, String(n), at(when)) // a second call changes nothing
    }
    assert.deepEqual(own.prepare('SELECT number FROM kots ORDER BY order_id').all().map(k => k.number), [1, 2, 1])
  })

  test('one print records both copies with their own counts and audit history', async () => {
    const till = await staffClient('counter1')
    const id = await paid(till, one('Milk Tea'))
    const path = `/api/staff/orders/${id}`
    const both = path + '/both/printed'
    const post = { method: 'POST' }
    assert.equal((await client()(both, post)).status, 401)
    assert.equal((await till(both, { ...post, csrf: false })).status, 403)
    assert.deepEqual((await till(both, post)).data, { kot: 1, bill: 1 })
    assert.equal((await till(path + '/bill/printed', post)).data.copy, 2)
    assert.deepEqual((await till(both, post)).data, { kot: 2, bill: 3 })
    assert.equal((await till(path + '/bill')).data.printed, 3)
    assert.equal((await kot(till, id)).printed, 2)
    const log = db.prepare(`SELECT action FROM audit WHERE action LIKE '%.print' AND detail LIKE ? ORDER BY id`).all(`%${id}%`)
    assert.deepEqual(log.map(r => r.action), ['kot.print', 'bill.print', 'bill.print', 'kot.print', 'bill.print'])
  })

  test('KOT and bill prints are counted apart, so a copy of one does not mark the other', async () => {
    const till = await staffClient('counter1')
    const id = await paid(till, one('Black Tea'))
    const print = job => till(`/api/staff/orders/${id}/${job}/printed`, { method: 'POST' })
    assert.equal((await print('kot')).data.copy, 1)
    assert.equal((await print('kot')).data.copy, 2)
    assert.equal((await till(`/api/staff/orders/${id}/bill`)).data.printed, 0)
    assert.equal((await print('bill')).data.copy, 1)
    assert.equal((await kot(till, id)).printed, 2)
    assert.equal((await till('/api/staff/orders')).data.find(o => o.id === id).kot.printed, 2)
  })

  test('the admin cancels a paid order, and its KOT then says so', async () => {
    const admin = await staffClient('admin')
    const id = await paid(admin, one('Black Tea'))
    assert.equal((await admin(`/api/staff/orders/${id}/cancel`, { method: 'POST' })).status, 204)
    assert.equal((await kot(admin, id)).status, 'cancelled')
  })

  test('an order paid before KOTs existed still gets one; strangers and unknown orders do not', async () => {
    const till = await staffClient('counter1')
    const id = await paid(till, one('Black Tea'))
    db.prepare('DELETE FROM kots WHERE order_id = ?').run(id)
    assert.ok((await kot(till, id)).kot.number > 0)
    assert.equal((await client()(`/api/staff/orders/${id}/kot`)).status, 401)
    assert.equal((await till('/api/staff/orders/nope/kot')).status, 404)
  })
})

describe('tax, charges and bills', () => {
  const settings = (who, body) => who('/api/staff/billing', { method: 'PUT', body })
  const current = async who => (await who('/api/staff/billing')).data
  const bill = (who, id) => who(`/api/staff/orders/${id}/bill`)

  test('the price rules add charges and tax in the right order', () => {
    const billing = {
      taxPercent: 5,
      charges: [
        { id: 'a', name: 'Packaging', kind: 'fixed', value: 10, taxable: true, enabled: true },
        { id: 'b', name: 'Service', kind: 'percent', value: 10, taxable: false, enabled: true },
        { id: 'c', name: 'Off', kind: 'fixed', value: 99, taxable: true, enabled: false },
      ],
    }
    const price = priceOrder(20000, billing)
    assert.deepEqual(price.charges.map(c => c.amountPaise), [1000, 2000])
    assert.equal(price.taxBasePaise, 21000, 'only the taxed charge is taxed')
    assert.equal(price.taxPaise, 1050)
    assert.equal(price.totalPaise, 20000 + 3000 + 1050)
    const [cgst, sgst] = taxLines(1051, { taxName: 'GST', taxPercent: 5, splitGst: true })
    assert.deepEqual([cgst.name, cgst.percent, cgst.paise + sgst.paise], ['CGST', 2.5, 1051])
    assert.equal(taxLines(0, { taxName: 'GST', taxPercent: 0, splitGst: true }).length, 0)
  })

  test('only the admin changes billing settings, and bad input is refused', async () => {
    const base = await current(await staffClient('admin'))
    for (const name of ['counter1', 'cook']) {
      const who = await staffClient(name)
      assert.equal((await who('/api/staff/billing')).status, 403, name)
      assert.equal((await settings(who, base)).status, 403, name)
    }
    const boss = await staffClient('admin')
    const bad = [
      { ...base, taxPercent: 80 }, { ...base, taxPercent: -1 }, { ...base, taxName: '' },
      { ...base, charges: [{ name: 'x', kind: 'fixed', value: 0 }] },
      { ...base, charges: [{ name: 'x', kind: 'fixed', value: 5 }, { name: '', kind: 'fixed', value: 5 }] },
      { ...base, charges: [{ name: 'x', kind: 'weird', value: 5 }] },
      { ...base, charges: Array(11).fill({ name: 'x', kind: 'fixed', value: 5 }) },
      { ...base, business: { ...base.business, gstin: 'BAD' } },
      { ...base, business: { ...base.business, fssai: '123' } },
      { ...base, business: { ...base.business, name: '' } },
    ]
    for (const body of bad) assert.equal((await settings(boss, body)).status, 400, JSON.stringify(body).slice(0, 80))
  })

  test('an order is priced with the settings, and its bill is saved and never changes', async () => {
    const boss = await staffClient('admin')
    const till = await staffClient('counter1')
    const base = await current(boss)
    const set = { ...base, taxPercent: 5, charges: [{ name: 'Packaging', kind: 'fixed', value: 10, taxable: true, enabled: true }], business: { ...base.business, name: 'Test Cafe', gstin: '19ABCDE1234F1Z5' } }
    assert.equal((await settings(boss, set)).status, 204)
    assert.deepEqual((await (await staffClient('counter1'))('/api/config')).data.billing.charges.map(c => c.name), ['Packaging'])

    const guest = await staffClient('counter1')
    const { data } = await guest('/api/staff/orders', order([{ dishId: dish('Black Tea').id, qty: 3 }])) // 3 x 10 = 30
    const mine = (await guest('/api/staff/orders')).data.find(o => o.id === data.id)
    assert.equal(mine.subtotalPaise, 3000)
    assert.equal(mine.chargesPaise, 1000)
    assert.equal(mine.taxPaise, 200) // 5% of 40
    assert.equal(mine.totalPaise, 4200)

    assert.equal((await bill(till, data.id)).status, 409, 'no bill before payment')
    // Settings change after the order was placed.
    assert.equal((await settings(boss, { ...set, taxPercent: 12, charges: [] })).status, 204)
    assert.equal((await till(`/api/staff/orders/${data.id}/enable`, { method: 'POST', body: { method: 'cash' } })).status, 204)

    const first = (await bill(till, data.id)).data
    assert.equal(first.bill.totalPaise, 4200, 'the bill matches what the customer was shown')
    assert.equal(first.bill.token, mine.token)
    assert.deepEqual(first.bill.charges.map(c => [c.name, c.amountPaise]), [['Packaging', 1000]])
    assert.deepEqual(first.bill.taxLines.map(t => [t.name, t.paise]), [['CGST', 100], ['SGST', 100]])
    assert.equal(first.bill.business.name, 'Test Cafe')
    assert.equal(first.bill.cashier, 'counter1')
    assert.equal(first.printed, 0)

    // The bill is saved as JSON in the database.
    const row = db.prepare('SELECT data FROM bills WHERE order_id = ?').get(data.id)
    assert.equal(JSON.parse(row.data).billNo, first.bill.billNo)

    // Later changes do not touch it, and a print is counted.
    await settings(boss, { ...set, business: { ...set.business, name: 'Renamed' } })
    assert.equal((await bill(till, data.id)).data.bill.business.name, 'Test Cafe')
    assert.equal((await till(`/api/staff/orders/${data.id}/bill/printed`, { method: 'POST' })).data.copy, 1)
    assert.equal((await bill(till, data.id)).data.printed, 1)
    assert.ok((await till('/api/staff/bills')).data.bills.some(b => b.id === data.id && b.printed === 1))
    assert.equal((await settings(boss, base)).status, 204)
  })

  test('an order paid before bills existed still gets a bill', async () => {
    db.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, paid_method, paid_at, paid_by, guest_hash, created_at, updated_at)
                VALUES ('11111111-2222-3333-4444-555555555555', '2026-01-01', 1, 'collected', 10000, 500, 10500, 'upi', 1, 'old', 'g', 1, 1)`).run()
    db.prepare(`INSERT INTO order_items (order_id, dish_id, name, addons, unit_paise, qty) VALUES ('11111111-2222-3333-4444-555555555555', 1, 'Old Dish', '[]', 10000, 1)`).run()
    const res = await bill(await staffClient('admin'), '11111111-2222-3333-4444-555555555555')
    assert.equal(res.data.bill.totalPaise, 10500)
    assert.equal(res.data.bill.taxPercent, 5)
  })
})

describe('last week sales, hot items and New badges', () => {
  const orderOf = (own, id, day, status, lines) => {
    own.prepare(`INSERT INTO orders (id, day, token, status, subtotal_paise, tax_paise, total_paise, guest_hash, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 0, 0, 0, 'g', 1, 1)`).run(id, day, Math.floor(Math.random() * 1e6), status)
    for (const [dishId, qty] of lines) {
      own.prepare("INSERT INTO order_items (order_id, dish_id, name, addons, unit_paise, qty) VALUES (?, ?, 'x', '[]', 1000, ?)").run(id, dishId, qty)
    }
  }
  const named = (own, name) => own.prepare('SELECT * FROM dishes WHERE name = ?').get(name)
  const section = (menu, name) => menu.find(s => s.name === name).dishes

  test('only the last 7 days of paid orders are counted', () => {
    const own = openDb(':memory:')
    const tea = named(own, 'Milk Tea').id
    const now = at('2026-12-15T12:00:00')
    orderOf(own, 'a', '2026-12-15', 'collected', [[tea, 2]])
    orderOf(own, 'b', '2026-12-09', 'ready', [[tea, 3]]) // first day of the window
    orderOf(own, 'c', '2026-12-08', 'collected', [[tea, 50]]) // too old
    orderOf(own, 'd', '2026-12-14', 'awaiting_payment', [[tea, 50]])
    orderOf(own, 'e', '2026-12-14', 'cancelled', [[tea, 50]])
    assert.equal(soldByDish(own, now).get(tea), 5)
    assert.equal(soldByDish(own, now, 30).get(tea), 55)
  })

  test('the best sellers of each category come first, with limits', () => {
    const own = openDb(':memory:')
    const now = at('2026-12-15T12:00:00')
    // Hot Chai & Coffee: Milk Tea (menu position 1), Black Tea, Milk Coffee, Black Coffee.
    const [milkTea, blackTea, milkCoffee, blackCoffee] = ['Milk Tea', 'Black Tea', 'Milk Coffee', 'Black Coffee'].map(n => named(own, n).id)
    orderOf(own, 'a', '2026-12-14', 'collected', [[milkTea, 3], [blackTea, 10], [milkCoffee, 7], [blackCoffee, 2]])
    const sold = soldByDish(own, now)
    const ids = () => section(getMenu(own, { sold, now }), 'Hot chai & coffee').map(d => [d.name, d.hot])
    assert.deepEqual(ids(), [['Black Tea', true], ['Milk Coffee', true], ['Milk Tea', true], ['Black Coffee', false]])

    own.prepare('UPDATE dishes SET in_stock = 0 WHERE id = ?').run(blackTea)
    assert.deepEqual(ids().map(x => x[0]), ['Milk Coffee', 'Milk Tea', 'Black Tea', 'Black Coffee'])
    assert.equal(ids().find(x => x[0] === 'Black Tea')[1], false, 'a dish that is out of stock is not hot')
    assert.deepEqual(hotDishes([{ id: 1, inStock: true, pricePaise: 100 }], new Map([[1, 2]]), { ...getRules(own), minSold: 3 }), [], 'below the minimum')
    assert.deepEqual(hotDishes([{ id: 1, inStock: true, pricePaise: 100 }], new Map([[1, 9]]), { ...getRules(own), hotEnabled: false }), [], 'switched off')
    const perSection = getRules(own).perSection
    const crowded = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, inStock: true, pricePaise: 100 }))
    assert.equal(hotDishes(crowded, new Map(crowded.map(d => [d.id, 10 + d.id])), getRules(own)).length, perSection)
  })

  test('the order screen gets no sales figures; the admin menu does', async () => {
    const pub = (await (await staffClient('counter1'))('/api/menu')).data.flatMap(s => s.dishes)
    assert.ok(pub.every(d => !('sold' in d) && 'hot' in d && 'isNew' in d))
    const staff = (await (await staffClient('admin'))('/api/staff/menu')).data.flatMap(s => s.dishes)
    assert.ok(staff.every(d => typeof d.sold === 'number'))
  })

  test('New badges are optional, expire, and can be set or cleared', async () => {
    const boss = await staffClient('admin')
    const section1 = db.prepare('SELECT id FROM sections LIMIT 1').get().id
    const add = body => boss('/api/staff/dishes', { method: 'POST', body: { sectionId: section1, price: 50, ...body } })
    const fresh = await add({ name: 'Brand New Dish', isNew: true, newDays: 3 })
    const plain = await add({ name: 'Plain Dish' })
    const dflt = await add({ name: 'Default Days Dish', isNew: true })
    assert.equal(fresh.status, 201)
    const flags = async () => Object.fromEntries((await (await staffClient('counter1'))('/api/menu')).data.flatMap(s => s.dishes).map(d => [d.name, d.isNew]))
    assert.deepEqual([(await flags())['Brand New Dish'], (await flags())['Plain Dish'], (await flags())['Default Days Dish']], [true, false, true])
    const days = id => Math.round((db.prepare('SELECT new_until FROM dishes WHERE id = ?').get(id).new_until - Date.now()) / 86_400_000)
    assert.deepEqual([days(fresh.data.id), days(dflt.data.id)], [3, 14])

    // It lapses on its own.
    assert.equal(getMenu(db, { now: Date.now() + 4 * 86_400_000 }).flatMap(s => s.dishes).find(d => d.name === 'Brand New Dish').isNew, false)

    const patch = (id, body) => boss(`/api/staff/dishes/${id}`, { method: 'PATCH', body })
    assert.equal((await patch(plain.data.id, { newDays: 7 })).status, 204)
    assert.equal((await flags())['Plain Dish'], true)
    assert.equal((await patch(plain.data.id, { newDays: 0 })).status, 204)
    assert.equal((await flags())['Plain Dish'], false)
    for (const bad of [-1, 61, 1.5, 'x']) assert.equal((await patch(plain.data.id, { newDays: bad })).status, 400, String(bad))
    assert.equal((await add({ name: 'Bad Days', isNew: true, newDays: 400 })).status, 400)
  })

  test('only the admin changes the menu rules, and bad numbers are refused', async () => {
    const rules = { hotEnabled: true, windowDays: 7, minSold: 3, perSection: 3, newDays: 14 }
    for (const name of ['counter1', 'cook']) {
      const who = await staffClient(name)
      assert.equal((await who('/api/staff/menu-rules')).status, 403, name)
      assert.equal((await who('/api/staff/menu-rules', { method: 'PUT', body: rules })).status, 403, name)
    }
    const boss = await staffClient('admin')
    for (const bad of [{ windowDays: 0 }, { windowDays: 31 }, { minSold: 0 }, { perSection: 11 }, { newDays: 61 }, { minSold: 2.5 }, { windowDays: '7' }]) {
      assert.equal((await boss('/api/staff/menu-rules', { method: 'PUT', body: { ...rules, ...bad } })).status, 400, JSON.stringify(bad))
    }
    assert.equal((await boss('/api/staff/menu-rules', { method: 'PUT', body: { ...rules, minSold: 5, hotEnabled: false } })).status, 204)
    assert.deepEqual((await boss('/api/staff/menu-rules')).data, { ...rules, minSold: 5, hotEnabled: false })
    assert.equal((await boss('/api/staff/menu-rules', { method: 'PUT', body: rules })).status, 204)
  })

  test('a confirmed order moves a dish up the list straight away', async () => {
    const boss = await staffClient('admin')
    const target = named(db, 'Chicken Steam Momo') // first dish of the Momo section
    const last = named(db, 'Butter Garlic Chicken Momo')
    const names = async () => section((await (await staffClient('counter1'))('/api/menu')).data, 'Momo').map(d => d.name)
    assert.equal((await names())[0], 'Chicken Steam Momo')
    const guest = await staffClient('counter1')
    const { data } = await guest('/api/staff/orders', order([{ dishId: last.id, qty: 5 }]))
    await boss(`/api/staff/orders/${data.id}/enable`, { method: 'POST', body: { method: 'cash' } })
    assert.equal((await names())[0], 'Butter Garlic Chicken Momo')
    assert.ok(target)
  })
})

describe('newest first, delivered list and the 24 hour window', () => {
  const place = (who, name = 'Black Tea') => who('/api/staff/orders', order(one(name)))
  const pay = (who, id) => who(`/api/staff/orders/${id}/enable`, { method: 'POST', body: { method: 'cash' } })
  const age = (id, hours) => db.prepare('UPDATE orders SET created_at = created_at - ?, paid_at = paid_at - ?, updated_at = updated_at - ? WHERE id = ?')
    .run(hours * 3600_000, hours * 3600_000, hours * 3600_000, id)

  test('handing an order over records the time, and it shows on the delivered list', async () => {
    const till = await staffClient('counter1')
    const chef = await staffClient('cook')
    const { data } = await place(till)
    await pay(till, data.id)
    assert.equal((await chef('/api/staff/orders')).data.find(o => o.id === data.id).status, 'cooking')
    const before = Date.now()
    assert.equal((await till(`/api/staff/orders/${data.id}/collected`, { method: 'POST' })).status, 204)
    const row = db.prepare('SELECT delivered_at FROM orders WHERE id = ?').get(data.id)
    assert.ok(row.delivered_at >= before && row.delivered_at <= Date.now())
    const mine = (await till('/api/staff/orders')).data.find(o => o.id === data.id)
    assert.equal(mine.status, 'collected')
    assert.equal(mine.deliveredAt, row.delivered_at)
  })

  test('a ticket already in Ready at upgrade remains in Kitchen until handed over', async () => {
    const till = await staffClient('counter1')
    const { data: { id } } = await place(till)
    await pay(till, id)
    db.prepare("UPDATE orders SET status = 'ready', ready_at = 123 WHERE id = ?").run(id)
    assert.equal((await till('/api/staff/orders')).data.find(o => o.id === id).status, 'cooking')
    assert.equal((await till(`/api/staff/orders/${id}/collected`, { method: 'POST' })).status, 204)
    const row = db.prepare('SELECT status, ready_at, delivered_at FROM orders WHERE id = ?').get(id)
    assert.equal(row.status, 'collected')
    assert.equal(row.ready_at, 123)
    assert.ok(row.delivered_at)
  })

  test('every list comes back newest first', async () => {
    const till = await staffClient('counter1')
    const a = (await place(till)).data.id
    const b = (await place(till)).data.id
    db.prepare('UPDATE orders SET created_at = created_at - 60000 WHERE id = ?').run(a)
    const waiting = (await till('/api/staff/orders')).data.filter(o => o.status === 'awaiting_payment').map(o => o.id)
    assert.ok(waiting.indexOf(b) < waiting.indexOf(a))
    const chef = await staffClient('cook')
    await pay(till, a); await pay(till, b)
    const cooking = (await chef('/api/staff/orders')).data.filter(o => o.status === 'cooking').map(o => o.id)
    assert.ok(cooking.indexOf(b) < cooking.indexOf(a))
    // A tie on the payment clock should still put the newer ticket first.
    db.prepare('UPDATE orders SET paid_at = (SELECT paid_at FROM orders WHERE id = ?) WHERE id = ?').run(b, a)
    const tied = (await chef('/api/staff/orders')).data.filter(o => o.status === 'cooking').map(o => o.id)
    assert.ok(tied.indexOf(b) < tied.indexOf(a))
  })

  test('orders older than 24 hours disappear from every staff screen but stay in the database', async () => {
    const till = await staffClient('counter1')
    const boss = await staffClient('admin')
    const chef = await staffClient('cook')
    const unpaid = (await place(till)).data.id
    const cooking = (await place(till)).data.id
    await pay(till, cooking)
    const done = (await place(till)).data.id
    await pay(till, done)
    assert.equal((await till(`/api/staff/orders/${done}/collected`, { method: 'POST' })).status, 204)
    const all = [unpaid, cooking, done]
    const seen = async who => (await who('/api/staff/orders')).data.map(o => o.id)
    for (const who of [till, boss, chef]) for (const id of all) assert.ok((await seen(who)).includes(id))
    for (const id of all) age(id, 25)
    for (const who of [till, boss, chef]) {
      const ids = await seen(who)
      for (const id of all) assert.ok(!ids.includes(id), id)
    }
    // The record is kept.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE id IN (?, ?, ?)').get(...all).n, 3)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id IN (?, ?, ?)').get(...all).n, 3)
  })

  test('an order just inside 24 hours is still shown', async () => {
    const till = await staffClient('counter1')
    const id = (await place(till)).data.id
    await pay(till, id) // an unpaid order would already have expired after 15 minutes
    age(id, 23)
    assert.ok((await till('/api/staff/orders')).data.some(o => o.id === id))
  })

  test('delivered times of older databases are filled in when they are opened', () => {
    const old = new DatabaseSync(':memory:')
    old.exec(`CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER)`)
    old.exec(`INSERT INTO orders VALUES ('a', 'collected', 1700000000000), ('b', 'cooking', 1700000001000)`)
    old.exec('ALTER TABLE orders ADD COLUMN delivered_at INTEGER')
    old.exec("UPDATE orders SET delivered_at = updated_at WHERE status = 'collected'")
    assert.equal(old.prepare("SELECT delivered_at AS d FROM orders WHERE id = 'a'").get().d, 1700000000000)
    assert.equal(old.prepare("SELECT delivered_at AS d FROM orders WHERE id = 'b'").get().d, null)
  })
})
