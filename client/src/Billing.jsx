// Billing screens: the list of today's bills, and the tax and charges settings for the admin.
import { useEffect, useState } from 'react'
import { priceOrder } from '../../shared/pricing.js'
import { api, rupees } from './lib.js'
import { METHOD, percent } from './Print.jsx'

/** Today's bills, so a lost one can be printed again. */
export function Bills({ onError, onPrint }) {
  const [list, setList] = useState(null)
  useEffect(() => {
    const load = () => api('/staff/bills').then(setList, onError)
    load()
    const timer = setInterval(load, 20_000)
    return () => clearInterval(timer)
  }, [])
  if (!list) return <div className="empty"><p className="hand">fetching the bills…</p></div>
  if (!list.bills.length) return <div className="empty"><p className="hand">no bills yet today</p></div>
  return (
    <section className="paper admin-section bills">
      <h3 className="label">Bills for {list.day.split('-').reverse().join('-')}</h3>
      <ul>
        {list.bills.map(b => (
          <li key={b.id} className="admin-dish">
            <span className="dish-name">#{b.billNo} · Token {b.token}{b.status === 'cancelled' && <small className="role"> cancelled</small>}</span>
            <span>{rupees(b.totalPaise)} · {METHOD[b.method]}</span>
            <button className="btn small" onClick={() => onPrint(b.id)}>{b.printed ? `Print again (${b.printed})` : 'Print'}</button>
          </li>
        ))}
      </ul>
    </section>
  )
}

const BLANK_CHARGE = () => ({ id: '', name: '', kind: 'fixed', value: 10, taxable: true, enabled: true })

/** Tax rate, extra charges and the details printed on every receipt. */
export function BillingSettings({ onError }) {
  const [form, setForm] = useState(null)
  const [message, setMessage] = useState('')
  const [problem, setProblem] = useState('')
  useEffect(() => { api('/staff/billing').then(setForm, onError) }, [])
  if (!form) return <div className="empty"><p className="hand">opening the books…</p></div>

  const set = change => setForm(f => ({ ...f, ...change }))
  const setBusiness = change => setForm(f => ({ ...f, business: { ...f.business, ...change } }))
  const setCharge = (i, change) => setForm(f => ({ ...f, charges: f.charges.map((c, n) => n === i ? { ...c, ...change } : c) }))
  const example = priceOrder(10000, { taxPercent: Number(form.taxPercent) || 0, charges: form.charges.map(c => ({ ...c, value: Number(c.value) || 0 })) })

  async function save(event) {
    event.preventDefault()
    setMessage('')
    setProblem('')
    const body = { ...form, taxPercent: Number(form.taxPercent), charges: form.charges.map(c => ({ ...c, value: Number(c.value) })) }
    try {
      await api('/staff/billing', { method: 'PUT', body })
      setMessage('Saved. New orders use these figures; orders already placed keep theirs.')
      setForm(await api('/staff/billing'))
    } catch (err) {
      if (err.status === 401) onError(err)
      else setProblem(err.message)
    }
  }

  return (
    <form className="menu-admin" onSubmit={save}>
      {message && <p className="notice" role="status">{message}</p>}
      {problem && <p className="alert" role="alert">{problem}</p>}

      <section className="paper admin-section">
        <h3 className="label">Tax</h3>
        <div className="fields">
          <label>Name <input value={form.taxName} maxLength={12} required onChange={e => set({ taxName: e.target.value })} /></label>
          <label>Rate % <input type="number" min="0" max="50" step="0.01" value={form.taxPercent} required onChange={e => set({ taxPercent: e.target.value })} /></label>
        </div>
        <label className="check"><input type="checkbox" checked={form.splitGst} onChange={e => set({ splitGst: e.target.checked })} /> Print as CGST and SGST halves</label>
        <p className="section-note">Added on top of menu prices. Ask your accountant which rate and wording apply.</p>
      </section>

      <section className="paper admin-section">
        <h3 className="label">Extra charges</h3>
        {form.charges.length === 0 && <p className="section-note">None. Add one for packaging, service or delivery.</p>}
        <ul>
          {form.charges.map((c, i) => (
            <li key={i} className="charge-row">
              <input aria-label="Charge name" placeholder="Packaging" value={c.name} maxLength={40} required onChange={e => setCharge(i, { name: e.target.value })} />
              <select aria-label="Charge type" value={c.kind} onChange={e => setCharge(i, { kind: e.target.value })}>
                <option value="fixed">₹ per order</option>
                <option value="percent">% of food</option>
              </select>
              <input aria-label="Charge amount" type="number" min="0.01" step="0.01" value={c.value} required onChange={e => setCharge(i, { value: e.target.value })} />
              <label className="check"><input type="checkbox" checked={c.taxable} onChange={e => setCharge(i, { taxable: e.target.checked })} /> Taxed</label>
              <label className="check"><input type="checkbox" checked={c.enabled} onChange={e => setCharge(i, { enabled: e.target.checked })} /> On</label>
              <button type="button" className="link" onClick={() => set({ charges: form.charges.filter((_, n) => n !== i) })}>Remove</button>
            </li>
          ))}
        </ul>
        <button type="button" className="btn small" disabled={form.charges.length >= 10} onClick={() => set({ charges: [...form.charges, BLANK_CHARGE()] })}>+ Add a charge</button>
      </section>

      <section className="paper admin-section">
        <h3 className="label">Example: ₹100 of food</h3>
        <dl className="bill">
          <div><dt>Food</dt><dd>{rupees(example.subtotalPaise)}</dd></div>
          {example.charges.map((c, i) => <div key={i}><dt>{c.name || 'Charge'}</dt><dd>{rupees(c.amountPaise)}</dd></div>)}
          {example.taxPaise > 0 && <div><dt>{form.taxName} {percent(Number(form.taxPercent))}</dt><dd>{rupees(example.taxPaise)}</dd></div>}
          <div className="grand"><dt>Customer pays</dt><dd>{rupees(example.totalPaise)}</dd></div>
        </dl>
      </section>

      <section className="paper admin-section">
        <h3 className="label">Printed on the receipt</h3>
        <div className="fields stack">
          <label>Business name <input value={form.business.name} maxLength={60} required onChange={e => setBusiness({ name: e.target.value })} /></label>
          <label>Address <input value={form.business.address} maxLength={160} onChange={e => setBusiness({ address: e.target.value })} /></label>
          <label>Phone <input value={form.business.phone} maxLength={30} onChange={e => setBusiness({ phone: e.target.value })} /></label>
          <label>GSTIN <input value={form.business.gstin} maxLength={15} placeholder="15 letters and numbers" onChange={e => setBusiness({ gstin: e.target.value.toUpperCase() })} /></label>
          <label>FSSAI number <input value={form.business.fssai} maxLength={14} inputMode="numeric" placeholder="14 digits" onChange={e => setBusiness({ fssai: e.target.value })} /></label>
          <label>Footer message <input value={form.business.footer} maxLength={100} onChange={e => setBusiness({ footer: e.target.value })} /></label>
        </div>
        <p className="section-note">Empty lines are left off. With a GSTIN the receipt is headed TAX INVOICE.</p>
      </section>

      <button className="btn sun wide">Save billing settings</button>
    </form>
  )
}
