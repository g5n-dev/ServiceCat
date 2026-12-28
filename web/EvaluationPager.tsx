import { ChevronLeft, ChevronRight, CornerDownLeft } from 'lucide-react'
import { useT } from './i18n'

export const evaluationPageSize = 20

export function EvaluationPager({
  count,
  page,
  move,
}: {
  count: number
  page: number
  move: (page: number, focusFirst: boolean) => void
}) {
  const tr = useT()
  const pages = Math.ceil(count / evaluationPageSize)
  if (pages < 2) return null
  return (
    <nav aria-label={tr('测试用例分页')} className="op-evaluation-pager between">
      <span role="status">
        {(page - 1) * evaluationPageSize + 1}–{Math.min(count, page * evaluationPageSize)} / {count}
      </span>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault()
          move(Number(new FormData(event.currentTarget).get('page')), true)
        }}
      >
        <button
          type="button"
          className="icon-btn"
          disabled={page === 1}
          aria-label={tr('上一页')}
          onClick={() => move(page - 1, page === 2)}
        >
          <ChevronLeft size={17} />
        </button>
        <input
          type="number"
          required
          name="page"
          key={page}
          min={1}
          max={pages}
          defaultValue={page}
          aria-label={tr('用例页码')}
        />
        <span>/ {pages}</span>
        <button className="icon-btn" type="submit" aria-label={tr('跳转至该页')} title={tr('跳转至该页')}>
          <CornerDownLeft size={15} />
        </button>
        <button
          type="button"
          className="icon-btn"
          disabled={page === pages}
          aria-label={tr('下一页')}
          onClick={() => move(page + 1, page + 1 === pages)}
        >
          <ChevronRight size={17} />
        </button>
      </form>
    </nav>
  )
}
