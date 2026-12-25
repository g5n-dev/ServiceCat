// Offline. Uses the same blocked/eligible paths as the runtime index. BQ labels
// apply to pairs, not to the relevance of every other question in the corpus.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeIndex } from '../server/knowledgeIndex.ts'

const root = process.argv[2]
if (!root) throw new Error('Run scripts/prepare-knowledge-bq.py with a private working directory first.')
const load = (name: string) => JSON.parse(readFileSync(join(root, name + '.json'), 'utf8'))
type Pair = [string, string, number]
const model = load('vectors')
const at = { freshnessAt: 0, publishedAt: 0 }
const doc = (id: string, title: string) => ({ id, title, keywords: [], content: '—' })
function compare(pairs: Pair[], threshold: number | 'local') {
  const index = makeIndex('tenant', threshold === 'local' ? undefined : { ...model, threshold })
  assert.equal(index.semanticStatus(), threshold === 'local' ? 'local' : 'private')
  return pairs.map(([q, title, label]) => {
    assert.ok(label === 0 || label === 1)
    index.index('one', doc('one', title), at)
    const hit = index.search(q, 0)[0]
    const lexical = index.search(q, 0, undefined, 'lexical')[0]
    if (lexical) assert.deepEqual(hit, lexical)
    return { actual: label === 1, lexical: !!lexical, score: hit?.semantic?.cosine }
  })
}
function evaluate<T extends number | 'local' = never>(pairs: ReturnType<typeof compare>, threshold?: T) {
  let tp = 0,
    fp = 0,
    fn = 0,
    tn = 0
  for (const { actual, lexical, score } of pairs) {
    // In local mode the live index alone decides. Never tune the built-in pack on this test set.
    const accepted =
      lexical ||
      (threshold !== undefined &&
        score !== undefined &&
        (typeof threshold !== 'number' || score + 1e-7 >= threshold))
    if (accepted) actual ? tp++ : fp++
    else actual ? fn++ : tn++
  }
  return {
    threshold,
    n: pairs.length,
    tp,
    fp,
    tn,
    fn,
    precision: tp / (tp + fp),
    recall: tp / (tp + fn),
    fpr: fp / (fp + tn),
    f1: (2 * tp) / (2 * tp + fp + fn),
  }
}
const validation = compare(load('validation'), 0.5)
const grid = Array.from({ length: 25 }, (_, i) => evaluate(validation, (98 - i * 2) / 100))
const winner = grid
  .filter((row) => row.fpr <= 0.05)
  .toSorted((a, b) => b.f1 - a.f1 || b.threshold! - a.threshold!)[0]
if (!winner?.threshold) throw new Error('No threshold met the validation false-positive budget.')
const threshold = winner.threshold
writeFileSync(join(root, 'selected-vectors.json'), JSON.stringify({ ...model, threshold }), { mode: 0o600 })
// The held-out split is only read after selecting the configuration.
const heldOut: Pair[] = load('test')
const test = compare(heldOut, threshold)
const local = compare(heldOut, 'local')
assert.deepEqual(evaluate(local), evaluate(test))
const pairs = heldOut.filter((p) => p[2] === 1)
const index = makeIndex('tenant', { ...model, threshold })
for (const [i, [, title]] of pairs.entries()) index.index(String(i), doc(String(i), title), at)
function measure(mode: 'lexical' | 'hybrid') {
  const samples: number[] = []
  let first = 0,
    fifth = 0
  const ranks: number[] = []
  for (const [i, [query]] of pairs.entries()) {
    const start = performance.now()
    const hits = index.search(query, 0, undefined, mode)
    samples.push(performance.now() - start)
    const pos = hits.findIndex((h) => h.id === String(i))
    if (pos === 0) first++
    if (pos >= 0) fifth++
    ranks.push(pos < 0 ? 0 : 1 / (pos + 1))
  }
  const sorted = samples.toSorted((a, b) => a - b)
  return {
    first,
    fifth,
    rr5: ranks.reduce((a, b) => a + b, 0) / pairs.length,
    p50ms: sorted[Math.ceil(0.5 * sorted.length) - 1],
    p95ms: sorted[Math.ceil(0.95 * sorted.length) - 1],
  }
}
measure('lexical')
measure('hybrid')
const repetitions = Array.from({ length: 5 }, (_, i) =>
  i % 2
    ? { hybrid: measure('hybrid'), lexical: measure('lexical') }
    : { lexical: measure('lexical'), hybrid: measure('hybrid') },
)
console.log(
  JSON.stringify(
    {
      source: 'https://huggingface.co/datasets/mteb/BQ/tree/3b4fd209dbf361fa5be8344772729b93ca6af5b7',
      node: process.version,
      calibration: {
        maxFalsePositiveRate: 0.05,
        goal: 'max F1, break ties by larger threshold',
        threshold,
        lexical: evaluate(validation),
        grid,
      },
      test: { lexical: evaluate(test), local: evaluate(local, 'local'), hybrid: evaluate(test, threshold) },
      recordedPartnerOnly: { count: pairs.length, repetitions },
    },
    (_, v) => (typeof v === 'number' ? Number(v.toFixed(6)) : v),
    2,
  ),
)
