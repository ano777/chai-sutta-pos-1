import { useEffect, useRef, useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import { rupees } from './lib.js'

/** Keep the 15:8 mascot artwork in proportion on the login screen and in navigation. */
export function Brand({ full = false }) {
  return full
    ? <img className="brand full" src="/img/logo-full.png?v=mascot" alt="99 Xpress" width="300" height="160" />
    : <img className="brand" src="/img/logo-wide.png?v=mascot" alt="99 Xpress" width="165" height="88" />
}

export function Sheet({ label, wide = false, onClose, children }) {
  const ref = useRef(null)
  useEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} className={wide ? 'wide' : undefined} aria-label={label} onCancel={e => { e.preventDefault(); onClose() }}
      onClick={event => event.target === event.currentTarget && onClose()}>
      <div className="sheet">{children}</div>
    </dialog>
  )
}

/** `full` is the reason no more can be added, or ''. */
export function Quantity({ name, qty, full, onChange }) {
  return <div className="stepper">
    <button aria-label={`One less ${name}`} onClick={() => onChange(-1)}><Minus size={18} /></button>
    <span aria-live="polite">{qty}</span>
    <button aria-label={`One more ${name}`} disabled={!!full} title={full || undefined} onClick={() => onChange(1)}><Plus size={18} /></button>
  </div>
}

export function Confirm({ ask, onClose }) {
  if (!ask) return null
  return (
    <Sheet label={ask.title} onClose={onClose}>
      <h3>{ask.title}</h3>
      {ask.text && <p className="confirm-text">{ask.text}</p>}
      <div className="sheet-actions">
        <button className="btn" onClick={onClose}>Go back</button>
        <button className={`btn ${ask.danger ? 'danger' : 'sun'}`} onClick={() => { onClose(); ask.onYes() }}>{ask.yes}</button>
      </div>
    </Sheet>
  )
}

/** Re-renders on a timer so "3 min ago" stays right. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(timer)
  }, [every])
  return now
}

export const VegMark = ({ veg }) => (
  <span className={`vmark ${veg ? 'veg' : 'nonveg'}`} role="img" aria-label={veg ? 'Vegetarian' : 'Non-vegetarian'} />
)

/** Pick add-ons for a dish that has them. */
export function AddonPicker({ dish, addons, onAdd, onClose }) {
  const [chosen, setChosen] = useState([])
  const extra = addons.filter(a => chosen.includes(a.id)).reduce((sum, a) => sum + a.pricePaise, 0)
  return (
    <Sheet label={`Add-ons for ${dish.name}`} onClose={onClose}>
      <p className="hand">Optional extras</p>
      <h3>{dish.name}</h3>
      {addons.map(a => (
        <label key={a.id} className={`choice ${chosen.includes(a.id) ? 'on' : ''}`}>
          <input type="checkbox" checked={chosen.includes(a.id)}
            onChange={e => setChosen(c => e.target.checked ? [...c, a.id] : c.filter(id => id !== a.id))} />
          {a.name} <span>{a.pricePaise > 0 ? `+${rupees(a.pricePaise)}` : 'Free'}</span>
        </label>
      ))}
      <div className="sheet-actions">
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn sun" onClick={() => onAdd(chosen)}>Add · {rupees(dish.pricePaise + extra)}</button>
      </div>
    </Sheet>
  )
}
