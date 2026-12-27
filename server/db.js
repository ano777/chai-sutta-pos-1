import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sections (
  id INTEGER PRIMARY KEY,
  page TEXT NOT NULL,
  name TEXT NOT NULL,
  note TEXT,
  sort INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  name TEXT NOT NULL,
  description TEXT,
  flag TEXT,
  price_paise INTEGER CHECK (price_paise IS NULL OR price_paise > 0),
  veg INTEGER NOT NULL,
  in_stock INTEGER NOT NULL DEFAULT 1,
  removed INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL,
  new_until INTEGER
);
CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  name TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0)
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  token INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('awaiting_payment','cooking','ready','collected','cancelled','expired')),
  subtotal_paise INTEGER NOT NULL,
  tax_paise INTEGER NOT NULL,
  charges_paise INTEGER NOT NULL DEFAULT 0,
  pricing TEXT,
  total_paise INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  pay_choice TEXT,
  source TEXT NOT NULL DEFAULT 'counter',
  placed_by TEXT,
  paid_method TEXT,
  paid_at INTEGER,
  paid_by TEXT,
  ready_at INTEGER,
  delivered_at INTEGER,
  guest_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (day, token)
);
CREATE INDEX IF NOT EXISTS orders_guest ON orders(guest_hash);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
-- Keep original receipts, kitchen tickets and daily token numbers intact.
CREATE TABLE IF NOT EXISTS archived_test_orders (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id),
  batch INTEGER NOT NULL REFERENCES audit(id)
);
CREATE INDEX IF NOT EXISTS archived_batch ON archived_test_orders(batch);
CREATE VIEW IF NOT EXISTS live_orders AS
  SELECT o.rowid AS rowid, o.* FROM orders o
  WHERE NOT EXISTS (SELECT 1 FROM archived_test_orders a WHERE a.order_id = o.id);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  dish_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  addons TEXT NOT NULL,
  unit_paise INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0)
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','staff','kitchen')),
  totp_secret TEXT,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recovery_codes (
  code_hash TEXT PRIMARY KEY,
  staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bills (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  number INTEGER NOT NULL UNIQUE,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  printed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS kots (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  day TEXT NOT NULL,
  number INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  printed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (day, number)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  who TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_test_changes ON audit(action, id) WHERE action IN ('test.reset', 'test.restore');
`

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;')
  db.exec(SCHEMA)
  if (!db.prepare('PRAGMA table_info(staff)').all().some(c => c.name === 'must_change')) {
    db.exec('ALTER TABLE staff ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0')
  }
  if (!db.prepare('PRAGMA table_info(dishes)').all().some(c => c.name === 'new_until')) {
    db.exec('ALTER TABLE dishes ADD COLUMN new_until INTEGER')
  }
  const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name)
  if (!orderColumns.includes('charges_paise')) db.exec('ALTER TABLE orders ADD COLUMN charges_paise INTEGER NOT NULL DEFAULT 0')
  if (!orderColumns.includes('pricing')) db.exec('ALTER TABLE orders ADD COLUMN pricing TEXT')
  // 'counter' = staff entered it. 'qr' = an old order, from when customers ordered on their phones.
  if (!orderColumns.includes('source')) db.exec("ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'qr'")
  if (!orderColumns.includes('placed_by')) db.exec('ALTER TABLE orders ADD COLUMN placed_by TEXT')
  // When the kitchen finished the order. Older orders get their last change time, the nearest we know.
  if (!orderColumns.includes('ready_at')) {
    db.exec('ALTER TABLE orders ADD COLUMN ready_at INTEGER')
    db.exec("UPDATE orders SET ready_at = updated_at WHERE status IN ('ready', 'collected')")
  }
  // When the order was handed over. Older orders get the time they were last changed.
  if (!orderColumns.includes('delivered_at')) {
    db.exec('ALTER TABLE orders ADD COLUMN delivered_at INTEGER')
    db.exec("UPDATE orders SET delivered_at = updated_at WHERE status = 'collected'")
  }
  moveToThreeRoles(db)
  renameBusiness(db)
  if (db.prepare('SELECT COUNT(*) AS n FROM dishes').get().n === 0) seedMenu(db)
  return db
}

/**
 * There used to be an owner, managers and cashiers. The owner is now the admin and cashiers are
 * staff. The manager role is gone and so are its logins; what they did stays in the records.
 * SQLite cannot change a CHECK rule, so the staff table is rebuilt. Everyone logs in again.
 */
function moveToThreeRoles(db) {
  const { sql } = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'staff'`).get()
  if (sql.includes("'admin'")) return
  const table = SCHEMA.match(/CREATE TABLE IF NOT EXISTS staff \([\s\S]*?\n\);/)[0]
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    tx(db, () => {
      for (const { username } of db.prepare(`SELECT username FROM staff WHERE role = 'manager'`).all()) {
        audit(db, 'upgrade', 'staff.remove', { username, role: 'manager' })
      }
      db.exec(table.replace('IF NOT EXISTS staff', 'staff_new'))
      db.exec(`INSERT INTO staff_new (id, username, pass_hash, role, totp_secret, totp_last_step, must_change)
               SELECT id, username, pass_hash, CASE role WHEN 'owner' THEN 'admin' WHEN 'cashier' THEN 'staff' ELSE role END,
                      totp_secret, totp_last_step, must_change
               FROM staff WHERE role <> 'manager'`)
      db.exec(`DROP TABLE staff; ALTER TABLE staff_new RENAME TO staff; DELETE FROM sessions;
               DELETE FROM recovery_codes WHERE staff_id NOT IN (SELECT id FROM staff);`)
    })
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

/** Saved billing settings carry the old default name. A name the shop typed itself is left alone. */
function renameBusiness(db) {
  db.prepare(`UPDATE settings SET value = json_set(value, '$.business.name', '99 Xpress')
              WHERE key = 'billing' AND json_extract(value, '$.business.name') IN ('Chai Sutta Chronicles', '99 express')`).run()
}

/** Runs fn inside one transaction. fn must be synchronous. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function audit(db, who, action, detail) {
  return db.prepare('INSERT INTO audit (at, who, action, detail) VALUES (?, ?, ?, ?)')
    .run(Date.now(), who, action, JSON.stringify(detail)).lastInsertRowid
}

function seedMenu(db) {
  tx(db, () => insertMenu(db, readMenuFile())())
}

const readMenuFile = () => JSON.parse(readFileSync(new URL('./menu-seed.json', import.meta.url), 'utf8'))

function insertMenu(db, menu) {
  // New ids start above the old ones, so a dish in someone's cart is never swapped for another.
  const next = table => db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM ${table}`).get().n
  let sectionId = next('sections')
  let dishId = next('dishes')
  let addonId = next('addons')
  return () => {
    const section = db.prepare('INSERT INTO sections (id, page, name, note, sort) VALUES (?, ?, ?, ?, ?)')
    const dish = db.prepare(`INSERT INTO dishes (id, section_id, name, description, flag, price_paise, veg, sort)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    const addon = db.prepare('INSERT INTO addons (id, section_id, name, price_paise) VALUES (?, ?, ?, ?)')
    menu.sections.forEach((s, i) => {
      section.run(++sectionId, s.page, s.name, s.note ?? null, i)
      s.dishes.forEach((d, j) => dish.run(++dishId, sectionId, d.name, d.description ?? null, d.flag ?? null,
        d.price === null ? null : d.price * 100, d.veg ? 1 : 0, j))
      for (const a of s.addons) addon.run(++addonId, sectionId, a.name, a.price * 100)
    })
  }
}

/** Swaps the whole menu for the one in menu-seed.json. Past orders keep their own names and prices. */
export function replaceMenu(db) {
  const menu = readMenuFile()
  tx(db, () => {
    const insert = insertMenu(db, menu) // reads the old ids before they go
    db.exec('DELETE FROM addons; DELETE FROM dishes; DELETE FROM sections;')
    insert()
    audit(db, 'setup-script', 'menu.replace', { dishes: menu.sections.reduce((n, s) => n + s.dishes.length, 0) })
  })
}
