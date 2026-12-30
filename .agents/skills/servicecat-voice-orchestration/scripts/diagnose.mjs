#!/usr/bin/env node
// Local-only diagnosis. Never print file names, free text, or unknown fields.
import { readFileSync, statSync, writeFileSync } from 'node:fs'

const reasons = {
  waiting: '汇合未结束',
  bridged: '已选择接话',
  planner_first: '正式回答先到，已省略接话',
  no_signal: '未命中接话信号',
  skipped: '分类不可用，已跳过接话',
  changed: '配置或会话改变，已跳过接话',
  interrupted: '接话前被打断',
  planner_failed: '规划层未生成回答',
  save_failed: '回复保存失败',
}
const bypass = {
  control: '话轮控制或人工接管',
  safety: '安全或澄清策略优先',
  native: '端到端语音直接回答',
  sandbox: '沙盒或会话分支',
  business: '业务任务或混合回复',
  reads: '模型辅助只读查询',
  restricted: '本轮不满足双路条件',
  unavailable: '双路配置已变化或不可用',
}
const outcomes = {
  classified: '模型分类成功',
  local: '本地判断',
  failed: '分类请求失败',
  timeout: '分类超时',
  invalid: '分类返回无效',
  cancelled: '已取消分类',
}
const phases = { playing: '已开始', ended: '收到播完回执', interrupted: '播放被打断', failed: '播放失败' }
const states = {
  failed: '异常',
  warn: '需核对',
  pending: '处理中',
  stopped: '已打断',
  skipped: '已跳过',
  missing: '无记录',
  active: '已执行',
}
const nodes = {
  input: '接入',
  context: '上下文',
  reflex: '反射',
  planner: '规划',
  business: '业务',
  merge: '汇合',
  output: '语音输出',
}
const isMs = (n) => Number.isFinite(n) && n >= 0
const elapsed = (n) => (isMs(n) ? Math.round(n) + ' ms' : '无计时')
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const known = (dict, value) => typeof value === 'string' && Object.hasOwn(dict, value)
const speechTimes = [
  ['input', '识别耗时'],
  ['output', '接话合成耗时'],
  ['output', '回答合成耗时'],
  ['output', '回答首段合成耗时'],
  ['output', '合成耗时'],
]
function timing(data, node, label) {
  if (!Array.isArray(data.timings)) return
  return data.timings.find((row) => object(row) && row.node === node && row.label === label && isMs(row.ms))
    ?.ms
}

function valid(data) {
  if (!object(data) || data.format !== 'servicecat.voice-path.v1' || !object(data.states)) return false
  if (Object.keys(nodes).some((key) => !known(states, data.states[key]))) return false
  if (data.bypass !== undefined && !known(bypass, data.bypass)) return false
  const p = data.pair
  if (p !== undefined) {
    if (!object(p) || !known(reasons, p.merge) || (p.outcome !== undefined && !known(outcomes, p.outcome)))
      return false
    if (![p.mergeMs, p.reflexMs, p.plannerMs, p.plannerReadyMs].every((n) => n === undefined || isMs(n)))
      return false
    if (!['early', 'final'].includes(p.delivery) || !['local', 'skip'].includes(p.fallback)) return false
  }
  if (data.reports !== undefined && !object(data.reports)) return false
  for (const key of ['lead', 'reply']) {
    const r = data.reports?.[key]
    if (
      r !== undefined &&
      (!object(r) ||
        !known(phases, r.phase) ||
        ![r.startMs, r.endMs].every((n) => n === undefined || isMs(n)))
    )
      return false
  }
  const { lead, reply, gapMs } = data.reports ?? {}
  if (
    gapMs !== undefined &&
    (!isMs(gapMs) ||
      lead?.phase !== 'ended' ||
      !isMs(lead.endMs) ||
      !isMs(reply?.startMs) ||
      reply.startMs - lead.endMs !== gapMs)
  )
    return false
  return true
}

function diagnosisTitle(data) {
  return data.pair ? reasons[data.pair.merge] : '无双路记录'
}
function diagnosisLines(data) {
  const { pair: p, states: s, reports: r } = data
  const issues = Object.entries(nodes).flatMap(([id, name]) =>
    ['failed', 'warn', 'stopped', 'pending'].includes(s[id]) ? [name + ' ' + states[s[id]]] : [],
  )
  const lines = []
  if (!p && data.bypass) lines.push('绕过双路，' + bypass[data.bypass] + '。')
  if (issues.length) lines.push(issues.join('，'))
  if (p) {
    if (p.outcome) lines.push(outcomes[p.outcome] + '（' + elapsed(p.reflexMs) + '）')
    if (['timeout', 'invalid', 'failed'].includes(p.outcome))
      lines.push(
        p.fallback === 'local'
          ? '回退策略为本地判断，检查分类模型和超时配置。'
          : '回退策略为跳过接话，检查分类模型和超时配置。',
      )
    if (isMs(p.plannerReadyMs)) lines.push('正式回答可用 ' + elapsed(p.plannerReadyMs))
    if (p.merge === 'bridged') {
      lines.push(
        '汇合决策 ' +
          elapsed(p.mergeMs) +
          '，' +
          (p.delivery === 'early' ? '允许分段播报' : '合并后整句播报'),
      )
      if (isMs(p.plannerReadyMs) && isMs(p.mergeMs) && p.plannerReadyMs > p.mergeMs)
        lines.push('汇合决策早于正式回答 ' + elapsed(p.plannerReadyMs - p.mergeMs) + '，实际播放以回执为准。')
    }
  }
  for (const [node, label] of speechTimes) {
    const ms = timing(data, node, label)
    if (isMs(ms)) lines.push(label + ' ' + elapsed(ms))
  }
  for (const key of ['lead', 'reply']) {
    const receipt = r?.[key]
    if (receipt)
      lines.push(
        (key === 'lead' ? '接话' : '回答') +
          ' ' +
          phases[receipt.phase] +
          (isMs(receipt.startMs) ? '，开始 ' + elapsed(receipt.startMs) : '') +
          (receipt.phase === 'ended' && isMs(receipt.endMs) ? '，播完 ' + elapsed(receipt.endMs) : ''),
      )
  }
  if (isMs(r?.gapMs))
    lines.push('两段回执间隔 ' + elapsed(r.gapMs) + '，按服务端收到接话播完和回答开始回执计时。')
  if (s.output !== 'skipped' && r?.reply?.phase !== 'ended')
    lines.push('缺少回答播完回执，不能确认完整播放。')
  if (s.business === 'pending') lines.push('检查关联任务与审批，避免重复提交。')
  if (s.merge === 'failed') lines.push('检查回复提交和保存记录，已选接话不代表正式回答已提交。')
  if (s.planner === 'failed') lines.push('检查主模型、候选结果及兜底回复。')
  if (s.output === 'failed') lines.push('核对自动合成和播放失败事件，排除手动重听。')
  return lines
}
function summary(rows) {
  const metrics = []
  const lines = ['共 ' + rows.length + ' 份，双路 ' + rows.filter((row) => row.pair).length + ' 份。']
  const counts = new Map()
  for (const { pair } of rows) if (pair) counts.set(pair.merge, 1 + (counts.get(pair.merge) ?? 0))
  for (const [id, count] of counts) lines.push(reasons[id] + ' ' + count + ' 份')
  const profiles = new Set(
    rows.map(({ pair: p }) =>
      JSON.stringify(
        p && [
          p.classifier,
          p.trigger,
          p.delivery,
          p.fallback,
          p.delayMs,
          p.timeoutMs,
          p.historyLimit,
          p.enabled,
        ],
      ),
    ),
  )
  if (profiles.size > 1) lines.push('包含不同路径或配置，以下为合并统计。调参前请按相同条件分别比较。')
  for (const [label, get] of [
    ['分类结束', (row) => (row.pair?.outcome !== 'cancelled' ? row.pair?.reflexMs : undefined)],
    ['正式回答可用', (row) => row.pair?.plannerReadyMs],
    ...speechTimes.map(([node, label]) => [label, (row) => timing(row, node, label)]),
    ['接话开始回执', (row) => row.reports?.lead?.startMs],
    ['两段回执间隔', (row) => row.reports?.gapMs],
    ['回答开始回执', (row) => row.reports?.reply?.startMs],
    ['回答播完回执', (row) => (row.reports?.reply?.phase === 'ended' ? row.reports.reply.endMs : undefined)],
  ]) {
    const samples = rows
      .map(get)
      .filter(isMs)
      .sort((a, b) => a - b)
    if (samples.length) {
      const quantile = (q) => elapsed(samples[Math.ceil(q * samples.length) - 1])
      lines.push(label + '（n=' + samples.length + '）P50 ' + quantile(0.5) + '，P95 ' + quantile(0.95))
      metrics.push([label, samples.length, quantile(0.5), quantile(0.95)])
    }
  }
  return { text: lines.join('\n'), metrics, mixed: profiles.size > 1 }
}

// Only known names, fixed phrases and validated numbers reach the renderer.
// Do not serialize the source document or embed it as script data.
function record(data) {
  const { pair: p, reports: r } = data
  const bars = (items) => items.filter(([, value]) => isMs(value))
  return {
    title: data.bypass && !p ? bypass[data.bypass] : diagnosisTitle(data),
    detail: diagnosisLines(data),
    nodes: Object.entries(nodes).map(([id, name]) => {
      const state = data.states[id]
      return { name, state, label: states[state] }
    }),
    decision: bars([
      ['反射层判断', p?.reflexMs],
      ['正式回答可用', p?.plannerReadyMs],
      ['规划层结束', p?.plannerMs],
      ['汇合决策', p?.mergeMs],
    ]),
    receipts: bars([
      ['接话开始', r?.lead?.startMs],
      ['接话播完', r?.lead?.phase === 'ended' ? r.lead.endMs : undefined],
      ['两段回执间隔', r?.gapMs, r?.lead?.endMs],
      ['回答开始', r?.reply?.startMs],
      ['回答播完', r?.reply?.phase === 'ended' ? r.reply.endMs : undefined],
    ]),
    speech: bars(speechTimes.map(([node, label]) => [label, timing(data, node, label)])),
    status: r?.reply
      ? phases[r.reply.phase]
      : data.states.output === 'skipped'
        ? '跳过语音输出'
        : '无回答播放回执',
  }
}

const files = process.argv.slice(2)
const render = files[0] === '--html'
const output = render ? files.splice(0, 2)[1] : undefined
if (
  !files.length ||
  files.includes('--help') ||
  files.length > 200 ||
  (render && !/\.html$/i.test(output ?? ''))
) {
  console.log(
    '使用 node diagnose.mjs [--html 报告.html] 摘要.json [更多摘要.json …]，支持单轮和对比页，每次合计最多 200 份。',
  )
  if (!files.includes('--help')) process.exitCode = 2
} else {
  const rows = []
  for (const [index, file] of files.entries()) {
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > 65536) throw Error()
      const data = JSON.parse(readFileSync(file, 'utf8'))
      const reports = data?.format === 'servicecat.voice-path-set.v1' ? data.reports : [data]
      if (!Array.isArray(reports) || !reports.length || reports.length > 12 || !reports.every(valid))
        throw Error()
      if (rows.length + reports.length > 200) {
        console.error('合计超过 200 份，请分批诊断。')
        process.exitCode = 1
        break
      }
      for (const report of reports) {
        rows.push(report)
        console.log(
          ['第 ' + rows.length + ' 份　' + diagnosisTitle(report), ...diagnosisLines(report)].join('\n  '),
        )
      }
    } catch {
      console.error('第 ' + (index + 1) + ' 个文件无法读取或格式不符，请使用运行链路图导出的诊断摘要。')
      process.exitCode = 1
    }
  }
  const aggregate = summary(rows)
  if (rows.length > 1) console.log('\n' + aggregate.text)
  if (output && !process.exitCode) {
    try {
      const { renderReport } = await import('./report.mjs')
      const html = renderReport({
        records: rows.map(record),
        paired: rows.filter((row) => row.pair).length,
        bridged: rows.filter((row) => row.pair?.merge === 'bridged').length,
        completed: rows.filter((row) => row.reports?.reply?.phase === 'ended').length,
        metrics: aggregate.metrics,
        mixed: aggregate.mixed,
      })
      writeFileSync(output, html, { flag: 'wx', mode: 0o600 })
      console.log('已生成离线 HTML 报告。')
    } catch (error) {
      console.error(
        error.code === 'EEXIST'
          ? '报告已存在，请更换输出文件名。'
          : '无法生成报告，请检查输出目录和技能文件。',
      )
      process.exitCode = 1
    }
  }
}
