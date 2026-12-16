// A case's position belongs to the full ordered result, independent of the
// small set of rows mounted in the dialog. The initial preview is 20 rows.
// A single "load more" can still reveal all results in small comparisons.
export function caseWindow(total: number, requested?: number, target = -1) {
  const size = total <= 50 ? 50 : 30
  const pages = Math.ceil(total / size)
  const preview = requested == null && target < 20
  const desired = target >= 0 ? Math.floor(target / size) : (requested ?? 0)
  const page = preview ? undefined : Math.max(0, Math.min(pages - 1, desired))
  const start = (page ?? 0) * size
  const end = Math.min(total, start + (preview ? 20 : size))
  return { page, pages, size, start, end }
}
