import express from 'express'
import helmet from 'helmet'
import { rateLimit } from 'express-rate-limit'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { audit, tx } from './db.js'
import { HttpError, fail } from './errors.js'
import { createHub } from './events.js'
import { addDish, getMenu, updateDish } from './menu.js'
import { createTrending, getRules, saveRules, soldByDish } from './trending.js'
import * as bills from './bills.js'
import * as kots from './kots.js'
import { getBilling, publicBilling, saveBilling } from './billing.js'
import * as orders from './orders.js'
import * as reports from './reports.js'
import { changeTestData, previewTestData, lastBatch } from './testData.js'
import * as schedule from './schedule.js'
import { cafeTime, isDay } from './time.js'
import * as users from './users.js'
import { hashPassword, matchTotp, needsRehash, randomToken, readCookie, sha256, verifyPassword } from './security.js'

const DIST = fileURLToPath(new URL('../client/dist', import.meta.url))
const SESSION_MS = 12 * 60 * 60 * 1000
const LOCK_AFTER = 5
const LOCK_MS = 15 * 60 * 1000

export function createApp({ db, config }) {
  const app = express()
  const hub = createHub(config.limits.streamsPerIp)
  const trending = createTrending(db)
  const failedLogins = new Map()
  const dummyHash = hashPassword(randomToken()) // so unknown users take as long as real ones

  // Repeated wrong passwords or codes from one address lock that username for a while.
  const attemptKey = (req, username) => `${req.ip}|${String(username).toLowerCase()}`
  const checkLock = key => {
    if (failedLogins.get(key)?.until > Date.now()) fail(429, 'Too many wrong attempts. Try again in 15 minutes.')
  }
  const wrong = (req, username, status, message) => {
    const key = attemptKey(req, username)
    const count = (failedLogins.get(key)?.count || 0) + 1
    failedLogins.set(key, { count: count % LOCK_AFTER, until: count >= LOCK_AFTER ? Date.now() + LOCK_MS : 0 })
    audit(db, String(username).slice(0, 40), 'login.failed', { ip: req.ip, path: req.path })
    fail(status, message)
  }

  const cookie = (extra) => ({ httpOnly: true, secure: config.production, path: '/', ...extra })
  const tellOrders = () => hub.send('orders')
  const tellMenu = () => hub.send('menu')

  app.disable('x-powered-by')
  if (config.trustProxy) app.set('trust proxy', config.trustProxy)

  app.use(helmet({
    strictTransportSecurity: config.production ? { maxAge: 31536000 } : false,
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'"],
        'connect-src': ["'self'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': config.production ? [] : null,
      },
    },
    referrerPolicy: { policy: 'no-referrer' },
  }))

  const limiter = (windowMs, limit) => rateLimit({
    windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a few minutes.' },
  })

  const api = express.Router()
  api.use(limiter(60_000, config.limits.apiPerMinute))
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  // Cross-site request forgery: changes need a custom header (which another site cannot
  // send without permission we never give) and, when present, a matching Origin.
  api.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next()
    if (req.get('x-pos') !== '1') return next(new HttpError(403, 'Request blocked'))
    const origin = req.get('origin')
    if (origin) {
      const ok = config.publicOrigin
        ? origin === config.publicOrigin
        : URL.canParse(origin) && new URL(origin).host === req.get('host')
      if (!ok) return next(new HttpError(403, 'Request blocked'))
    }
    next()
  })
  api.use(express.json({ limit: '10kb' }))

  // ---------- Staff ----------

  const currentStaff = req => {
    const token = readCookie(req, 'pos_staff')
    if (!token) return null
    const sessionHash = sha256(token)
    const row = db.prepare(`SELECT s.id, s.username, s.role, s.must_change AS mustChange FROM sessions x JOIN staff s ON s.id = x.staff_id
                            WHERE x.token_hash = ? AND x.expires_at > ?`).get(sessionHash, Date.now())
    return row ? { ...row, sessionHash } : null
  }
  const session = (req, res, next) => {
    req.staff = currentStaff(req)
    next(req.staff ? undefined : new HttpError(401, 'Please log in'))
  }
  const signedIn = (...roles) => (req, res, next) => {
    req.staff = currentStaff(req)
    if (!req.staff) return next(new HttpError(401, 'Please log in'))
    if (req.staff.mustChange) return next(new HttpError(403, 'Change your temporary password first'))
    if (roles.length && !roles.includes(req.staff.role)) return next(new HttpError(403, 'Your login cannot do this'))
    next()
  }

  // What the order screen needs.
  api.get('/config', signedIn(), (req, res) => {
    res.json({ expiryMinutes: config.expiryMinutes, billing: publicBilling(getBilling(db)) })
  })

  api.get('/menu', signedIn(), (req, res) => res.json(getMenu(db, { sold: trending.sold() })))

  api.post('/staff/login', limiter(15 * 60_000, config.limits.loginsPer15Min), async (req, res) => {
    const { username, password, code } = req.body || {}
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 200) {
      fail(400, 'Enter a username and password')
    }
    const key = attemptKey(req, username)
    checkLock(key)

    const staff = db.prepare('SELECT * FROM staff WHERE username = ?').get(username)
    const passwordOk = await verifyPassword(password, staff ? staff.pass_hash : await dummyHash) && !!staff
    const step = passwordOk && staff.totp_secret
      ? matchTotp(staff.totp_secret, String(code || ''), staff.totp_last_step)
      : null

    if (passwordOk && staff.totp_secret && !code) {
      return res.status(401).json({ error: 'Enter the 6-digit code from your authenticator app', needCode: true })
    }
    if (!passwordOk || (staff.totp_secret && step === null)) wrong(req, username, 401, 'Wrong username, password or code')
    failedLogins.delete(key)
    if (step !== null) db.prepare('UPDATE staff SET totp_last_step = ? WHERE id = ?').run(step, staff.id)
    // Move passwords hashed with older settings to the current ones.
    if (needsRehash(staff.pass_hash)) {
      db.prepare('UPDATE staff SET pass_hash = ? WHERE id = ?').run(await hashPassword(password), staff.id)
    }

    const token = randomToken()
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now())
    db.prepare('INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), staff.id, Date.now() + SESSION_MS)
    audit(db, staff.username, 'login', { ip: req.ip })
    res.cookie('pos_staff', token, cookie({ sameSite: 'strict', maxAge: SESSION_MS }))
    res.json({ username: staff.username, role: staff.role, mustChange: !!staff.must_change })
  })

  api.post('/staff/logout', session, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.staff.sessionHash)
    hub.closeStaff(req.staff.sessionHash)
    res.clearCookie('pos_staff', cookie({ sameSite: 'strict' }))
    res.status(204).end()
  })

  api.get('/staff/me', session, (req, res) => {
    res.json({ username: req.staff.username, role: req.staff.role, mustChange: !!req.staff.mustChange })
  })

  // ---------- Passwords and recovery ----------

  const endSessions = hashes => hashes.forEach(hash => hub.closeStaff(hash))
  const confirmPassword = async (req, password) => {
    checkLock(attemptKey(req, req.staff.username))
    if (!await users.passwordMatches(db, req.staff.id, password)) {
      wrong(req, req.staff.username, 400, 'Your current password is wrong')
    }
  }

  api.post('/staff/password', limiter(15 * 60_000, config.limits.loginsPer15Min), session, async (req, res) => {
    const { current, next: password } = req.body || {}
    await confirmPassword(req, current)
    endSessions(await users.changePassword(db, req.staff, current, password))
    res.status(204).end()
  })

  api.get('/staff/recovery-codes', signedIn('admin'), (req, res) => {
    res.json({ left: users.recoveryCodesLeft(db, req.staff.id) })
  })

  api.post('/staff/recovery-codes', limiter(15 * 60_000, config.limits.loginsPer15Min), signedIn('admin'), async (req, res) => {
    await confirmPassword(req, req.body?.current)
    res.status(201).json({ codes: users.createRecoveryCodes(db, req.staff) })
  })

  api.post('/staff/recover', limiter(15 * 60_000, config.limits.loginsPer15Min), async (req, res) => {
    const { username, code, password } = req.body || {}
    if (typeof username !== 'string' || typeof code !== 'string' || code.length > 40) {
      fail(400, 'Enter your username and a recovery code')
    }
    checkLock(attemptKey(req, username))
    const ended = await users.recoverPassword(db, username, code, password)
    if (!ended) wrong(req, username, 401, 'Wrong username or recovery code')
    failedLogins.delete(attemptKey(req, username))
    endSessions(ended)
    res.status(204).end()
  })

  api.get('/staff/orders', signedIn(), (req, res) => {
    orders.expireStale(db, config)
    res.json(orders.staffOrders(db))
  })

  // Staff enter what the customer asks for at the counter. The order waits for payment.
  api.post('/staff/orders', signedIn(), (req, res) => {
    orders.expireStale(db, config)
    const id = orders.placeOrder(db, req.staff, req.body)
    tellOrders()
    res.status(201).json({ id })
  })

  api.post('/staff/orders/:id/:action', signedIn(), (req, res) => {
    orders.expireStale(db, config)
    orders.moveOrder(db, req.staff, req.params.id, req.params.action, req.body)
    if (['enable', 'cancel'].includes(req.params.action)) trending.invalidate() // sales just changed
    tellOrders()
    res.status(204).end()
  })

  api.get('/staff/menu', signedIn('admin'), (req, res) => {
    res.json(getMenu(db, { includeRemoved: true, sold: soldByDish(db, Date.now(), getRules(db).windowDays) }))
  })

  api.get('/staff/menu-rules', signedIn('admin'), (req, res) => res.json(getRules(db)))

  api.put('/staff/menu-rules', signedIn('admin'), (req, res) => {
    saveRules(db, req.staff, req.body)
    trending.invalidate()
    tellMenu()
    res.status(204).end()
  })

  api.patch('/staff/dishes/:id', signedIn('admin'), (req, res) => {
    updateDish(db, req.staff, Number(req.params.id), req.body)
    tellMenu()
    res.status(204).end()
  })

  api.post('/staff/dishes', signedIn('admin'), (req, res) => {
    const id = addDish(db, req.staff, req.body)
    tellMenu()
    res.status(201).json({ id })
  })

  api.get('/staff/report', signedIn('admin'), (req, res) => res.json(orders.dayReport(db)))

  // Staff accounts: admin only.
  api.get('/staff/users', signedIn('admin'), (req, res) => res.json(users.listUsers(db)))

  api.post('/staff/users', signedIn('admin'), async (req, res) => {
    res.status(201).json({ id: await users.createUser(db, req.staff, req.body) })
  })

  api.post('/staff/users/:id/password', signedIn('admin'), async (req, res) => {
    endSessions(await users.resetPassword(db, req.staff, Number(req.params.id), req.body?.password))
    res.status(204).end()
  })

  api.delete('/staff/users/:id', signedIn('admin'), (req, res) => {
    endSessions(users.removeUser(db, req.staff, Number(req.params.id)))
    res.status(204).end()
  })

  api.get('/staff/events', signedIn(), (req, res) => {
    hub.open(req, res, { sessionHash: req.staff.sessionHash })
  })

  // ---------- Printing: the KOT for the kitchen, the bill for the customer ----------

  api.get('/staff/orders/:id/kot', signedIn(), (req, res) => res.json(kots.getKot(db, req.params.id)))

  // One print job. Save both copy counts and audit records together, or neither.
  api.post('/staff/orders/:id/both/printed', signedIn(), (req, res) => {
    const copies = tx(db, () => ({
      kot: kots.markKotPrinted(db, req.staff, req.params.id),
      bill: bills.markPrinted(db, req.staff, req.params.id),
    }))
    tellOrders()
    res.json(copies)
  })

  api.post('/staff/orders/:id/kot/printed', signedIn(), (req, res) => {
    const copy = kots.markKotPrinted(db, req.staff, req.params.id)
    tellOrders() // other screens stop asking for this ticket to be printed
    res.json({ copy })
  })

  api.get('/staff/orders/:id/bill', signedIn(), (req, res) => res.json(bills.getBill(db, req.params.id)))

  api.post('/staff/orders/:id/bill/printed', signedIn(), (req, res) => {
    res.json({ copy: bills.markPrinted(db, req.staff, req.params.id) })
  })

  api.get('/staff/bills', signedIn(), (req, res) => {
    const day = isDay(String(req.query.day)) ? String(req.query.day) : cafeTime().day
    res.json({ day, bills: bills.listBills(db, day) })
  })

  api.get('/staff/billing', signedIn('admin'), (req, res) => res.json(getBilling(db)))

  api.put('/staff/billing', signedIn('admin'), (req, res) => {
    saveBilling(db, req.staff, req.body)
    tellMenu() // order screens pick up the new tax and charges
    res.status(204).end()
  })

  // ---------- Opening hours and reports: admin only ----------

  api.get('/staff/schedule', signedIn('admin'), (req, res) => res.json(schedule.getSchedule(db)))

  api.put('/staff/schedule', signedIn('admin'), (req, res) => {
    schedule.saveSchedule(db, req.staff, req.body)
    res.status(204).end()
  })

  const sendSheet = (res, name) => res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${name}"`,
  })

  api.get('/staff/stats', signedIn('admin'), (req, res) => {
    const stats = reports.salesStats(db, String(req.query.period), String(req.query.date))
    res.json({ ...stats, canRestore: !!lastBatch(db) })
  })

  api.get('/staff/test-data', signedIn('admin'), (req, res) => {
    res.json(previewTestData(db, req.query.action, Number(req.query.page ?? 0)))
  })

  api.post('/staff/test-data', signedIn('admin'), limiter(15 * 60_000, config.limits.loginsPer15Min), async (req, res) => {
    await confirmPassword(req, req.body?.current)
    const result = changeTestData(db, req.staff, req.body)
    trending.invalidate()
    tellOrders()
    tellMenu()
    res.json(result)
  })

  api.get('/staff/reports/download', signedIn('admin'), (req, res) => {
    const { period, date } = req.query
    const [from, to] = reports.periodRange(String(period), String(date))
    sendSheet(res, reports.fileName(period, from, to)).send(reports.buildReport(db, from, to))
  })

  api.get('/staff/reports/files', signedIn('admin'), (req, res) => res.json(reports.listReports(config.reportsDir)))

  api.get('/staff/reports/files/:name', signedIn('admin'), (req, res) => {
    // Only names from the list, so the request cannot reach any other file.
    const { name } = req.params
    if (!reports.listReports(config.reportsDir).includes(name)) fail(404, 'No such report')
    // A saved file may predate a reset or a restore. Rebuild affected ranges from live orders.
    const [from, to = from] = name.match(/\d{4}-\d{2}-\d{2}/g)
    const affected = db.prepare(`SELECT 1 FROM audit WHERE action = 'test.reset'
                                 AND json_extract(detail, '$.from') <= ? AND json_extract(detail, '$.to') >= ? LIMIT 1`).get(to, from)
    sendSheet(res, name).send(affected ? reports.buildReport(db, from, to) : readFileSync(join(config.reportsDir, name)))
  })

  api.use((req, res, next) => next(new HttpError(404, 'Not found')))
  app.use('/api', api)

  // ---------- The built React app ----------

  if (existsSync(DIST)) {
    app.use(express.static(DIST, { index: false }))
    app.get('/', (req, res) => res.sendFile(join(DIST, 'index.html')))
    app.get('/staff', (req, res) => res.redirect('/')) // the old address of the staff screens
  }

  app.use((err, req, res, next) => {
    const status = err.status || 500
    if (status >= 500) console.error(err)
    if (res.headersSent) return res.end()
    const message = err instanceof HttpError ? err.message : status >= 500 ? 'Something went wrong' : 'Invalid request'
    res.status(status).json({ error: message })
  })

  // Work that happens by itself: the morning stock reset and the saved reports.
  const automate = () => {
    try {
      if (schedule.resetStock(db)) tellMenu()
      reports.writeDueReports(db, config.reportsDir)
    } catch (err) {
      console.error('Automation failed:', err)
    }
  }
  automate() // catches up after the server was off

  // Expire unpaid orders even when nobody is looking.
  const sweep = setInterval(() => {
    automate()
    if (orders.expireStale(db, config)) tellOrders()
  }, 30_000)
  sweep.unref()

  return {
    app,
    close() {
      clearInterval(sweep)
      hub.closeAll()
    },
  }
}
