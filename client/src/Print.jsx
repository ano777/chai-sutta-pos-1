// The two printouts: the kitchen order ticket (KOT) for the kitchen printer and the bill for the
// customer printer. Each is its own print job, so each can go to a different printer: choose it
// in the browser's print window, or set it as the default printer of the device that prints it.
import { useEffect, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { api, rupees } from './lib.js'
import { Sheet } from './ui.jsx'

export const METHOD = { upi: 'UPI', cash: 'Cash', card: 'Card' }
export const percent = value => `${+value.toFixed(2)}%`
const date = (day, time) => `${day.split('-').reverse().join('-')} ${time}`

/** What to cook, in large type and without prices. */
function Kot({ data: { kot, printed, status } }) {
  return (
    <div className="receipt kot">
      <p className="r-center r-title">KITCHEN ORDER · TAKEAWAY</p>
      {status === 'cancelled' && <p className="r-center r-big">*** CANCELLED ***</p>}
      {printed > 0 && <p className="r-center r-title">(DUPLICATE)</p>}
      <p className="r-token">KOT {kot.number}</p>
      <p className="r-center r-big">Token {kot.token}</p>
      <div className="r-row"><span>{date(kot.date, kot.time)}</span><span>{kot.orderRef}</span></div>
      <div className="r-row"><span>Taken by</span><span>{kot.takenBy}</span></div>
      <hr />
      <ul>
        {kot.items.map((i, n) => (
          <li key={n}><b>{i.qty} ×</b><span>{i.name}{i.addons.map(a => <small key={a}>+ {a}</small>)}</span></li>
        ))}
      </ul>
      {kot.note && <><hr /><p className="kot-note">Note: {kot.note}</p></>}
      <hr />
      <div className="r-row r-total"><span>Items</span><span>{kot.items.reduce((sum, i) => sum + i.qty, 0)}</span></div>
    </div>
  )
}

/** The customer's bill. */
function Receipt({ data: { bill, printed } }) {
  const b = bill.business
  return (
    <div className="receipt">
      <p className="r-center r-big">{b.name}</p>
      {b.address && <p className="r-center">{b.address}</p>}
      {b.phone && <p className="r-center">Phone: {b.phone}</p>}
      {b.gstin && <p className="r-center">GSTIN: {b.gstin}</p>}
      {b.fssai && <p className="r-center">FSSAI: {b.fssai}</p>}
      <hr />
      <p className="r-center r-title">{b.gstin ? 'TAX INVOICE' : 'BILL'}{printed > 0 ? ' (DUPLICATE)' : ''}</p>
      <p className="r-token">TOKEN {bill.token}</p>
      <p className="r-center">Takeaway</p>
      <div className="r-row"><span>Bill no</span><span>{bill.billNo}</span></div>
      <div className="r-row"><span>Date</span><span>{date(bill.date, bill.time)}</span></div>
      <div className="r-row"><span>Order</span><span>{bill.orderRef}</span></div>
      <hr />
      <table>
        <thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead>
        <tbody>
          {bill.items.map((i, n) => (
            <tr key={n}>
              <td>{i.name}{i.addons.length > 0 && <small>{i.addons.join(', ')}</small>}</td>
              <td>{i.qty}</td>
              <td>{rupees(i.unitPaise)}</td>
              <td>{rupees(i.amountPaise)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <hr />
      <div className="r-row"><span>Subtotal</span><span>{rupees(bill.subtotalPaise)}</span></div>
      {bill.charges.map(c => <div key={c.name} className="r-row"><span>{c.name}</span><span>{rupees(c.amountPaise)}</span></div>)}
      {bill.taxLines.map(t => <div key={t.name} className="r-row"><span>{t.name} {percent(t.percent)}</span><span>{rupees(t.paise)}</span></div>)}
      <hr />
      <div className="r-row r-total"><span>TOTAL</span><span>{rupees(bill.totalPaise)}</span></div>
      <div className="r-row"><span>Paid by</span><span>{METHOD[bill.paidMethod]}</span></div>
      <hr />
      {b.footer && <p className="r-center">{b.footer}</p>}
    </div>
  )
}

const JOBS = {
  kot: { title: 'Kitchen printer', name: 'KOT', View: Kot },
  bill: { title: 'Customer printer', name: 'bill', View: Receipt },
}

/** Shows one or both printouts of a paid order. One printed before is marked as a duplicate. */
export function PrintSheet({ orderId, jobs, onClose, onError }) {
  const [data, setData] = useState(null)
  const [page, setPage] = useState(null) // the printout as it was when Print was tapped
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    Promise.all(jobs.map(job => api(`/staff/orders/${orderId}/${job}`)))
      .then(all => setData(Object.fromEntries(jobs.map((job, i) => [job, all[i]]))), err => { onError(err); onClose() })
  }, [orderId])
  useEffect(() => () => document.body.classList.remove('printing-receipt'), [])

  async function print(job) {
    setBusy(true)
    // The page must hold this job, and only this one, before printing. It stays there until the
    // sheet closes, because phones and tablets carry on before they have read the page.
    flushSync(() => setPage({ job, data: data[job] }))
    document.body.classList.add('printing-receipt') // hides everything else on paper
    window.print()
    try {
      const { copy } = await api(`/staff/orders/${orderId}/${job}/printed`, { method: 'POST' })
      setData(d => ({ ...d, [job]: { ...d[job], printed: copy } }))
    } catch (err) {
      onError(err)
    }
    setBusy(false)
  }

  const Page = page && JOBS[page.job].View
  return (
    <Sheet label="Print" wide={jobs.length > 1} onClose={onClose}>
      {!data ? <p className="center">Getting the printout…</p> : <>
        <h3>Token {(data.kot?.kot ?? data.bill.bill).token}</h3>
        {data[jobs[0]].status === 'cancelled' && <p className="alert" role="alert">This order was cancelled after payment.</p>}
        <div className="print-jobs">
          {jobs.map(job => {
            const { title, name, View } = JOBS[job]
            return (
              <section key={job} aria-label={title}>
                <h4>{title}</h4>
                <div className="receipt-preview"><View data={data[job]} /></div>
                <button className="btn sun wide" disabled={busy} onClick={() => print(job)}>
                  {data[job].printed > 0 ? `Print ${name} again` : `Print ${name}`}
                </button>
              </section>
            )
          })}
        </div>
        {Page && createPortal(<div className="receipt-print"><Page data={page.data} /></div>, document.body)}
        <div className="sheet-actions"><button className="btn" onClick={onClose}>Close</button></div>
      </>}
    </Sheet>
  )
}
