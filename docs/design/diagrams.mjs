// Regenerate all illustrations offline with npm run docs:diagrams.
import { readFileSync, writeFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { box, mid, muted, teal, blue, svg, txt } from './art.mjs'
import { runtime } from './runtime.mjs'
import { pipeline } from './voice.mjs'
import { browserVoice, guided } from './sequences.mjs'
import { approval, topology, loop, planning } from './flows.mjs'

const folder = new URL('./', import.meta.url)
const check = process.argv.includes('--check')
function save(name, figure) {
  const path = new URL(name + '.svg', folder)
  const data = svg(figure)
  if (check)
    assert.ok(readFileSync(path, 'utf8') === data, name + ' is out of date. Run npm run docs:diagrams')
  else writeFileSync(path, data)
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

for (const lang of ['zh', 'en', 'ja']) {
  save('runtime-' + lang, runtime(lang))
  for (const primary of ['cascade', 'realtime'])
    save('voice-' + primary + '-' + lang, pipeline(lang, primary))
  save('order-load-' + lang, chart(lang))
}
save('guided-timing', guided())
save('browser-voice', browserVoice())
save('approval', approval())
save('topology', topology())
save('turn-loop', loop())
save('planning-agent', planning())
