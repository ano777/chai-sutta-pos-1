// The counter sends the kitchen ticket and customer bill to one printer in one job.
// The Bills screen and cancelled kitchen tickets can still print a single document.
import { useEffect, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { Printer } from 'lucide-react'
import { api, rupees } from './lib.js'
import { Brand, Sheet } from './ui.jsx'

// Old bills keep their original payment method.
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
      <div className="receipt-heading">
        <Brand />
        <p className="r-center r-big">{b.name}</p>
      </div>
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
  kot: { title: 'Kitchen ticket', name: 'KOT', View: Kot },
  bill: { title: 'Customer bill', name: 'bill', View: Receipt },
}

export function PrintSheet({ orderId, jobs, onClose, onError }) {
  const [data, setData] = useState(null)
  const [snapshot, setSnapshot] = useState(null)
  const printArea = useRef(null)
  const [busy, setBusy] = useState(false)
  const both = jobs.length === 2
  const name = both ? 'KOT + bill' : JOBS[jobs[0]].name
  const path = `/staff/orders/${orderId}`

  useEffect(() => {
    let active = true
    Promise.all(jobs.map(job => api(`${path}/${job}`)))
      .then(all => {
        if (active) setData(Object.fromEntries(jobs.map((job, i) => [job, all[i]])))
      }, err => { if (active) { onError(err); onClose() } })
    return () => {
      active = false
      document.body.classList.remove('printing-receipt')
    }
  }, [path, jobs])

  async function print() {
    if (!data || busy) return
    setBusy(true)
    try {
      // Keep the original copy labels on paper even if the browser reads the page asynchronously.
      flushSync(() => setSnapshot(data))
      // Wait for the new print copy, even when the preview is already visible.
      // A missing image must never prevent the cashier from issuing a bill.
      const logo = printArea.current.querySelector('.receipt-heading img')
      if (logo) {
        const timeout = new Promise(resolve => setTimeout(resolve, 2000))
        await Promise.race([logo.decode?.().catch(() => {}), timeout])
        if (!logo.isConnected) return
        logo.hidden = !logo.naturalWidth
      }
      document.body.classList.add('printing-receipt')
      window.print()
      const counts = await api(`${path}/${both ? 'both' : jobs[0]}/printed`, { method: 'POST' })
      setData(Object.fromEntries(jobs.map(job => [
        job, { ...data[job], printed: both ? counts[job] : counts.copy },
      ])))
    } catch (err) {
      onError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet label="Print" wide={both} onClose={onClose}>
      {!data ? <p className="center">Getting the printout…</p> : <>
        <h3>Token {(data.kot?.kot ?? data.bill.bill).token}</h3>
        {data[jobs[0]].status === 'cancelled' && <p className="alert" role="alert">This order was cancelled after payment.</p>}
        <div className="print-actions">
          <button className="btn sun" disabled={busy} onClick={print}>
            <Printer size={20} />{jobs.every(job => data[job].printed > 0) ? 'Reprint' : 'Print'} {name}
          </button>
          <button className="btn" onClick={onClose}>Close</button>
        </div>
        <div className="print-jobs">
          {jobs.map(job => {
            const { title, View } = JOBS[job]
            return (
              <section key={job} aria-label={title}>
                <h4>{title}</h4>
                <div className="receipt-preview"><View data={data[job]} /></div>
              </section>
            )
          })}
        </div>
        {snapshot && createPortal(
          <div className="receipt-print" ref={printArea}>
            {jobs.map(job => {
              const View = JOBS[job].View
              return <View key={job} data={snapshot[job]} />
            })}
          </div>, document.body)}
      </>}
    </Sheet>
  )
}
