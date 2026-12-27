import { audit, tx } from './db.js'
import { fail } from './errors.js'
import { sha256 } from './security.js'

// A bounded preview keeps the confirmation (including UUIDs) within the API body limit.
const PAGE_SIZE = 100
export const lastBatch = db => db.prepare('SELECT MAX(batch) AS batch FROM archived_test_orders').get().batch

export function previewTestData(db, action, page = 0) {
  if (!['reset', 'restore'].includes(action)) fail(400, 'Choose reset or restore')
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * PAGE_SIZE)) fail(400, 'Invalid page')
  const restore = action === 'restore'
  const batch = lastBatch(db)
  if (restore && (!batch || page !== 0)) fail(409, 'There is no reset to undo. Refresh Sales.')
  const fields = `id, day, token, status, total_paise AS totalPaise, created_at AS createdAt,
                  paid_at IS NOT NULL AS paid`
  const orders = restore
    ? db.prepare(`SELECT ${fields} FROM orders JOIN archived_test_orders ON order_id = id
                  WHERE batch = ? ORDER BY day, token`).all(batch)
    : db.prepare(`SELECT ${fields} FROM live_orders ORDER BY day, token LIMIT ? OFFSET ?`)
      .all(PAGE_SIZE + 1, page * PAGE_SIZE)
  const more = orders.length > PAGE_SIZE
  if (more) orders.pop()
  const change = db.prepare("SELECT MAX(id) AS id FROM audit WHERE action IN ('test.reset', 'test.restore')").get().id
  const revision = sha256(JSON.stringify({ action, change, page, orders }))
  return { orders, revision, more }
}

export function changeTestData(db, staff, body) {
  return tx(db, () => {
    const { action, page, revision, ids, confirmation } = body
    const preview = previewTestData(db, action, page)
    if (confirmation !== action.toUpperCase()) fail(400, 'Type the confirmation word')
    if (revision !== preview.revision) fail(409, 'Orders changed. Close this window and review them again.')
    const restore = action === 'restore'
    let selected = preview.orders
    if (!restore) {
      if (!Array.isArray(ids) || !ids.length) fail(400, 'Select test orders first')
      const wanted = new Set(ids)
      selected = selected.filter(o => wanted.has(o.id))
      if (selected.length !== ids.length) fail(400, 'Select only orders shown in the preview')
    }
    const detail = {
      from: selected[0].day, to: selected.at(-1).day,
      orderIds: selected.map(o => o.id), count: selected.length,
      totalPaise: selected.reduce((sum, o) => sum + (o.paid && o.status !== 'cancelled' ? o.totalPaise : 0), 0),
    }
    if (restore) {
      const batch = lastBatch(db)
      db.prepare('DELETE FROM archived_test_orders WHERE batch = ?').run(batch)
      audit(db, staff.username, 'test.restore', { ...detail, batch })
    } else {
      const batch = audit(db, staff.username, 'test.reset', detail)
      const archive = db.prepare('INSERT INTO archived_test_orders (order_id, batch) VALUES (?, ?)')
      for (const order of selected) archive.run(order.id, batch)
    }
    return { count: detail.count, totalPaise: detail.totalPaise }
  })
}
