// One process-wide tokenizer, off the HTTP and audio event loop. Treat
// special-token spellings in customer input as ordinary text.
import { parentPort } from 'node:worker_threads'
import { countTokens, setMergeCacheSize } from 'gpt-tokenizer/encoding/o200k_base'

setMergeCacheSize(0)
const options = { disallowedSpecial: new Set() }

function count(text) {
  let tokens = 0
  // Bound BPE work on very long unbroken strings, preserving surrogate pairs.
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 2048, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    tokens += countTokens(text.slice(start, end), options)
    start = end
  }
  return tokens
}
parentPort.on('message', ({ id, parts, reply }) => {
  parentPort.postMessage({ id, input: parts.reduce((n, part) => n + count(part), 0), output: count(reply) })
})
