// Run with Node, without web fonts, a renderer or network access.
import { readFileSync, writeFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
const folder = new URL('./', import.meta.url)
const check = process.argv.includes('--check')
function save(name, title, height, contents) {
  const path = new URL(name + '.svg', folder)
  const data = `<svg xmlns="http://www.w3.org/2000/svg" width="1120" height="${height}" viewBox="0 0 1120 ${height}" role="img" aria-label="${title}">
<title>${title}</title>
<defs>
  <linearGradient id="base" x2="1" y2="0.25"><stop stop-color="#f5fbfa"/><stop offset="1" stop-color="#eef6fc"/></linearGradient>
  <pattern id="dots" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1" fill="#588591" opacity=".16"/></pattern>
  <marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto-start-reverse"><path d="M0 0L6 3L0 6Z" fill="#417484"/></marker>
</defs>
<rect width="1120" height="${height}" rx="18" fill="url(#base)"/>
<rect width="1120" height="${height}" rx="18" fill="url(#dots)"/>
<g font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans', sans-serif" fill="#132f40">
${contents}
</g>
</svg>
`
  if (check) assert.equal(readFileSync(path, 'utf8'), data, name + ' is out of date')
  else writeFileSync(path, data)
}

const labels = {
  zh: [
    ['对话入口', '客户聊天 · 坐席接待', 'React   /   HTTP + SSE + WS'],
    ['租户运行时', '权限校验 · 轮次 · 意图规划', 'Node.js   /   TypeScript'],
    ['业务操作', '任务依赖 · 审批 · 回执', 'HTTP   /   MCP   /   A2A'],
    ['语音服务', '声学检测 · 分段 · 转写', 'Rust   /   Whisper'],
    ['工作区数据', '会话 · 任务 · 事件 · 评测', 'SQLite   /   WAL'],
    ['知识与模型', '租户检索 · 模型网关', 'Ollama   /   OpenAI   /   Anthropic'],
    '一轮对话经过哪些组件',
    '调用与存储',
  ],
  en: [
    ['Client interfaces', 'Customers and support staff', 'React   /   HTTP + SSE + WS'],
    ['Tenant runtime', 'Access, turns and intent plans', 'Node.js   /   TypeScript'],
    ['Business actions', 'Dependencies and approvals', 'HTTP   /   MCP   /   A2A'],
    ['Voice service', 'Speech detection and ASR', 'Rust   /   Whisper'],
    ['Workspace data', 'Sessions, tasks and reviews', 'SQLite   /   WAL'],
    ['Knowledge and AI', 'Retrieval and model gateway', 'Ollama   /   OpenAI   /   Anthropic'],
    'Inside one conversation turn',
    'Services and storage',
  ],
  ja: [
    ['対話画面', '顧客とオペレーターの画面', 'React   /   HTTP + SSE + WS'],
    ['テナントごとの処理', '権限確認・ターン・意図判定', 'Node.js   /   TypeScript'],
    ['業務アクション', 'タスクの依存関係・承認・結果', 'HTTP   /   MCP   /   A2A'],
    ['音声サービス', '音声検出・区間分割・文字起こし', 'Rust   /   Whisper'],
    ['ワークスペースのデータ', '会話・タスク・イベント・評価', 'SQLite   /   WAL'],
    ['ナレッジとモデル', '情報検索とモデル呼び出し', 'Ollama   /   OpenAI   /   Anthropic'],
    '1 ターンを処理するコンポーネント',
    'サービスと保存先',
  ],
}
const icons = [
  'M3 3h18v13H9l-6 5z M7 8h10 M7 12h6',
  'M9 4h6v5H9z M12 9v4 M5 16v-3h14v3 M2 16h6v5H2z M16 16h6v5h-6z',
  'M7 5H4v16h16V5h-3 M8 3h8v4H8z M8 14l3 3 5-6',
  'M2 10v4 M7 6v12 M12 2v20 M17 5v14 M22 10v4',
  'M3 6a9 3 0 1 0 18 0a9 3 0 1 0-18 0v12a9 3 0 0 0 18 0V6 M3 12a9 3 0 0 0 18 0',
  'M5 3h14a1 1 0 0 1 1 1v13H6a3 3 0 0 0 0 5h14 M4 4v15 M9 8h7 M9 12h4',
]
const text = (x, y, label, sz, weight = 500, fill = '#132f40', anchor = 'start') =>
  `<text x="${x}" y="${y}" font-size="${sz}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${label}</text>`
for (const [lang, parts] of Object.entries(labels)) {
  const cards = icons
    .map((icon, i) => {
      const [title, desc, tech] = parts[i]
      const hero = i === 1
      const color = hero ? '#fff' : i === 2 ? '#995916' : i > 2 ? '#226498' : '#08776c'
      return `<g transform="translate(${32 + 372 * (i % 3)} ${i < 3 ? 64 : 295})">
<rect width="312" height="143" rx="14" fill="${hero ? '#086e65' : 'white'}" stroke="${hero ? '#086e65' : '#c9dfe4'}"/>
<g transform="translate(21 23)" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${icon}"/></g>
${text(57, 43, title, 22, 700, hero ? '#fff' : '#102f41')}
${text(21, 81, desc, 18, 500, hero ? '#e2fffa' : '#345462')}
${text(21, 119, tech, 16, 600, hero ? '#b1f3e5' : color)}
</g>`
    })
    .join('\n')
  save(
    'runtime-' + lang,
    parts[6],
    467,
    `${text(32, 40, parts[6], 23, 700)}
<g stroke="#417484" stroke-width="2.4" fill="none">
  <path d="M351 136H396" marker-start="url(#arrow)" marker-end="url(#arrow)"/>
  <path d="M724 136H769" marker-start="url(#arrow)" marker-end="url(#arrow)"/>
  <path d="M560 207V286" marker-end="url(#arrow)"/>
  <path d="M560 244H204Q188 244 188 260V286" marker-end="url(#arrow)"/>
  <path d="M560 244H916Q932 244 932 260V286" marker-end="url(#arrow)"/>
</g>
<circle cx="560" cy="244" r="4" fill="#417484"/>
${text(578, 275, parts[7], 16, 600, '#416176')}
${cards}`,
  )
}

// Derive both axes from the approved raw benchmark, keeping nested requests separate.
const { results } = JSON.parse(readFileSync(new URL('../benchmarks/local.json', folder), 'utf8'))
const median = (xs) => xs.sort((a, b) => a - b)[1]
const orderRows = [1, 16, 64].map((concurrency) => {
  const rows = [1, 2, 3].map((i) => results[i + '-' + concurrency])
  for (const r of rows) {
    assert.equal(r.concurrency, concurrency)
    assert.equal(r.messages.n, 400)
    assert.equal(r.verified, 400)
  }
  return [
    concurrency,
    median(rows.map((r) => r.messages.requestsPerSecond)),
    median(rows.map((r) => r.messages.p95Ms)),
  ]
})
const bars = orderRows
  .map(([load, rps, delay], i) => {
    const y = 84 + i * 58
    const bar = (x, v, max, hue, label) => {
      assert.ok(v >= 0 && v <= max)
      return (
        `<rect x="${x}" y="${y}" width="331" height="18" rx="5" fill="#dfecee"/>
  <rect x="${x}" y="${y}" width="${((331 * v) / max).toFixed(1)}" height="18" rx="5" fill="${hue}"/>` +
        text(x + 422, y + 16, label, 21, 700, '#193c4c', 'end')
      )
    }
    return (
      text(55, y + 16, '× ' + load, 21, 700) +
      bar(163, rps, 1800, '#078575', rps.toLocaleString('en-US')) +
      bar(647, delay, 50, '#3873ae', delay.toFixed(2))
    )
  })
  .join('\n')
save(
  'order-load',
  'Order lookup throughput and P95 latency by concurrency',
  258,
  `${text(48, 48, 'Clients', 19, 650)}
${text(163, 48, 'Throughput  /  requests per second', 20, 650, '#096d62')}
${text(647, 48, 'P95 latency  /  ms', 20, 650, '#225788')}
${bars}`,
)
