// Opening hours (the day's report is saved after closing) and the morning stock reset.
import { audit, tx } from './db.js'
import { fail } from './errors.js'
import { cafeTime } from './time.js'

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

const DEFAULTS = {
  hours: Array.from({ length: 7 }, () => ({ closed: false, open: '11:00', close: '22:30' })), // Monday first
  stockReset: { enabled: true, time: '06:00' },
}

export function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? JSON.parse(row.value) : null
}

export function writeSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}

export const toMinutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
export const getSchedule = db => readSetting(db, 'schedule') || DEFAULTS

export function saveSchedule(db, staff, body) {
  const { hours, stockReset } = body || {}
  if (!Array.isArray(hours) || hours.length !== 7) fail(400, 'Give hours for all seven days')
  const clean = {
    hours: hours.map(h => {
      if (typeof h?.closed !== 'boolean' || !CLOCK.test(h.open) || !CLOCK.test(h.close)) fail(400, 'Enter times as HH:MM')
      return { closed: h.closed, open: h.open, close: h.close }
    }),
    stockReset: { enabled: stockReset?.enabled === true, time: stockReset?.time },
  }
  if (!CLOCK.test(clean.stockReset.time)) fail(400, 'Enter the reset time as HH:MM')
  tx(db, () => {
    writeSetting(db, 'schedule', clean)
    audit(db, staff.username, 'schedule.save', clean)
  })
}

/**
 * Once a day, at the set time, dishes marked out of stock become available again.
 * Removed dishes stay removed. Returns how many dishes changed.
 */
export function resetStock(db, now = Date.now()) {
  const { stockReset } = getSchedule(db)
  const { day, minutes } = cafeTime(now)
  if (!stockReset.enabled || minutes < toMinutes(stockReset.time)) return 0
  const last = readSetting(db, 'last_stock_reset')
  if (last === day) return 0
  return tx(db, () => {
    writeSetting(db, 'last_stock_reset', day)
    if (!last) return 0 // first start: leave the menu as it is
    const changed = db.prepare('UPDATE dishes SET in_stock = 1 WHERE in_stock = 0 AND removed = 0').run().changes
    if (changed) audit(db, 'automation', 'stock.reset', { dishes: changed })
    return changed
  })
}
