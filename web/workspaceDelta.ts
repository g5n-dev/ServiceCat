type Keyed = { id: string }

// Preserve sort order for changed records and prepend new records newest
// first. Reuse unchanged objects so downstream selectors stay memoized.
export function mergeRows<T extends Keyed>(rows: T[] = [], changes: T[] = []) {
  if (!changes.length) return rows
  const updates = new Map(changes.map((row) => [row.id, row]))
  const next = rows.map((row) => {
    const fresh = updates.get(row.id)
    if (!fresh) return row
    updates.delete(row.id)
    return fresh
  })
  if (!updates.size) return next
  return Array.from(updates.values()).reverse().concat(next)
}

// Deltas may overlap the previously delivered tail. Ignore duplicate IDs
// within the same batch as well. A session-only patch must not copy the
// 3,000-row history or invalidate every event-based dashboard selector.
export function appendEvents<T extends Keyed>(rows: T[] = [], changes: T[] = []) {
  if (!changes.length) return rows
  const seen = new Set<string>()
  for (let i = Math.max(rows.length - changes.length, 0); i < rows.length; i++) seen.add(rows[i].id)
  const added = changes.filter((event) => {
    if (seen.has(event.id)) return false
    seen.add(event.id)
    return true
  })
  if (!added.length) return rows
  if (added.length >= 3000) return added.slice(-3000)
  const start = Math.max(0, rows.length + added.length - 3000)
  return (start ? rows.slice(start) : rows).concat(added)
}
