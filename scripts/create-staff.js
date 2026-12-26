// Creates a staff login, or resets its password. Use it for the admin (superuser);
// the admin then adds staff and kitchen logins on the Users screen.
// Usage: npm run staff -- <username> <admin|staff|kitchen> [--2fa]
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { loadConfig } from '../server/config.js'
import { audit, openDb } from '../server/db.js'
import { hashPassword, matchTotp, newTotpSecret } from '../server/security.js'
import { MIN_PASSWORD, USERNAME } from '../server/users.js'
import { ROLES } from '../server/roles.js'

const [username, role] = process.argv.slice(2).filter(a => !a.startsWith('--'))
const twoStep = process.argv.includes('--2fa')
if (!username || !ROLES.includes(role) || !USERNAME.test(username)) {
  console.error('Usage: npm run staff -- <username> <admin|staff|kitchen> [--2fa]')
  process.exit(1)
}

let muted = false
const output = new Writable({
  write(chunk, encoding, done) {
    if (!muted) process.stdout.write(chunk)
    done()
  },
})
const rl = createInterface({ input: process.stdin, output, terminal: true })
const ask = (question, hidden = false) => new Promise(resolve => {
  process.stdout.write(question)
  muted = hidden
  rl.question('', answer => {
    muted = false
    if (hidden) process.stdout.write('\n')
    resolve(answer)
  })
})

const password = await ask('New password (at least 10 characters): ', true)
if (password.length < MIN_PASSWORD) {
  console.error('Too short.')
  process.exit(1)
}
if (password !== await ask('Type it again: ', true)) {
  console.error('The passwords do not match.')
  process.exit(1)
}

let secret = null
let step = 0
if (twoStep) {
  secret = newTotpSecret()
  console.log('\nAdd an account in an authenticator app (Google Authenticator, Microsoft Authenticator)')
  console.log(`Choose "Enter a setup key", name it 99 express POS, and type this key: ${secret}\n`)
  step = matchTotp(secret, (await ask('Enter the 6-digit code the app shows: ')).trim(), 0)
  if (step === null) {
    console.error('That code is wrong. Nothing was saved.')
    process.exit(1)
  }
}
rl.close()

const db = openDb(loadConfig().dbPath)
db.prepare(`INSERT INTO staff (username, pass_hash, role, totp_secret, totp_last_step) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(username) DO UPDATE SET pass_hash = excluded.pass_hash, role = excluded.role,
            totp_secret = excluded.totp_secret, totp_last_step = excluded.totp_last_step, must_change = 0`)
  .run(username, await hashPassword(password), role, secret, step)
// A new password ends every existing login and recovery code for this person.
db.prepare('DELETE FROM recovery_codes WHERE staff_id = (SELECT id FROM staff WHERE username = ?)').run(username)
db.prepare('DELETE FROM sessions WHERE staff_id = (SELECT id FROM staff WHERE username = ?)').run(username)
audit(db, 'setup-script', 'staff.save', { username, role, twoStep: !!secret })
console.log(`Saved ${role} login "${username}".`)
