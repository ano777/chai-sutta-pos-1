import { useEffect, useState } from 'react'
import { api, rupees } from './lib.js'
import { Sheet } from './ui.jsx'

const dates = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
})
const status = {
  awaiting_payment: 'Unpaid', cooking: 'Cooking', ready: 'In kitchen', collected: 'Delivered',
  expired: 'Expired', cancelled: 'Cancelled',
}
const count = n => `${n} order${n === 1 ? '' : 's'}`

export default function TestData({ ready, canRestore, onChange }) {
  const [action, setAction] = useState('')
  const [notice, setNotice] = useState('')
  function open(value) {
    setNotice('')
    setAction(value)
  }
  function done(result) {
    setNotice(`${action === 'reset' ? 'Archived' : 'Restored'} ${count(result.count)} · ${rupees(result.totalPaise)} in sales.`)
    setAction('')
    onChange()
  }
  return (
    <section className="paper test-tools">
      <h3 className="label">Test orders</h3>
      <p className="hint">Keep practice orders out of sales. You can restore them here.</p>
      <div className="row">
        <button className="btn" disabled={!ready} onClick={() => open('reset')}>Reset test data</button>
        {canRestore && <button className="btn" disabled={!ready} onClick={() => open('restore')}>Restore test data</button>}
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      {action && <Review action={action} onClose={() => setAction('')} onDone={done} />}
    </section>
  )
}

function Review({ action, onClose, onDone }) {
  const restore = action === 'restore'
  const title = restore ? 'Restore test data' : 'Reset test data'
  const word = action.toUpperCase()
  const [page, setPage] = useState(0)
  const [preview, setPreview] = useState(null)
  const [reviewing, setReviewing] = useState(false)
  const [ids, setIds] = useState([])
  const [current, setCurrent] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    api(`/staff/test-data?action=${action}&page=${page}`).then(
      data => active && setPreview(data), err => active && setError(err.message))
    return () => { active = false }
  }, [action, page])

  function select(next) {
    setIds(next)
    setConfirmation('')
    setCurrent('')
    setError('')
  }
  function turn(next) {
    select([])
    setPreview(null)
    setPage(next)
  }

  const orders = preview?.orders || []
  const selected = restore ? orders : orders.filter(o => ids.includes(o.id))
  const total = selected.reduce((sum, o) => sum + (o.paid && o.status !== 'cancelled' ? o.totalPaise : 0), 0)
  const active = selected.filter(o => ['awaiting_payment', 'cooking', 'ready'].includes(o.status)).length
  const valid = reviewing && selected.length > 0 && confirmation === word && current && !busy

  async function confirm(e) {
    e.preventDefault()
    if (!valid) return
    setBusy(true)
    setError('')
    try {
      const body = { action, page, ids, revision: preview.revision, confirmation, current }
      onDone(await api('/staff/test-data', { method: 'POST', body }))
    } catch (err) {
      setCurrent('')
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Sheet label={title} onClose={() => !busy && onClose()}>
      <h3>{title}</h3>
      <form onSubmit={confirm}>
        {!preview && !error && <p role="status">Loading orders…</p>}
        {preview && !orders.length && <p>No orders to reset.</p>}
        {!!orders.length && !reviewing && <>
          <p>{restore ? 'Bring back the orders from the last reset, including their bills and sales.'
            : 'Select only test orders. This list includes all dates, oldest first. Leave real sales unchecked.'}</p>
          {!restore && <div className="row">
            <button type="button" className="link" disabled={busy}
              onClick={() => select(ids.length === orders.length ? [] : orders.map(o => o.id))}>
              {ids.length === orders.length ? 'Clear selection' : `Select all ${orders.length} shown`}
            </button>
            {(page > 0 || preview.more) && <>
              <button className="link" type="button" disabled={busy || !!ids.length || !page} onClick={() => turn(page - 1)}>Previous</button>
              <button className="link" type="button" disabled={busy || !!ids.length || !preview.more} onClick={() => turn(page + 1)}>Next</button>
            </>}
          </div>}
          {!restore && !!ids.length && (page > 0 || preview.more) && <p className="hint">Confirm or clear this selection before changing pages.</p>}
          <div className="test-orders" key={page}>
            {orders.map(o => <label key={o.id}>
              {!restore && <input type="checkbox" checked={ids.includes(o.id)} disabled={busy}
                onChange={e => select(e.target.checked ? [...ids, o.id] : ids.filter(id => id !== o.id))} />}
              <span>Token #{o.token} · {o.paid && o.status === 'cancelled' ? 'Cancelled after payment' : status[o.status]}
                <small>{dates.format(o.createdAt)} IST</small>
              </span>
              <b>{rupees(o.totalPaise)}</b>
            </label>)}
          </div>
        </>}
        {!!orders.length && <>
          <div className="row test-total" aria-live="polite">
            <span>{count(selected.length)} selected · {rupees(total)} in sales</span>
            {reviewing && <button type="button" className="link" disabled={busy}
              onClick={() => { select(ids); setReviewing(false) }}>Review list</button>}
          </div>
          {reviewing && <>
            {!!active && <p className="alert">{count(active)} still open. Double-check your selection.</p>}
            <p>{restore ? 'This will restore the last group of test orders. New sales will stay in place.'
              : 'Selected orders will disappear from queues, bills and reports. You can restore them later. No payments will be refunded.'}</p>
            <div className="fields stack">
              <label>Type {word} to confirm
                <input autoComplete="off" spellCheck={false} disabled={busy} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
              </label>
              <label>Admin password
                <input type="password" autoComplete="current-password" disabled={busy} value={current} onChange={e => setCurrent(e.target.value)} />
              </label>
            </div>
          </>}
        </>}
        {error && <p className="alert" role="alert">{error}</p>}
        <div className="sheet-actions">
          <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
          {!!orders.length && !reviewing && <button className="btn green" type="button" disabled={!selected.length}
            onClick={() => setReviewing(true)}>Continue</button>}
          {reviewing && <button className={restore ? 'btn green' : 'btn danger'} type="submit" disabled={!valid}>
            {busy ? 'Saving…' : restore ? 'Restore orders' : 'Confirm reset'}
          </button>}
        </div>
      </form>
    </Sheet>
  )
}
