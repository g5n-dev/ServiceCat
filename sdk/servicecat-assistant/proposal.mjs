// Keep the plugin portable: no imports from the workspace or external packages.
const flag = ['true', 'false']
const range = (min, max, decimal = false) => ({ min, max, decimal })
const fields = {
  release: {
    enabled: flag,
    requireApproval: flag,
    minSamples: range(1, 10000),
    minImproved: range(0, 10000),
    maxAgeHours: range(1, 720),
    maxOpenCases: range(0, 10000),
  },
  delivery: {
    provider: ['feishu', 'wecom'],
    reminderMinutes: range(1, 10080),
    assigned: flag,
    reassigned: flag,
    reminder: flag,
    disputed: flag,
    completed: flag,
  },
  quality: {
    sampleRate: range(1, 100, true),
    lookbackHours: range(1, 720),
    intervalMinutes: range(1, 1440),
    minPassRate: range(0, 100, true),
    maxRegressions: range(0, 100000),
    latencyMs: range(1, 120000),
    confidence: range(0, 100, true),
  },
  policy: {
    approval: ['all', 'write'],
    minConfidence: range(0, 1, true),
    timeoutMs: range(100, 120000),
    retries: range(0, 5),
    allowInterrupt: flag,
    allowPredict: flag,
    maxConcurrent: range(1, 100),
  },
  dashboard: {
    mode: ['only', 'edit'],
    range: ['hour', 'day', 'week', 'month'],
    active: flag,
    coverage: flag,
    completion: flag,
    tasks: flag,
    waiting: flag,
    handoff: flag,
    missed: flag,
    failures: flag,
    latency: flag,
    success: flag,
    tvoice: flag,
    reuse: flag,
    tokens: flag,
    budget: flag,
    releases: flag,
  },
  guide: {},
}

export const proposalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['target', 'changes', 'summary'],
  properties: {
    target: { type: 'string', enum: Object.keys(fields) },
    changes: {
      type: 'array',
      maxItems: 8,
      description:
        'At most 7 changes (8 for dashboard). One change per key. For guide use []. For all other targets include only requested fields.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'value'],
        properties: {
          key: { type: 'string', enum: Object.values(fields).flatMap((f) => Object.keys(f)) },
          value: {
            type: 'string',
            minLength: 1,
            maxLength: 20,
            description: 'Literal string, including numbers and booleans.',
          },
        },
      },
    },
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      description: 'Plain language explanation. Never include credentials.',
    },
  },
}
export function validateProposal(input) {
  if (
    !input ||
    typeof input.target !== 'string' ||
    !Object.hasOwn(fields, input.target) ||
    Object.keys(input).length !== 3
  )
    return false
  const { target, summary, changes } = input
  if (
    typeof summary !== 'string' ||
    !summary.trim() ||
    summary.trim().length > 500 ||
    /(?:https?:|www\.|sk-sp-|sk-[\w.-]{6}|Bearer\s|[<>\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069])/i.test(
      summary,
    ) ||
    !Array.isArray(changes) ||
    changes.length > (target === 'dashboard' ? 8 : 7)
  )
    return false
  if (target === 'guide') return changes.length === 0
  if (!changes.length) return false
  if (target === 'dashboard') {
    const cards = changes.filter((c) => c?.key !== 'mode' && c?.key !== 'range')
    if (changes.some((c) => c?.key === 'mode' && c.value === 'only')) {
      if (!cards.length || cards.some((c) => c?.value !== 'true')) return false
    } else if (!cards.length && !changes.some((c) => c?.key === 'range')) return false
  }
  const seen = new Set()
  return changes.every((entry) => {
    if (!entry || Object.keys(entry).length !== 2) return false
    const { key, value } = entry
    if (
      typeof key !== 'string' ||
      typeof value !== 'string' ||
      value.length > 20 ||
      !Object.hasOwn(fields[target], key) ||
      seen.has(key)
    )
      return false
    seen.add(key)
    const spec = fields[target][key]
    if (Array.isArray(spec)) return spec.includes(value)
    if (key === 'maxOpenCases' && value === 'null') return true
    const valid = spec.decimal ? /^(0|[1-9]\d*)(?:\.\d+)?$/ : /^(0|[1-9]\d*)$/
    return valid.test(value) && Number(value) >= spec.min && Number(value) <= spec.max
  })
}
