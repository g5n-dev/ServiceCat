// A self-contained document. Native disclosures work offline without JavaScript.
const escape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

function chart(title, entries, note) {
  if (!entries.length) return ''
  const max = Math.max(1, ...entries.map(([, value, start = 0]) => start + value))
  const bars = entries.map(([label, value, start = 0]) => {
    const left = ((start / max) * 100).toFixed(3)
    const width = ((value / max) * 100).toFixed(3)
    return `<div class="point"><span>${escape(label)}</span>
      <span class="track" aria-hidden="true"><i style="margin-left:${left}%;width:${width}%"></i></span>
      <b>${Math.round(value)} <small>ms</small></b></div>`
  })
  return `<section class="chart"><h3>${title}</h3><div class="series">${bars.join('')}</div><p>${note}</p></section>`
}

function card(item, index) {
  const stages = item.nodes.map(
    ({ name, state, label }) => `<li class="${escape(state)}">${escape(name)}<b>${escape(label)}</b></li>`,
  )
  const charts = [
    chart('双路决策', item.decision, '从模型请求发起计时，包含等待时间。'),
    chart('播放回执', item.receipts, '从用户输入受理计时，包含回执传输时间。'),
    chart('语音处理', item.speech, '各阶段独立计时，合成完成仅代表音频已生成。'),
  ].join('')
  const notes = item.detail.map((line) => `<li>${escape(line)}</li>`).join('')
  return `<details class="card" ${index === 0 ? 'open' : ''}>
    <summary><span class="index">${String(index + 1).padStart(2, '0')}</span><strong>${escape(item.title)}</strong>
    <span class="status">${escape(item.status)}</span><span class="chevron" aria-hidden="true"></span></summary>
    <div class="inner">
      <ul aria-label="七个节点" class="stages">${stages.join('')}</ul>
      ${charts ? `<div class="charts">${charts}</div>` : ''}
      ${notes ? `<section class="evidence"><h3>诊断记录</h3><ul>${notes}</ul></section>` : ''}
    </div>
  </details>`
}

function distribution(metrics, mixed) {
  if (!metrics.length) return ''
  const rows = metrics.map(
    (record) =>
      `<tr>${record
        .map((value, i) => (i === 0 ? `<th scope="row">${escape(value)}</th>` : `<td>${escape(value)}</td>`))
        .join('')}</tr>`,
  )
  return `<section class="dist"><h2>耗时分布</h2>
    <p>${mixed ? '数据包含不同路径或配置，调参前请按相同条件分别比较。' : ''}每项只统计有计时的样本，按最近秩法计算第 50 和第 95 百分位。</p>
    <div class="table"><table><thead><tr><th scope="col">指标</th><th scope="col">样本</th>
    <th scope="col">P50</th><th scope="col">P95</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
    </section>`
}

export function renderReport({ records, paired, bridged, completed, metrics, mixed }) {
  const totals = [
    ['诊断摘要', records.length],
    ['双路协作', paired],
    ['选择接话', bridged],
    ['回答播完回执', completed],
  ].map(([label, number]) => `<div><dt>${label}</dt><dd>${number}</dd></div>`)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>语音链路诊断 · ServiceCat</title>
<style>${styles}</style>
</head>
<body><main>
  <header><strong><svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#08796b"/>
  <path d="M7 15v3m4-8v13m5-17v20m5-15v10m4-7v4" stroke="white" stroke-width="2.3" stroke-linecap="round"/></svg>ServiceCat</strong>
  <span>离线报告</span></header>
  <h1>语音链路诊断</h1><p>根据导出的运行记录生成。缺少证据的环节保留未知，手动重听不计入自动播报。</p>
  <dl>${totals.join('')}</dl>
  <div class="heading"><h2>逐轮路径</h2><span>按导入顺序排列 · 点击展开</span></div>
  ${records.map(card).join('')}
  ${records.length > 1 ? distribution(metrics, mixed) : ''}
  <footer>各项耗时可能重叠，不能直接相加。两段回执间隔从服务端收到接话播完回执算到收到回答开始回执。该间隔包含上报延迟。</footer>
</main></body></html>`
}

const styles = `
*{box-sizing:border-box}
body{margin:0;color:#173141;background:#f3f7f8;font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:1120px;margin:auto;padding:28px 32px}
header,header strong,.heading,summary{display:flex;align-items:center}
header,.heading{justify-content:space-between}
header{padding-bottom:16px;border-bottom:1px solid #d8e5e9}
header strong{font-size:19px;letter-spacing:-.5px;gap:9px}
svg{width:30px;height:30px}
header span{border:1px solid #bfddd4;border-radius:20px;font-weight:600;color:#076b5d;background:#e9f6f2;padding:2px 12px;font-size:12px}
p,.heading span,footer,dt,.status,small{color:#536c79}
p,h1,h2,h3,ul,dd{margin:0}
h1{font-size:28px;margin:22px 0 2px;letter-spacing:-.8px}
h2{font-size:18px}
h3{font-size:14px;margin-bottom:11px}
dl,.card,.table{background:white;border:1px solid #d8e5e9;border-radius:14px}
dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin:20px 0 24px;padding:16px 0}
dl div{padding:0 24px;border-right:1px solid #e5edef}
dl div:last-child{border:none}
dd{font-size:26px;font-weight:650;line-height:1.25;margin-top:6px;font-variant-numeric:tabular-nums}
dl div:nth-child(3) dd{color:#a85408}
dl div:last-child dd{color:#057365}
.heading{margin-bottom:12px;gap:10px}
.heading span,footer,.chart p,.dist p{font-size:12px}
.card{overflow:hidden;margin-bottom:12px}
summary{cursor:pointer;gap:12px;padding:15px 20px;list-style:none}
summary::-webkit-details-marker{display:none}
summary:hover{background:#f7fafb}
summary:focus-visible{outline:3px solid #147e70;outline-offset:-3px}
.index{font:600 13px ui-monospace,monospace;color:#146f66;background:#eaf7f4;padding:6px 8px;border-radius:6px}
summary strong{font-size:16px}
.status{margin-left:auto;font-size:13px}
.chevron{width:8px;height:8px;border:solid #4f7181;border-width:0 2px 2px 0;transform:rotate(45deg);margin:0 4px 4px 0}
details[open] .chevron{transform:rotate(225deg);margin-top:7px}
.inner{padding:3px 20px 20px}
ul{padding:0;list-style:none}
.stages,.charts{display:grid;gap:10px}
.stages{grid-template-columns:repeat(7,minmax(0,1fr))}
.stages li{font-size:12px;padding:11px 13px;border:1px solid #dce6e9;border-radius:9px;color:#536c79;background:#f7f9fa}
.stages b{display:block;font-size:14px;margin-top:2px}
.stages b:before{display:inline-block;content:"";margin:0 7px 2px 0;border-radius:50%;width:7px;height:7px;background:currentColor}
.stages .active{background:#edf9f5;border-color:#cce8de;color:#086e60}
.stages .failed,.stages .stopped{background:#fff1ee;border-color:#f7cdc5;color:#ae3626}
.stages .pending{background:#eff5ff;border-color:#d4e3fb;color:#235caa}
.stages .warn{background:#fff5e8;border-color:#f1d3ab;color:#985013}
.stages .skipped,.stages .missing{border-style:dashed}
.charts{margin-top:18px;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr))}
.chart{padding:14px;border:1px solid #e0e9ed;border-radius:10px}
.series{display:grid;grid-template-columns:fit-content(41%) minmax(20px,1fr) max-content;align-items:center;gap:7px 9px;margin:7px 0;font-size:12px}
.point{display:contents}
.point b{text-align:right;font-variant-numeric:tabular-nums;font-weight:600}
.point small{font-size:11px;font-weight:400}
.track{display:block;height:7px;background:#e8eef1;border-radius:5px;overflow:hidden}
.track i{display:block;min-width:2px;height:100%;border-radius:5px;background:#138779}
.chart:nth-child(2) i{background:#3176d1}
.chart:nth-child(3) i{background:#bf6c1a}
.chart p{margin-top:12px}
.evidence{padding:17px 3px 0}
.evidence ul{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 22px;font-size:13px;color:#405967}
.evidence li{padding-left:14px;position:relative}
.evidence li:before{content:"";position:absolute;top:.6em;left:0;width:5px;height:5px;background:#71ada6;border-radius:50%}
.dist{margin-top:26px}
.dist p{margin:5px 0 12px}
.table{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums;white-space:nowrap}
th,td{padding:11px 18px;border-bottom:1px solid #e3ecef;text-align:right}
thead th{background:#f9fbfc;color:#536c79}
tbody th{font-weight:500}
th:first-child{text-align:left}
tbody tr:last-child>*{border:none}
footer{margin:20px 0}
@media(max-width:810px){
  main{padding:20px}
  .stages{grid-template-columns:repeat(4,minmax(0,1fr))}
  dl div{padding:0 14px}
  .evidence ul{grid-template-columns:1fr}
}
@media(max-width:570px){
  main{padding:14px}
  h1{font-size:23px}
  h2{font-size:16px}
  .heading span,dt{font-size:12px}
  dl{grid-template-columns:1fr 1fr;gap:12px 0;padding:14px 0}
  dd{font-size:22px}
  dl div:nth-child(2){border:none}
  .stages{grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
  .stages li{padding:9px 10px}
  .stages li:last-child{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between}
  .inner{padding:3px 12px 14px}
  summary{padding:13px;display:grid;grid-template-columns:max-content 1fr 10px;gap:2px 10px}
  summary strong{font-size:14px}
  .index{grid-row:span 2}
  .status{margin:0;font-size:12px}
  .chevron{grid-area:1/3/3/4}
  th,td{padding:9px}
}
@media print{
  body{background:white}
  summary{break-after:avoid}
  .card,.chart{break-inside:avoid}
  .heading span,.chevron{display:none}
}
`
