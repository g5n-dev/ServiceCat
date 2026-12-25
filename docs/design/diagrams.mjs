// Regenerate all illustrations offline with npm run docs:diagrams.
import { readFileSync, writeFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { badge, box, icon, line, mid, muted, teal, blue, gold, svg, txt } from './art.mjs'
import { pipeline } from './voice.mjs'
import { browserVoice, guided } from './sequences.mjs'
import { approval, topology, loop } from './flows.mjs'

const folder = new URL('./', import.meta.url)
const check = process.argv.includes('--check')
function save(name, figure) {
  const path = new URL(name + '.svg', folder)
  const data = svg(figure)
  if (check)
    assert.ok(readFileSync(path, 'utf8') === data, name + ' is out of date. Run npm run docs:diagrams')
  else writeFileSync(path, data)
}

const labels = {
  zh: [
    ['对话入口', '客户、坐席与语音终端', 'HTTP   /   SSE   /   WebSocket'],
    ['租户运行时', '权限校验 · 轮次 · 意图规划', 'Node.js   /   TypeScript'],
    ['业务操作', '任务依赖 · 审批 · 回执', 'HTTP   /   MCP   /   A2A'],
    ['语音服务', '声学检测 · 分段 · 转写', 'Rust   /   Whisper'],
    ['工作区数据', '会话 · 任务 · 事件 · 评测', 'SQLite   /   WAL'],
    ['知识与模型', '租户检索 · 模型网关', 'Ollama   /   OpenAI   /   Anthropic'],
    '一轮对话经过哪些组件',
    '调用与存储',
  ],
  en: [
    ['Client interfaces', 'Customers, staff and devices', 'HTTP   /   SSE   /   WebSocket'],
    ['Tenant runtime', 'Access, turns and intent plans', 'Node.js   /   TypeScript'],
    ['Business actions', 'Dependencies and approvals', 'HTTP   /   MCP   /   A2A'],
    ['Voice service', 'Speech detection and ASR', 'Rust   /   Whisper'],
    ['Workspace data', 'Sessions, tasks and reviews', 'SQLite   /   WAL'],
    ['Knowledge and AI', 'Retrieval and model gateway', 'Ollama   /   OpenAI   /   Anthropic'],
    'Inside one conversation turn',
    'Dependencies',
  ],
  ja: [
    ['対話画面', '顧客・担当者・音声端末', 'HTTP   /   SSE   /   WebSocket'],
    ['テナントごとの処理', '権限確認・ターン・意図判定', 'Node.js   /   TypeScript'],
    ['業務アクション', 'タスクの依存関係・承認・結果', 'HTTP   /   MCP   /   A2A'],
    ['音声サービス', '音声検出・区間分割・文字起こし', 'Rust   /   Whisper'],
    ['ワークスペースのデータ', '会話・タスク・イベント・評価', 'SQLite   /   WAL'],
    ['ナレッジとモデル', '情報検索とモデル呼び出し', 'Ollama   /   OpenAI   /   Anthropic'],
    '1 ターンを処理するコンポーネント',
    'サービスと保存先',
  ],
}

function runtime(lang, parts) {
  const icons = ['chat', 'fork', 'tasks', 'sound', 'data', 'book']
  const cards = icons
    .map((symbol, i) => {
      const [heading, detail, tech] = parts[i]
      const x = 34 + 358 * (i % 3),
        y = i < 3 ? 149 : 407
      const c = i === 1 ? '#8cfadd' : i === 2 ? gold : i > 2 ? blue : teal
      return (
        box(x, y, 316, 172, i === 1 ? 'url(#night)' : 'white', i === 1 ? 'none' : '#cbdee8') +
        (i === 1 ? icon(x + 41, y + 44, symbol, c, 31) : badge(x + 41, y + 44, symbol, c)) +
        txt(x + 75, y + 52, heading, lang === 'ja' ? 19 : 22, 700, i === 1 ? 'white' : c) +
        txt(x + 19, y + 99, detail, 18, 500, i === 1 ? '#dbf5ff' : muted) +
        line(`M${x + 20} ${y + 119}h276`, i === 1 ? '#36647b' : '#e5eef5', false, false) +
        txt(x + 19, y + 151, tech, 16, 600, c)
      )
    })
    .join('\n')
  return {
    title: parts[6],
    desc: parts
      .slice(0, 6)
      .map((row) => row.slice(0, 2).join(' / '))
      .join(' · '),
    section: 'RUNTIME',
    lang,
    height: 614,
    body:
      cards +
      line('M352 226h37', teal) +
      line('M390 246h-37', teal) +
      line('M710 226h37', gold) +
      line('M748 246h-37', gold) +
      line('M550 322v81', blue) +
      line('M550 360H205q-13 0-13 13v30', blue) +
      line('M550 360h345q13 0 13 13v30', blue) +
      txt(569, 390, parts[7], 18, 600, blue),
  }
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
function chart(lang) {
  const [title, clients, throughput, latency, method] = {
    zh: [
      '本机查单吞吐量与延迟',
      '并发数',
      '吞吐量   /   请求每秒',
      'P95 延迟   /   毫秒',
      '各并发档运行 3 次，每次核验 400 条消息。图中分别取三次测量的中位数。',
    ],
    en: [
      'Local order lookup performance',
      'Clients',
      'Throughput   /   requests per second',
      'P95 latency   /   ms',
      'Median of three runs at each load, with 400 messages verified per run.',
    ],
    ja: [
      'ローカル環境の注文照会',
      '同時接続数',
      '処理件数   /   リクエスト毎秒',
      'P95 遅延   /   ミリ秒',
      '各条件で 400 件のメッセージを 3 回検証し、各指標の中央値を表示。',
    ],
  }[lang]
  function bar(x, y, v, max, c, label) {
    assert.ok(v >= 0 && v <= max)
    return (
      box(x, y, 317, 21, '#e2ecf4', 'none', 6) +
      box(x, y, Number(((317 * v) / max).toFixed(1)), 21, c, 'none', 4) +
      txt(x + 407, y + 18, label, 22, 700, c, 'end')
    )
  }
  const rows = orderRows
    .map(([load, rps, delay], i) => {
      const y = 229 + i * 64
      return (
        mid(102, y + 18, load, 22, 700) +
        bar(192, y, rps, 1800, teal, rps.toLocaleString('en-US')) +
        bar(628, y, delay, 50, blue, delay.toFixed(2))
      )
    })
    .join('\n')
  return {
    title,
    desc:
      method +
      ' ' +
      [clients, throughput, latency].join(' · ') +
      ' — ' +
      orderRows.map((row) => row.join(' / ')).join(', '),
    section: 'BENCHMARK   /   HTTP',
    lang,
    height: 514,
    art: 'metrics',
    body:
      box(34, 148, 1032, 299, 'white', '#cbddea') +
      mid(102, 193, clients, 19, 650) +
      txt(192, 193, throughput, 20, 700, teal) +
      txt(628, 193, latency, 20, 700, blue) +
      rows +
      [1800, 50]
        .map((max, i) => {
          const x = i ? 628 : 192
          return [0, 0.5, 1]
            .map((n) => mid(x + 317 * n, 420, (n * max).toLocaleString('en-US'), 17, 500, muted))
            .join('')
        })
        .join('') +
      txt(36, 485, method, 18, 500, muted),
  }
}

for (const [lang, parts] of Object.entries(labels)) {
  save('runtime-' + lang, runtime(lang, parts))
  save('voice-pipeline-' + lang, pipeline(lang))
  save('order-load-' + lang, chart(lang))
}
save('guided-timing', guided())
save('browser-voice', browserVoice())
save('approval', approval())
save('topology', topology())
save('turn-loop', loop())
