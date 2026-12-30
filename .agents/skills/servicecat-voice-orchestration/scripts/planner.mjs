#!/usr/bin/env node
// Standalone copy of the public v1 labels so an installed skill works offline.
// Render only known labels, fixed strings and bounded integers. Never echo raw fields.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
const plannerNodes = {
  goal: '目标理解',
  decompose: '任务拆解',
  strategy: '策略选择',
  execute: '工具执行',
  evaluate: '结果评估',
  replan: '动态重规划',
  merge: '回复汇合',
}
const plannerReasons = {
  accepted: '已核对用户目标与查询权限',
  manual: '独立试跑，不向客户发送消息',
  guarded: '此请求由原有业务流程或审批处理',
  denied: '此请求不在授权的只读范围内',
  disabled: '工具不可用或策略不允许查询',
  uncertain: '缺少明确的订单号或查询目标',
  changed: '配置或授权已变化，已停止查询',
  local: '根据本轮目标和已启用规则拆解',
  suggested: '已核对规划模型建议',
  rejected: '模型建议未通过校验，采用本地规则',
  unavailable: '模型暂不可用，采用本地规则',
  priority: '按工具优先级派发',
  mcts: '按树搜索结果派发',
  dispatched: '已提交只读任务',
  completed: '已取得任务回执',
  failed: '未取得有效任务回执',
  taskRejected: '任务未保存，本次查询未派发',
  empty: '缺少可验证的查询结果',
  verified: '结果已核实',
  review: '评估模型建议复核',
  noShipment: '没有在途信息，需复核订单状态',
  alternate: '追加同一订单的状态查询',
  pending: '调整次序，先处理剩余独立任务',
  exhausted: '没有其他已授权的查询路径',
  limit: '已达到本轮查询上限',
  replanLimit: '已达到重规划上限',
  merged: '已汇合全部核实结果',
  partial: '仅汇合已核实的部分结果',
  clarify: '建议补充查询信息',
  human: '建议转人工核实',
  timeout: '已达到本轮时间上限',
  cancelled: '本轮已打断，停止后续查询',
  recovered: '服务重启，未重复派发任务',
  saveFailed: '回复保存失败',
}
const plannerStates = {
  running: '运行中',
  completed: '已完成',
  partial: '部分完成',
  blocked: '未执行',
  cancelled: '已中断',
  failed: '未完成',
  bypassed: '沿用原流程',
}
const workerNames = {
  'order.query': '订单查询',
  'logistics.query': '物流查询',
  'knowledge.query': '知识检索',
}

const sources = { studio: '独立试跑', conversation: '真实对话' }
const statuses = {
  done: '已完成',
  running: '运行中',
  warning: '需关注',
  blocked: '已停止',
  cancelled: '已中断',
}
function check(condition) {
  if (!condition) throw Error('invalid')
}
function label(dict, key) {
  check(typeof key === 'string' && Object.hasOwn(dict, key))
  return dict[key]
}
function number(n, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(n) && n >= min && n <= max)
  return n
}
const elapsed = (n) => (n === undefined ? '无计时' : number(n) + ' ms')
function list(values, dict) {
  if (values === undefined) return ''
  check(Array.isArray(values) && values.length <= 12)
  return values.map((value) => label(dict, value)).join('、')
}
function summarize(report) {
  check(report?.schema === 'servicecat.planner-run.v1')
  const { steps, limit, parallel, replans } = report
  check(Array.isArray(steps) && steps.length > 0 && steps.length <= 48 && steps[0].node === 'goal')
  const title = [
    label(sources, report.source),
    'v' + number(report.version, 1),
    label(plannerStates, report.status),
    elapsed(report.duration),
  ].join(' · ')
  const strategy =
    label({ priority: '工具优先级', mcts: 'MCTS' }, report.strategy) +
    (report.strategy === 'mcts' ? ' × ' + number(report.iterations, 16, 128) : '')
  const checks = label({ receipt: '校验回执', crosscheck: '交叉核验' }, report.verification)
  let tasks = 0,
    feedback = 0,
    issues = 0
  const rows = steps.map((step, index) => {
    const name = label(plannerNodes, step.node)
    const status = label(statuses, step.status)
    const round = number(step.round, 0, 6)
    check(typeof step.model === 'boolean' && typeof step.receipt === 'boolean')
    if (step.receipt) {
      check(step.node === 'execute')
      tasks++
    }
    if (step.node === 'replan' && step.status === 'done') feedback++
    if (step.modelIssue !== undefined) {
      check(step.model === true && ['rejected', 'unavailable'].includes(step.modelIssue))
      issues++
    }
    const reason = label(plannerReasons, step.reason)
    const verdicts = step.node === 'evaluate' && list(step.verdicts, plannerReasons)
    const note = [
      step.status === 'running' ? '等待本步结束' : reason,
      list(step.tools, workerNames),
      verdicts !== reason && verdicts,
      step.modelIssue && step.modelIssue !== step.reason && label(plannerReasons, step.modelIssue),
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      title: index + 1 + '. ' + name + (round ? ' · 批次 ' + round : ''),
      state: step.status,
      status,
      note,
      start: number(step.start),
      duration: step.duration,
      timing: elapsed(step.duration),
    }
  })
  check(tasks <= number(limit, 0, 6) && feedback <= number(replans, 0, 3))
  const summary = [
    strategy,
    checks,
    '派发 ' + tasks + '/' + limit,
    '并行上限 ' + number(parallel, 0, 3),
    '重规划 ' + feedback + '/' + replans,
    '模型回退 ' + issues,
    '时限 ' + elapsed(report.timeoutMs),
  ].join('　')
  const hints = []
  if (report.status === 'running') hints.push('这是运行中的快照。结束后重新导出，核对回复汇合。')
  if (report.status === 'bypassed') hints.push('规划未接管，请在该轮的运行链路图检查原有业务路径。')
  if (steps.some((s) => s.reason === 'noShipment'))
    hints.push('核对是否有同一订单的状态回执，未发货无法提供在途轨迹。')
  if (steps.some((s) => s.reason === 'limit' || s.reason === 'replanLimit'))
    hints.push('对照运行时配置中的有效上限，检查是否仍有未核实的子任务。')
  if (issues) hints.push('模型返回无效或不可用。请核对对应拆解或评估步骤的模型回执。')
  hints.push('按相对起点查看并行步骤。总耗时以话轮记录为准，步骤耗时不能相加。')
  return {
    title,
    summary,
    rows,
    hints,
    total: Math.max(1, report.duration ?? 0, ...rows.map((r) => r.start + (r.duration ?? 0))),
  }
}
function html({ title, summary, rows, hints, total }) {
  const detail = rows
    .map((r) => {
      const left = Math.min(99, (100 * r.start) / total)
      const width = Math.min(100 - left, Math.max(1, (100 * (r.duration ?? 0)) / total))
      return `<article data-state="${r.state}"><header><b>${r.title}</b><strong>${r.status}</strong><time>+${r.start} ms · ${r.timing}</time></header>
      <div><i style="left:${left}%;width:${width}%"></i></div><p>${r.note}</p></article>`
    })
    .join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>ServiceCat · 规划执行链路</title><style>
body{margin:auto;max-width:920px;background:#f5f8fa;color:#1e2e40;padding:24px;font:15px/1.6 system-ui,sans-serif}
h1{font-size:24px;margin:6px 0}small,strong{color:#087668}section,article{background:white;border:1px solid #dbe4ed;border-radius:12px;padding:14px 18px;margin:10px 0;break-inside:avoid}
section{border-left:4px solid #087668}p{color:#536478;margin:4px 0}article{--tone:#087668}
[data-state=warning],[data-state=blocked],[data-state=cancelled]{--tone:#ae5907}
[data-state=running]{--tone:#435cc2}header{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 18px}
time{margin-left:auto;color:#536478;font:12px monospace}article strong{color:var(--tone);font-size:13px}
div,i{height:7px;border-radius:8px}div{position:relative;margin:9px 0;background:#e8edf4}i{position:absolute;background:var(--tone)}
@media(max-width:480px){body{padding:12px}time{width:100%}h1{font-size:19px}}</style>
<main><small>ServiceCat　／　规划执行链路</small><h1>${title}</h1><p>${summary}</p>
<section>${hints.map((h) => '<p>' + h + '</p>').join('')}</section>${detail}</main></html>`
}

const args = process.argv.slice(2)
const out = args[0] === '--html' ? args.splice(0, 2)[1] : undefined
if (args.length !== 1 || args[0] === '--help' || (out !== undefined && !/\.html$/i.test(out))) {
  console.log('用法　node planner.mjs [--html 规划链路.html] servicecat-planner-run.json')
  if (args[0] !== '--help') process.exitCode = 2
} else {
  try {
    const file = statSync(args[0])
    check(file.isFile() && file.size <= 65536)
    const report = summarize(JSON.parse(readFileSync(args[0], 'utf8')))
    if (out) writeFileSync(out, html(report), { flag: 'wx', mode: 0o600 })
    console.log(
      [
        report.title,
        report.summary,
        ...report.rows.map(
          (r) => r.title + '　' + r.status + '　+' + r.start + ' ms　' + r.timing + '　' + r.note,
        ),
        ...report.hints,
      ].join('\n'),
    )
  } catch (err) {
    console.error(
      err.code === 'EEXIST'
        ? '报告已存在，请更换输出文件名。'
        : '请检查输出目录和从规划执行链路导出的单轮脱敏摘要。',
    )
    process.exitCode = 1
  }
}
