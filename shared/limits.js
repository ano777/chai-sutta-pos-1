// How much one order can hold. The server enforces this; the order screen uses the same
// rules to stop staff before the order is sent.
export const MAX_PER_ITEM = 10 // of one dish, whatever add-ons it has
export const MAX_PER_ORDER = 15 // items altogether

const total = lines => lines.reduce((sum, l) => sum + l.qty, 0)

/** The reason an order breaks the limits, or '' when it is fine. */
export function limitProblem(lines) {
  for (const { dishId } of lines) {
    if (total(lines.filter(l => l.dishId === dishId)) > MAX_PER_ITEM) return `At most ${MAX_PER_ITEM} of the same item in one order`
  }
  return total(lines) > MAX_PER_ORDER ? `At most ${MAX_PER_ORDER} items in one order` : ''
}

/** The reason one more of this dish cannot be added, or '' when it can. */
export const addProblem = (cart, dishId) => limitProblem([...cart, { dishId, qty: 1 }])
