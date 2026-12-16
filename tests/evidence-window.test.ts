import assert from 'node:assert/strict'
import { test } from 'node:test'
import { caseWindow } from '../web/evidenceWindow.ts'

test('首屏只预览 20 条，小批次仍可一次展开至 50 条', () => {
  for (const total of [0, 1, 19, 20, 21, 30, 49, 50, 51, 2000, 4000]) {
    const preview = caseWindow(total)
    assert.equal(preview.start, 0)
    assert.equal(preview.end, Math.min(20, total))
    assert.equal(preview.page, undefined)
    assert.equal(caseWindow(total, 0).end, total <= 50 ? total : 30)
  }
})

test('成对和两侧未关联的满批结果逐页覆盖，无遗漏和重复', () => {
  for (const total of [51, 59, 60, 61, 2000, 4000]) {
    const { pages } = caseWindow(total)
    let cursor = 0
    for (let i = 0; i < pages; i++) {
      const { start, end } = caseWindow(total, i)
      assert.equal(start, cursor)
      assert.equal(end, Math.min(total, start + 30))
      cursor = end
    }
    assert.equal(cursor, total)
  }
})

test('按全量位置定位，首屏内保留预览，切页后复核保持所在页', () => {
  assert.equal(caseWindow(2000, undefined, 19).page, undefined)
  assert.equal(caseWindow(2000, 0, 19).page, 0)
  for (const total of [21, 50, 51, 2000, 4000]) {
    for (let i = 20; i < total; i++) {
      const window = caseWindow(total, undefined, i)
      assert.ok(window.start <= i && i < window.end)
      assert.deepEqual(window, caseWindow(total, 0, i))
      assert.deepEqual(window, caseWindow(total, window.page))
    }
  }
})

test('复核后结果收缩，页码夹到剩余结果的边界', () => {
  assert.equal(caseWindow(60, 2).page, 1)
  assert.equal(caseWindow(50, 1).page, 0)
  assert.equal(caseWindow(51, -1).page, 0)
  assert.equal(caseWindow(0, 0).end, 0)
})
