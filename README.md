# 99 Xpress POS
Takeaway POS with tokens and kitchen order tickets (KOT). React screens, Node server, SQLite database.

Staff take the order at the counter and record the payment. The order then goes to the kitchen with
a KOT, the customer gets a bill, and the token is called when the food is ready. There is no customer
ordering page and there are no QR codes.

- [Architecture](Architecture.MD): order flow, roles and how the parts fit
- [How to create users](HOW_TO_CREATE_USERS.MD)

## Run it

Needs Node 22.13 or newer.

```powershell
npm install
npm run build
Copy-Item .env.example .env   # then edit .env
npm run staff -- admin admin
npm start
```

Open `http://localhost:3000`.

## Live address

The live site is `https://pos.99express.com`. In `.env` on the server set:

```
NODE_ENV=production
PUBLIC_ORIGIN=https://pos.99express.com
TRUST_PROXY=1
```

Also point the DNS record for `pos.99express.com` at the server and set up HTTPS for that name on the
reverse proxy. Once `PUBLIC_ORIGIN` is set, changes sent from any other address are refused.

## Logins

| Role | Can do |
| --- | --- |
| admin | Everything: orders, menu, stock, hours, **Billing** settings, **Sales**, **Users**, and cancelling a paid order |
| staff | Take orders and payments, print the KOT and bill together, mark delivered |
| kitchen | Exactly the same screens and rights as staff |

The first admin is created on the server with the command above, and staff and kitchen logins on the
**Users** screen. To reset a forgotten admin password, run the same command again. For an extra
6-digit authenticator code on an account (optional), run:

```powershell
node --env-file-if-exists=.env scripts/create-staff.js admin admin --2fa
```

**Upgrading from the four-role version:** when the new version first opens an existing database, owners
become admin, cashiers become staff, and **manager logins are deleted** (noted in the `audit` table;
their past orders and bills are kept). Everyone logs in again. Run `npm run backup` first.

## Passwords and recovery

Passwords are stored as salted scrypt hashes (`scrypt$32768$8$3$salt$key`), never as text.
No email addresses are stored, so there is no email reset.

| Situation | What to do |
| --- | --- |
| Change your own password | **Account** tab. Other devices are logged out |
| Staff or kitchen forgot theirs | Admin uses **Reset password** on the **Users** screen. The person then chooses their own |
| Admin forgot theirs | **Forgot your password?** on the login screen, with a recovery code |
| Admin has no recovery code | Run `npm run staff -- <name> admin` on the server |

The admin should create recovery codes on the **Account** tab on the first day and keep them
offline. Each works once, and also removes a lost authenticator code.

## Taking an order

1. On **New order**, tap the items (add-ons and a kitchen note are supported).
2. **Continue to payment** makes the order and shows its token and total.
3. Take the money, then tap **Cash** or **UPI**. For UPI, check the shop's app or soundbox first.
4. Confirm the payment. The order goes to **Kitchen**. Tap **Print KOT + bill** once and confirm the browser print dialog.
5. Call the token when the food is ready. At handover, open **Kitchen** and tap **Mark as delivered** once.

For an unpaid order, **Change order** lets you edit items. **Next customer** leaves the order under **Payments**.

**Limits:** at most 10 of the same item (whatever its add-ons) and at most 15 items in one order. They
are set in `shared/limits.js` and enforced by the server as well as the screen.

## Printing the KOT and bill together

| Printout | For | Shows |
| --- | --- | --- |
| **KOT** | Kitchen | KOT number, token, items, add-ons, note. No prices |
| **Bill** | Customer | Business details, token, items, charges, tax, total |

The print button sends one job to the selected printer. The KOT comes first and the bill starts
on a new page. Select 80 mm paper for the 72 mm print area, all pages and single-sided printing.
A thermal printer's cut setting determines whether it cuts between pages.

Use **Kitchen** to print the pair again or **Bills** for just the customer bill. A repeat copy is
marked DUPLICATE. The POS counts print requests because browsers cannot confirm paper output.
KOT numbers start at 1 each day. If the admin cancels a paid order, the kitchen can receive a
separate KOT marked CANCELLED.

## Order lists

- Every list shows the **newest order first**, and all logins see the same lists.
- Paid orders stay in **Kitchen** until handover. **Delivered** shows the handover time.
- Screens show only the **last 24 hours**. Older orders stay in the database, so sales and bills still include them.

## Bills, tax and extra charges

When payment is confirmed a **bill** is made. It shows
the business details, the token number, items, any extra charges, tax and the total. Bills are saved as
JSON in the database (table `bills`), so they never change if prices or tax change later. Today's
bills are on the **Bills** tab, where a lost one can be printed again (marked DUPLICATE).

The admin sets the following on the **Billing** tab:

- The tax name and rate (5% to start) and whether to print it as CGST and SGST halves.
- Extra charges, such as packaging: a fixed amount per order or a percent of the food, each with
  an on/off switch and a "taxed" switch.
- The business details on the receipt: name, address, phone, GSTIN, FSSAI number and a footer.

Charges and tax are shown on the order screen. Changing the settings
affects new orders only.

## Clear test sales before opening

An admin can open **Sales → Reset test data**. Check the dates, token numbers and amounts.
Select only practice orders. The list covers all dates, oldest first, regardless of the Sales
filter. Each page holds up to 100 orders. Confirm one page at a time with `RESET` and the
current admin password. Opening the screen or updating the app never clears orders.

This archives the selected orders from staff queues, bills, sales, Hot counts and spreadsheet
downloads. It does not issue refunds, reuse numbers, change the menu, settings or logins,
or erase receipts. Previously downloaded files and original spreadsheets on disk stay intact.
To bring the last group back, choose **Restore test data**, review it, type `RESTORE` and
confirm with the admin password. Repeat to undo earlier groups, newest first.

## Last week's sales, Hot and New

The server counts what each dish sold in the last 7 days (paid orders only). On the New order screen, the
best sellers of each category move to the top and carry a **🔥 Hot** badge. The staff **Menu** tab shows
each dish's sales and can order dishes by most sold.

| Setting (Menu tab, "Hot items and New badge rules") | Starts at |
| --- | --- |
| Count the last (days) | 7 |
| Hot after at least (sold) | 3 |
| Hot dishes per category | 3 |
| New badge lasts (days) | 14 |

A dish that is out of stock is never Hot. The admin can switch Hot off.

**New badge:** when adding a dish, "Show as New" is optional (ticked by default, with a number of days).
The badge removes itself when the days are over. **Mark as New** and **Clear New** on a dish work at any time.

## Automation

| What | How it works | Where to change it |
| --- | --- | --- |
| Opening hours | Decide when the day's report is saved (default 11:00 to 22:30, India time). Orders can be taken at any time | **Hours** tab |
| Morning stock reset | Out-of-stock dishes become available at 06:00. Removed dishes stay removed | **Hours** tab |
| Reports | An Excel file for the day is saved 30 minutes after closing, plus week and 2-week files on Sundays and a month file on the last day | **Sales** tab; files are in `data/reports` |

The server must be running for these. After a stop it catches up on the stock reset and on
reports for the last 31 days. Reports are built from the order tables, so there is no second
database.

## Local trial

For a local trial with test data and test logins (written to `data/dev-logins.txt`), create
`data/dev.env` with `DB_PATH=data/dev.db`, then:

```powershell
node --env-file=data/dev.env scripts/dev-logins.js
node --env-file=data/dev.env server/index.js
```

## Other commands

| Command | What it does |
| --- | --- |
| `npm test` | Security, order-flow and automation tests |
| `npm run backup` | Copies the database to `backups/` |
| `npm run staff -- <name> <role>` | Creates a login or resets its password, from the server |
| `npm run menu` | Replaces the database menu with `server/menu-seed.json`, after a backup |

The menu in `server/menu-seed.json` (the takeaway menu) is loaded into an empty database. After
that, change dishes and prices on the staff **Menu** screen. To reload the whole file, stop the
server and run `npm run menu`; this overwrites prices and stock changed on screen.

## Layout

```
server/     API, database, security (app.js has all routes)
client/     React screens (Staff.jsx, Counter.jsx, Print.jsx)
scripts/    staff logins, backup, menu loading
shared/     price rules and order limits, used by both
test/       API tests
```

## Before going live

- Host with Node, a persistent disk and HTTPS. Run one instance only.
- Set `NODE_ENV=production`, `PUBLIC_ORIGIN=https://pos.99express.com` and `TRUST_PROXY`. Set the tax rate on the Billing tab.
- Create the admin login, then add staff on the Users screen. Do not copy `data/dev.db` to the server.
- Use one test order to check both slips on the counter printer.
- Schedule `npm run backup` and keep copies off the server.
