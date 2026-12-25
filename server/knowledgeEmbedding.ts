import { knowledgeTopic, normalize, terms } from './knowledgeQuery.ts'

// Each column is a family of related questions. The encoder learns the
// occurrence of a subword across families, downweighting ambiguous evidence.
// These are authored examples, not production questions or BQ records.
const examples = [
  ['保修期限', '质保期', '免费维修多久', '坏了能免费修多久', '保修期有多长', '质保时长', '能保多长时间'],
  ['退货期限', '几天内能退货', '退货时限', '签收后多久可以退', '收到货几天还能退', '多少天内能退回去'],
  ['退货运费', '寄回去邮费谁出', '退回去谁承担邮费', '退货快递费', '寄回运费谁付'],
  [
    '退款到账时间',
    '退的钱什么时候回来',
    '退款多久到账',
    '钱多久退回卡里',
    '多久能收到退款',
    '退回款项要几天',
  ],
  ['退款申请流程', '如何申请退款', '怎么把钱退回来', '退款怎么操作', '如何发起退款'],
  ['换货流程', '怎样换货', '如何调换商品', '怎么换一个新的', '想换货要怎么操作'],
  ['配送时效', '快递几天能到', '包裹路上要多久', '快递多久送到', '多久能收到货', '运输时间'],
  ['发货时间', '下单多久发出', '什么时候寄出', '几天能发货', '多久可以寄出来', '什么时候出库'],
  ['免运费门槛', '免运费', '买够多少钱不用付邮费', '满多少钱免邮', '邮费减免条件', '买多少免邮费'],
  ['工作时间', '客服几点上班', '客服几点下班', '客服在线时段', '几点可以联系人工', '什么时候有人接听'],
  ['客服电话', '如何打电话找你们', '人工热线号码', '联系号码', '客服热线是多少', '怎么电话联系'],
  ['积分有效期', '积分什么时候清零', '积分会过期吗', '积分保留多久', '积分到期时间', '攒的分什么时候失效'],
  ['积分兑换', '积分怎么用', '积分可以换什么', '攒的分能抵钱吗', '用积分换礼品'],
  ['发票申请', '如何开发票', '怎样开具发票', '开票流程', '在哪里申请发票', '怎么开票'],
  ['修改收货地址', '怎么改地址', '快递能换地方收吗', '更改配送地址', '寄错地方怎么改'],
  ['重置密码', '忘记密码怎么办', '登录口令忘了', '密码找回', '记不起登录密码', '忘了密码如何找回'],
  ['支付方式', '付款渠道', '支持哪些付款方法', '可以怎么付钱', '怎么支付', '怎么结账'],
  ['取消订单流程', '如何取消订单', '怎么撤单', '下错单怎么撤销', '不想要了如何取消'],
]

type Model = {
  name: 'local' | 'private'
  dim: number
  sizes: number[]
  threshold: number
  vectors: Map<string, Float32Array>
}

function* features(text: string, sizes: number[]) {
  for (const n of sizes) for (let i = 0; i <= text.length - n; i++) yield { token: text.slice(i, i + n), i }
}

function train(): Model {
  const vectors = new Map<string, Float32Array>()
  const dim = examples.length
  const sizes = [2, 3, 4]
  examples.forEach((group, column) => {
    for (const line of group)
      for (const { token } of features(terms(line, true), sizes)) {
        let vector = vectors.get(token)
        if (!vector) vectors.set(token, (vector = new Float32Array(dim)))
        vector[column]++
      }
  })
  for (const [token, vector] of vectors) {
    const frequency = vector.reduce((n, v) => n + Number(v > 0), 0)
    for (let i = 0; i < dim; i++) vector[i] = (token.length * Math.sqrt(vector[i])) / frequency ** 2
  }
  return { name: 'local', dim, sizes, threshold: 0.92, vectors }
}

const local = train()

// Optional operator-installed vectors are untrusted data, never executable
// plugins. Reject the entire snapshot rather than mixing dimensions or models.
export function privateEncoder(data: unknown): Model | undefined {
  if (!data || typeof data !== 'object') return
  const { version, threshold, vectors: rows } = data as Record<string, unknown>
  if (
    version !== 1 ||
    typeof threshold !== 'number' ||
    !(threshold >= 0.5 && threshold <= 1) ||
    !rows ||
    typeof rows !== 'object' ||
    Array.isArray(rows)
  )
    return
  const entries = Object.entries(rows)
  if (!entries.length || entries.length > 8192) return
  const dim = entries[0][1]?.length
  if (!Number.isInteger(dim) || dim < 2 || dim > 2048 || dim * entries.length > 1_000_000) return
  const sizes = new Set<number>()
  const vectors = new Map<string, Float32Array>()
  for (const [key, row] of entries) {
    if (
      !key.length ||
      key.length > 24 ||
      normalize(key) !== key ||
      !Array.isArray(row) ||
      row.length !== dim ||
      !row.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e6) ||
      !row.some((v) => Math.abs(v) > 1e-8)
    )
      return
    sizes.add(key.length)
    vectors.set(key, Float32Array.from(row))
  }
  return { name: 'private', dim, sizes: [...sizes], threshold, vectors }
}

function encode(raw: string, model: Model) {
  if (!raw || raw.length > 160) return
  const local = model.name === 'local'
  const text = local ? terms(raw, true) : normalize(raw)
  const value = new Float32Array(model.dim)
  const covered = new Uint8Array(text.length)
  const used = new Set<string>()
  for (const { token, i } of features(text, model.sizes)) {
    const embedding = model.vectors.get(token)
    if (!embedding) continue
    covered.fill(1, i, i + token.length)
    if (used.has(token)) continue
    used.add(token)
    for (let j = 0; j < value.length; j++) value[j] += embedding[j]
  }
  if (!used.size) return
  let norm = 0,
    axis = 0
  for (let j = 0; j < value.length; j++) {
    norm += value[j] ** 2
    if (value[j] > value[axis]) axis = j
  }
  norm = Math.sqrt(norm)
  if (norm < 1e-8) return
  for (let j = 0; j < value.length; j++) value[j] /= norm
  // A mixed or out-of-domain question cannot acquire a confident match
  // through a single shared suffix. Preserve unknown products and modifiers.
  let residual = ''
  for (let i = 0; i < text.length; i++) if (!covered[i]) residual += text[i]
  if (local) {
    if (value[axis] < 0.9) return
    // A unit vector from one stray bigram (e.g. “想要” in a cancellation
    // example) has a deceptively perfect cosine. Require independent evidence.
    const evidence = text.length - residual.length
    if (evidence < 4 && !/(?:保修|质保|退货|换货|开票|撤单|免邮|免运费|退钱|退款|重置|积分兑换)/.test(text))
      return
    if (
      /^(?:什么时候|多长时间|怎么操作|怎么申请|不想要了|去哪里|几天可以|需要什么|申请流程|有效期)$/.test(text)
    )
      return
  }
  if (!local && residual.length > text.length / 3) return
  const protectedTerms = text.match(/[a-z0-9]+|非会员|会员|门店|线下|线上|不含|不支持|不适用|未开通|已开通/g)
  const key = JSON.stringify([protectedTerms, local ? axis : null, local ? residual : null])
  return { key, value }
}

export type EmbeddingHit = { model: 'local' | 'private'; cosine: number }

// One vector per distinct label, independent of the document's chunk count.
// No global query cache or stored customer wording. Buckets partition by literal
// constraints. Exact cosine is bounded even for an operator-supplied dense model.
export function semanticIndex<T>(data?: unknown) {
  const disabled = !!data && typeof data === 'object' && 'enabled' in data && data.enabled === false
  const model = disabled ? undefined : data === undefined ? local : privateEncoder(data)
  type Posting = { key: string; value: Float32Array; items: Set<T> }
  const labels = new Map<string, Posting>()
  const buckets = new Map<string, Set<Posting>>()
  let overflow = false
  function add(item: T, names: string[]) {
    if (!model || overflow) return
    for (const name of names) {
      let posting = labels.get(name)
      if (!posting) {
        const encoded = encode(name, model)
        if (!encoded) continue
        if ((labels.size + 1) * model.dim > 2_000_000) {
          // Never serve a partially built index. The lexical index is intact.
          labels.clear()
          buckets.clear()
          overflow = true
          return
        }
        posting = { ...encoded, items: new Set() }
        labels.set(name, posting)
        let group = buckets.get(posting.key)
        if (!group) buckets.set(posting.key, (group = new Set()))
        group.add(posting)
      }
      posting.items.add(item)
    }
  }
  function remove(item: T, names: string[]) {
    for (const name of names) {
      const posting = labels.get(name)
      if (!posting || !posting.items.delete(item) || posting.items.size) continue
      labels.delete(name)
      const group = buckets.get(posting.key)!
      group.delete(posting)
      if (!group.size) buckets.delete(posting.key)
    }
  }
  function search(raw: string) {
    const matches = new Map<T, EmbeddingHit>()
    if (!model || !labels.size) return matches
    const query = encode(knowledgeTopic(raw), model)
    const group = query && buckets.get(query.key)
    if (!group) return matches
    const q = query.value
    for (const { value, items } of group) {
      let similarity = 0
      // Keep additions in the same order at the admission boundary.
      // Four lanes per loop reduce bounds and branch overhead on dense packs.
      let i = 0
      for (; i + 3 < value.length; i += 4) {
        similarity += value[i] * q[i]
        similarity += value[i + 1] * q[i + 1]
        similarity += value[i + 2] * q[i + 2]
        similarity += value[i + 3] * q[i + 3]
      }
      for (; i < value.length; i++) similarity += value[i] * q[i]
      if (similarity + 1e-7 < model.threshold) continue
      const cosine = Math.min(1, similarity)
      // Identical labels share a score. Keep one immutable value per posting,
      // even when thousands of documents use the same keyword.
      const hit = { model: model.name, cosine }
      for (const item of items) if ((matches.get(item)?.cosine ?? 0) < cosine) matches.set(item, hit)
    }
    return matches
  }
  return {
    add,
    remove,
    search,
    ready: () => labels.size > 0,
    status: () => (disabled ? 'disabled' : overflow ? 'capacity' : (model?.name ?? 'unavailable')),
  }
}
