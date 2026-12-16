import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport, RunInfo, Sample } from '../evidence.ts'
import type { RuleVersion } from '../evidenceRules.ts'
import { endNavigation, seedVisitState, startNavigation, updateVisitState, visit } from '../web/navigation.ts'
import {
  pinEvidenceRuns,
  resolveRuleReturn,
  resolveTurnAnchor,
  turnAnchor,
  type RuleReturn,
} from '../web/evidenceReturn.ts'

function run(id: string): RunInfo {
  return { id, run: id + '版', revision: 'rev-' + id, at: 1, count: 2, sources: ['studio'] }
}

function sample(id: string): Sample {
  return {
    id,
    local: 'turn-' + id,
    sources: ['studio'],
    data: { sessionId: 'sid', turnId: 'turn-' + id, sampleId: '相同的外部编号', userText: '不应缓存的原话' },
  }
}

function report(): EvidenceReport {
  return {
    run: run('A'),
    other: run('B'),
    a: [sample('A1'), sample('A2')],
    b: [sample('B1'), sample('B2')],
    matches: [{ a: 'A1', b: 'B1', reason: '人工确认' }],
    advice: [],
    metrics: [],
  }
}

const version: RuleVersion = {
  id: 'version-1',
  seq: 1,
  at: 1,
  author: 'operator',
  note: '',
  gates: [],
  checks: [{ id: 'check', name: '承接', type: 'includes', value: '为您核对' }],
}

function point(r: EvidenceReport, side: 'a' | 'b', i = 0): RuleReturn {
  return {
    anchor: turnAnchor(r, side, r[side][i])!,
    version: version.id,
    index: 0,
    query: '',
    filter: 'all',
    tagFilter: 'all',
    scope: 'both',
    position: i,
  }
}

test('回跳只存内部定位信息，返回按对应侧新读到的样本和配对定位，不按数组位置', () => {
  const old = report()
  assert.deepEqual(pinEvidenceRuns(old), { run: 'A版', other: 'B版' })
  for (const side of ['a', 'b'] as const) {
    const saved = point(old, side)
    assert.doesNotMatch(JSON.stringify(saved), /不应缓存的原话|相同的外部编号|sessionId|sources/)
    const next = report()
    next[side].reverse()
    const restored = resolveRuleReturn(next, version, saved)!
    assert.equal(restored.target.key, 'A1')
    assert.equal(restored.target.side, side.toUpperCase())
    assert.equal(restored.target.sample, next[side][1])
  }
  const solo = { ...old, b: [], matches: [], other: undefined }
  assert.deepEqual(pinEvidenceRuns(solo), { run: 'A版', other: '' })
  assert.equal(turnAnchor(solo, 'b', old.b[0]), undefined)
  assert.equal(resolveRuleReturn(solo, version, point(solo, 'a'))?.target.key, 'A1')
  assert.equal(resolveRuleReturn(old, version, point(old, 'b', 1))?.target.key, 'B2')
})

test('同名重建、任一侧修订改变、交换或移除一侧、规则换版及无效规则序号都不复用旧位置', () => {
  const r = report(),
    saved = point(r, 'b')
  for (const next of [
    { ...r, run: { ...r.run, id: 'new' } },
    { ...r, run: { ...r.run, revision: 'changed' } },
    { ...r, other: { ...r.other!, id: 'another' } },
    { ...r, other: { ...r.other!, revision: 'edited' } },
    { ...r, run: r.other!, other: r.run },
    { ...r, other: undefined },
  ])
    assert.equal(resolveRuleReturn(next, version, saved), undefined)
  for (const index of [-1, 0.5, 1, NaN])
    assert.equal(resolveRuleReturn(r, version, { ...saved, index }), undefined)
  assert.equal(resolveRuleReturn(r, { ...version, id: 'v2' }, saved), undefined)
  assert.equal(resolveRuleReturn(r, undefined, saved), undefined)
  assert.equal(resolveRuleReturn(r, { ...version, checks: undefined }, saved), undefined)
})

test('原轮身份和来源必须再次成立，导入数据冒用相同轮次编号无效', () => {
  const r = report()
  const saved = point(r, 'a')
  for (const change of [{ local: undefined }, { sources: ['csv'] }, { data: {} }]) {
    const item = { ...r.a[0], ...change }
    assert.equal(turnAnchor(r, 'a', item), undefined)
    assert.equal(resolveTurnAnchor({ ...r, a: [item] }, saved.anchor), undefined)
  }
  const swapped = { ...sample('other-turn'), id: 'A1' }
  assert.equal(resolveTurnAnchor({ ...r, a: [swapped] }, saved.anchor), undefined)
  assert.equal(resolveTurnAnchor({ ...r, a: [] }, saved.anchor), undefined)
  assert.equal(resolveTurnAnchor({ ...r, b: [] }, saved.anchor), undefined)
})

test('批次版本不变时仍能识别解绑、换绑和新增关联，其他样本独立配对不打断返回', () => {
  const r = report()
  const pair = (a: string, b: string) => ({ a, b, reason: '人工确认' })
  for (const side of ['a', 'b'] as const) {
    const saved = point(r, side).anchor
    assert.equal(resolveTurnAnchor({ ...r, matches: [] }, saved), undefined)
    const matches = [pair('A1', 'B2'), pair('A2', 'B1')]
    assert.equal(resolveTurnAnchor({ ...r, matches }, saved), undefined)
    assert.equal(resolveTurnAnchor({ ...r, matches }, point(r, side, 1).anchor), undefined)
    assert.equal(resolveTurnAnchor({ ...r, matches: [...r.matches, pair('A2', 'B2')] }, saved), r[side][0])
  }
})

test('模拟同一标签页更换租户、账号、角色或退出，旧访问记录不能取回待恢复的样本和检索条件', (t) => {
  const here = { pathname: '/t/first/studio', href: '/t/first/studio#evaluations?tab=evidence' }
  const stack = {
    state: null as unknown,
    replaceState(state: unknown) {
      this.state = structuredClone(state)
    },
  }
  for (const [name, value] of Object.entries({ location: here, history: stack })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const fields = ['ev.ruleReturn', 'ev.tagReturn']
  for (const reset of [
    () => {
      here.pathname = '/t/second/studio'
      here.href = here.pathname
      startNavigation('u1/admin')
    },
    () => startNavigation('u2/admin'),
    () => startNavigation('u1/operator'),
    () => endNavigation(),
  ]) {
    here.pathname = '/t/first/studio'
    here.href = here.pathname + '#evaluations?tab=evidence'
    startNavigation('u1/admin')
    const id = visit()!.key
    for (const field of fields) seedVisitState(field, { ...point(report(), 'b'), query: '敏感查询' })
    assert.doesNotMatch(JSON.stringify(stack.state), /敏感查询|ev\.ruleReturn|ev\.tagReturn|turn-B1/)
    const readable = () => {
      let count = 0
      for (const field of fields)
        updateVisitState<RuleReturn>(id, field, (data) => {
          assert.equal(data.query, '敏感查询')
          count++
          return data
        })
      return count
    }
    assert.equal(readable(), 2)
    reset()
    assert.equal(readable(), 0)
    endNavigation()
  }
})
