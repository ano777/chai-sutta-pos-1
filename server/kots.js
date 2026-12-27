// Kitchen order tickets (KOT). One is made when payment is confirmed and goes to the kitchen
// printer. It says what to cook and never carries prices. An order's items cannot change after
// it is placed, so only the ticket number and the print count are stored.
import { audit } from './db.js'
import { fail } from './errors.js'
import { cafeTime } from './time.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Call inside the transaction that confirms payment. Numbers start at 1 each day. */
export function createKot(db, orderId, now = Date.now()) {
  if (db.prepare('SELECT 1 FROM kots WHERE order_id = ?').get(orderId)) return
  const { day } = cafeTime(now)
  db.prepare(`INSERT INTO kots (order_id, day, number, created_at)
              SELECT ?, ?, COALESCE(MAX(number), 0) + 1, ? FROM kots WHERE day = ?`).run(orderId, day, now, day)
}

/** The ticket for a paid order. An order paid before KOTs existed gets its ticket now. */
export function getKot(db, orderId) {
  const order = UUID.test(orderId) && db.prepare('SELECT * FROM live_orders WHERE id = ?').get(orderId)
  if (!order) fail(404, 'Order not found')
  if (!order.paid_at) fail(409, 'This order has not been paid yet')
  createKot(db, orderId, order.paid_at)
  const kot = db.prepare('SELECT * FROM kots WHERE order_id = ?').get(orderId)
  const { day, minutes } = cafeTime(kot.created_at)
  return {
    printed: kot.printed,
    status: order.status,
    kot: {
      number: kot.number,
      date: day,
      time: `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
      token: order.token,
      orderRef: order.id.slice(0, 8).toUpperCase(),
      takenBy: order.placed_by || order.paid_by,
      note: order.note,
      items: db.prepare('SELECT name, addons, qty FROM order_items WHERE order_id = ? ORDER BY id').all(orderId)
        .map(i => ({ name: i.name, addons: JSON.parse(i.addons), qty: i.qty })),
    },
  }
}

export function markKotPrinted(db, staff, orderId) {
  const { printed, kot } = getKot(db, orderId)
  db.prepare('UPDATE kots SET printed = printed + 1 WHERE order_id = ?').run(orderId)
  audit(db, staff.username, 'kot.print', { orderId, kot: kot.number, copy: printed + 1 })
  return printed + 1
}
