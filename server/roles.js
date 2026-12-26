// Who may do what. The server checks these; the screens only follow them.
//   admin    superuser: everything, including menu, billing, sales, logins and refunds
//   staff    takes orders and payments, prints the KOT and the bill, cooks, hands over
//   kitchen  the same screens and rights as staff; a separate name so records show who did what
export const ROLES = ['admin', 'staff', 'kitchen']
export const CREW = ['staff', 'kitchen'] // the ones the admin can create on the Users screen
