# Architecture

Takeaway POS for 99 express: who does what, how an order moves, and how the system is put together.

## Order flow

```mermaid
flowchart LR
  A["New order<br/>staff tap the items"] --> B["Token and total<br/>are shown"] --> C["Payment confirmed<br/>cash, card or UPI"]
  C --> K["KOT<br/>kitchen printer"] --> D["Cooked,<br/>Mark ready"] --> E["Token called,<br/>Mark as delivered"]
  C --> R["Bill<br/>customer printer"]
```

The app never sees the money. A person checks it before confirming.

## Order states

```mermaid
stateDiagram-v2
  direction TB
  [*] --> AwaitingPayment: order entered
  AwaitingPayment --> Cooking: payment confirmed, KOT and bill made
  Cooking --> Ready: marked ready
  Ready --> Collected: handed over
  Collected --> [*]
  AwaitingPayment --> Expired: unpaid for 15 minutes
  Expired --> Cooking: paid late, within 3 hours
  AwaitingPayment --> Cancelled: anyone
  Cooking --> Cancelled: admin only
  Ready --> Cancelled: admin only
```

## Roles

| Action | Staff | Kitchen | Admin |
| --- | :---: | :---: | :---: |
| Take an order, cancel an unpaid one | ✓ | ✓ | ✓ |
| Confirm payment | ✓ | ✓ | ✓ |
| Print the KOT and the bill | ✓ | ✓ | ✓ |
| Mark ready, mark delivered | ✓ | ✓ | ✓ |
| Change own password | ✓ | ✓ | ✓ |
| Cancel a paid order (no automatic refund) | | | ✓ |
| Menu, prices, stock, Hot and New rules | | | ✓ |
| Opening hours, tax, charges, receipt details | | | ✓ |
| Sales and spreadsheets | | | ✓ |
| Create and remove logins, reset passwords | | | ✓ |

## System

```mermaid
flowchart LR
  STAFF["Browser at the counter<br/>or in the kitchen"]
  P1["Kitchen printer"]
  P2["Customer printer"]
  subgraph SERVER["Node server (Express)"]
    API["API: checks the login<br/>on every action"]
    LIVE["Live updates"]
    JOBS["Automations:<br/>expiry, stock reset, reports"]
  end
  DB[("SQLite file")]
  FILES["Excel reports"]

  STAFF <--> API
  LIVE --> STAFF
  STAFF -- "KOT" --> P1
  STAFF -- "bill" --> P2
  API <--> DB
  JOBS --> DB
  JOBS --> FILES
```

| Part | Where in the code |
| --- | --- |
| Screens (React) | `client/src/` |
| Routes and security | `server/app.js`, `server/security.js`, `server/roles.js` |
| Orders, menu, users | `server/orders.js`, `server/menu.js`, `server/users.js` |
| KOTs, bills | `server/kots.js`, `server/bills.js`, `client/src/Print.jsx` |
| Prices and order limits | `shared/` |
| Hours, stock reset, reports | `server/schedule.js`, `server/reports.js` |
| Database schema | `server/db.js` |

See [HOW_TO_CREATE_USERS.MD](HOW_TO_CREATE_USERS.MD) to set up logins, and [README.md](README.md)
to run the app.
