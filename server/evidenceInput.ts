import { fields, type EvidenceProfile, type EvidenceRow, type Field } from '../evidence.ts'
import { normalizeEvidenceTags } from '../evidenceTags.ts'

const maxBytes = 4 * 1024 * 1024,
  maxRows = 1000,
  maxColumns = 256
const keys = Object.keys(fields) as Field[]
const own = (key: string): key is Field => Object.hasOwn(fields, key)
const forbidden = new Set(['constructor', 'prototype', '__proto__'])
function safe(path: string) {
  if (
    !path ||
    path.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    path.split(/[.\[\]]/).some((s) => forbidden.has(s.trim()))
  )
    throw new Error('字段路径无效或含保留名称')
  return path
}
type Raw = { line: number; data: Map<string, unknown> }
function checkRows(n: number) {
  if (n > maxRows) throw new Error('每批最多导入 1000 行数据')
}
function invalid(line: number, reason: string): never {
  throw new Error('第 ' + line + ' 行：' + reason)
}

export function separator(first: string, profile: EvidenceProfile) {
  const char = profile.delimiter === '\\t' ? '\t' : profile.delimiter
  if (char) {
    if (char.length !== 1 || /["\r\n\0]/.test(char)) throw new Error('分隔符应为单个字符，不能使用引号或换行')
    return char
  }
  if (profile.format === 'tsv') return '\t'
  const count = new Map<string, number>()
  let quoted = false
  for (const ch of first) {
    if (ch === '"') quoted = !quoted
    else if (!quoted && ',\t;|，；'.includes(ch)) count.set(ch, (count.get(ch) ?? 0) + 1)
  }
  const top = [...count].sort((a, b) => b[1] - a[1])
  if (top.length > 1 && top[0][1] === top[1][1]) throw new Error('检测到多个可能的分隔符，请指定分隔符')
  return top[0]?.[0] ?? ','
}

export function delimited(text: string, delimiter: string) {
  const rows: Raw[] = []
  let header: string[] | undefined
  let line = 1,
    start = 1,
    cell = '',
    quoted = false,
    closed = false,
    record: string[] = [],
    empty = true
  const finish = () => {
    if (!empty) {
      record.push(cell)
      if (!header) {
        header = record.map((h) => safe(h.trim()))
        if (new Set(header).size !== header.length) invalid(start, '列名重复，请修改表头')
      } else {
        if (record.length !== header.length) invalid(start, '列数与表头不一致')
        checkRows(rows.length + 1)
        rows.push({ line: start, data: new Map(header.map((key, i) => [key, record[i]])) })
      }
    }
    record = []
    cell = ''
    closed = false
    empty = true
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n') line++
    if (quoted) {
      if (ch !== '"') cell += ch
      else if (text[i + 1] === '"') {
        cell += '"'
        i++
      } else {
        quoted = false
        closed = true
      }
      continue
    }
    if (ch === '\n') {
      finish()
      start = line
      continue
    }
    if (ch === delimiter) {
      if (record.length >= maxColumns - 1) invalid(start, '输入字段过多')
      record.push(cell)
      cell = ''
      closed = false
      empty = false
    } else if (ch === '"') {
      if (cell || closed) invalid(line, '引号位置无效')
      quoted = true
      empty = false
    } else if (closed) {
      if (!/\s/.test(ch)) invalid(line, '引号后有多余字符')
    } else {
      if (!/\s/.test(ch)) empty = false
      cell += ch
    }
  }
  if (quoted) invalid(start, '引号未闭合')
  finish()
  return rows
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function unwrap(root: unknown, path: string | undefined, line: number) {
  if (path && path !== '$') {
    let item = root
    for (const key of safe(path)
      .replace(/^\$\./, '')
      .replace(/\[(\d+)\]/g, '.$1')
      .split('.')) {
      if (!key || (!object(item) && !Array.isArray(item)) || !Object.hasOwn(item, key))
        invalid(line, '找不到配置的行路径')
      item = (item as Record<string, unknown>)[key]
    }
    return item
  }
  if (!object(root) || path === '$') return root
  const envelopes = Object.keys(root).filter(
    (k) =>
      ['rows', 'data', 'records', 'logs', 'items', 'events', 'results'].includes(k) && Array.isArray(root[k]),
  )
  if (envelopes.length > 1) invalid(line, '找到多个数组，请指定行路径')
  return envelopes.length ? root[envelopes[0]] : root
}
function jsonRows(text: string, path: string | undefined, lines: boolean, tagColumn?: string) {
  const rows: Raw[] = []
  function add(input: unknown, line: number) {
    const body = unwrap(input, path, line)
    const items = Array.isArray(body) ? body : [body]
    if (lines && !items.length) invalid(line, '日志行中没有数据')
    checkRows(rows.length + items.length)
    items.forEach((item, i) => {
      const index = lines ? line : i + 1
      if (!object(item)) invalid(index, '每行必须为 JSON 对象')
      const data = new Map<string, unknown>()
      function visit(node: Record<string, unknown>, prefix: string, depth: number) {
        if (depth > 12) invalid(index, '嵌套字段层数超过上限')
        for (const [key, value] of Object.entries(node)) {
          const column = safe(prefix + safe(key))
          // A mapped tag field is a leaf. Reject a nested object instead of
          // silently flattening it into unrelated fields such as reply or id.
          if (
            object(value) &&
            !(tagColumn === undefined
              ? names.get('ontologyTags')!.has(norm(key.split('.').at(-1)!))
              : tagColumn === column)
          )
            visit(value, column + '.', depth + 1)
          else {
            if (data.has(column)) invalid(index, '嵌套字段路径重复')
            if (data.size >= maxColumns) invalid(index, '输入字段过多')
            data.set(column, value)
          }
        }
      }
      visit(item, '', 1)
      rows.push({ line: index, data })
    })
  }
  if (lines) {
    const parts = text.split('\n')
    for (const [i, raw] of parts.entries()) {
      if (!raw.trim()) continue
      const pos = raw.indexOf('{')
      if (pos < 0) invalid(i + 1, '找不到 JSON 日志对象')
      let value: unknown
      try {
        value = JSON.parse(raw.slice(pos))
      } catch {
        invalid(i + 1, 'JSON 日志格式无效')
      }
      add(value, i + 1)
    }
  } else {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error('JSON 格式无效，请检查数组与引号')
    }
    add(value, 1)
  }
  return rows
}

const aliases: Partial<Record<Field, string>> = {
  sampleId: 'sample|caseId|sampleKey|样本编号|样本号|样本标识|用例编号|样例ID|样本ID',
  sessionId: 'session|conversationId|callId|会话编号|会话ID|会话号|通话ID|通话编号',
  turnId: 'turn|roundId|messageId|轮次编号|轮次ID|轮次号|消息ID',
  audioId: 'recordingId|audioKey|音频编号|音频ID|录音ID',
  traceId: 'trace|traceKey|链路ID|追踪ID',
  ontologyTags: 'ontology_tags|entityTags|实体标签',
  userText: 'utterance|customerText|userQuery|用户输入|用户原话',
  reference:
    'referenceText|refText|groundTruth|expectedText|expectedTranscript|标准文本|参考文本|标注文本|正确文本|原文',
  transcript: 'asrText|recognizedText|asrResult|识别结果|识别文本|转写结果|转写文本|ASR文本',
  intent: 'actualIntent|intents|predictedIntent|意图|识别意图|实际意图',
  expectedIntent: 'referenceIntent|expectedIntents|targetIntent|标准意图|期望意图',
  reply: 'responseText|answer|actualReply|回复|回复文本|实际回复',
  expectedReply: 'expectedAnswer|referenceReply|标准回复|期望回复',
  interrupted: 'bargeIn|wasInterrupted|isInterrupted|是否打断|发生打断|已打断',
  expectedInterrupt: 'shouldInterrupt|预期打断|应打断|期望打断',
  success: 'ok|passed|是否成功|成功',
  ivrPath: 'ivrRoute|按键路径|IVR路径|实际IVR路径',
  expectedIvrPath: 'targetIvrPath|预期按键路径|期望IVR路径',
  ivrAbandoned: 'abandoned|IVR放弃|中途放弃',
  transferred: 'humanTransfer|转人工|是否转人工',
  interruptType: 'bargeInType|打断类型|实际打断类型',
  expectedInterruptType: 'expectedBargeInType|期望打断类型',
  tool: 'toolName|toolCall|工具|实际工具|调用工具',
  expectedTool: 'expectedToolName|期望工具|目标工具',
  taskSuccess: 'taskOk|任务成功|任务是否成功',
  userStartMs: 'speechStartMs|vadStartMs|说话开始|用户开始|用户开口',
  userEndMs: 'speechEndMs|vadEndMs|说话结束|用户结束|用户说完',
  asrFinalMs: 'asrEndMs|asrCompletedMs|识别结束|ASR完成|ASR终稿',
  intentMs: 'intentAtMs|intentRecognizedMs|意图识别完成|意图完成',
  modelCallId: 'llmCallId|modelRequestId|modelSpanId|gen_ai.response.id|模型请求ID',
  modelName: 'model|modelId|llmModel|model.name|gen_ai.response.model|模型名',
  modelLatencyMs: 'modelDurationMs|llmDurationMs|llmLatencyMs|模型耗时',
  modelSuccess: 'llmSuccess|modelOk|模型调用是否成功',
  inputTokens: 'prompt_tokens|gen_ai.usage.input_tokens|输入Token数',
  outputTokens: 'completion_tokens|gen_ai.usage.output_tokens|输出Token数',
  firstTokenMs: 'llmFirstTokenMs|首字时间|首Token|首字',
  ttsStartMs: 'ttsBeginMs|合成开始|TTS开始',
  playStartMs: 'playbackStartMs|audioStartMs|播放开始|开始播报',
  playEndMs: 'playbackEndMs|audioEndMs|播放结束|结束播报',
  bargeInMs: 'interruptAtMs|interruptMs|打断时间|插话时间',
  stopMs: 'playbackStopMs|audioStopMs|停止播放|停播时间',
  ivrStartMs: 'IVR开始|IVR进入',
  ivrEndMs: 'IVR结束|IVR退出',
  responseMs: 'responseTimeMs|responseLatencyMs|响应时间|响应耗时|响应延迟',
  asrLatencyMs: 'asrDurationMs|ASR时延|ASR耗时|识别耗时',
  interruptLatencyMs: 'bargeInLatencyMs|打断时延|打断耗时|打断延迟',
  event: 'eventName|eventType|事件|事件名|事件类型',
  timestamp: 'time|ts|at|eventTime|timeMs|timestampMs|@timestamp|时间|时间戳|事件时间',
}
const booleanKeys = new Set<Field>([
  'modelSuccess',
  'interrupted',
  'expectedInterrupt',
  'success',
  'ivrAbandoned',
  'transferred',
  'taskSuccess',
])
const ids = new Set<Field>(['sampleId', 'sessionId', 'traceId', 'audioId', 'turnId', 'modelCallId'])
const textKeys = new Set<Field>(['userText', 'reference', 'transcript', 'reply', 'expectedReply'])
const arrays = new Set<Field>([
  'intent',
  'expectedIntent',
  'ivrPath',
  'expectedIvrPath',
  'tool',
  'expectedTool',
])
const norm = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
const timeKey = (name: Field) => name.endsWith('Ms') || name === 'timestamp'
function options(key: Field) {
  const list = [key, fields[key], ...(aliases[key]?.split('|') ?? [])]
  return new Set(
    list.flatMap((s) => {
      const word = norm(s)
      if (!timeKey(key)) return [word]
      const unitless = word.replace(/(?:毫秒|ms)$/, '')
      return [
        word,
        ...(['intent', 'bargein'].includes(unitless) ? [] : [unitless]),
        unitless + 'ms',
        unitless + '毫秒',
        ...(unitless === 'intent' ? [] : [unitless + 's']),
        unitless + '秒',
      ]
    }),
  )
}
const names = new Map(keys.map((key) => [key, options(key)]))
const eventFields = new Map<string, Field>()
for (const key of keys)
  if (key.endsWith('Ms')) {
    for (const word of names.get(key)!) eventFields.set(word.replace(/ms$/, ''), key)
  }
for (const [word, key] of Object.entries({
  'audio.speech.started': 'userStartMs',
  'audio.speech.stopped': 'userEndMs',
  'model.first_token': 'firstTokenMs',
  'runtime.interrupted': 'bargeInMs',
  'vad.speech_start': 'userStartMs',
  'vad.speech_end': 'userEndMs',
  'asr.completed': 'asrFinalMs',
  'intent.recognized': 'intentMs',
  'intent.matched': 'intentMs',
  'llm.first_token': 'firstTokenMs',
  'tts.started': 'ttsStartMs',
  'playback.started': 'playStartMs',
  'playback.ended': 'playEndMs',
  'playback.stopped': 'stopMs',
  interrupted: 'bargeInMs',
  interrupt: 'bargeInMs',
  'ivr.enter': 'ivrStartMs',
  'ivr.exit': 'ivrEndMs',
}))
  eventFields.set(norm(word), key as Field)

function number(value: unknown, line: number, key: string) {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))
  )
    invalid(line, key + ' 必须为数字')
  const n = Number(value)
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) invalid(line, key + ' 数值超出范围')
  return n
}
function blank(value: unknown) {
  return value == null || (typeof value === 'string' && !value.trim())
}
function parseValue(key: Field, value: unknown, line: number, unit: EvidenceProfile['unit']) {
  const title = fields[key]
  if (key === 'ontologyTags') {
    try {
      return normalizeEvidenceTags(value)
    } catch (error) {
      invalid(line, (error as Error).message)
    }
  }
  if (key === 'inputTokens' || key === 'outputTokens') {
    const count = number(value, line, title)
    if (!Number.isSafeInteger(count) || count < 0) invalid(line, title + ' 必须是非负整数')
    return count
  }
  if (timeKey(key)) {
    if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value.trim())) {
      const at = Date.parse(value)
      if (!Number.isFinite(at) || at < 0) invalid(line, title + ' 时间格式无效')
      return at
    }
    const ms = number(value, line, title) * (unit === 's' ? 1000 : 1)
    if (ms < 0 || ms > Number.MAX_SAFE_INTEGER) invalid(line, title + ' 时间超出范围')
    return ms
  }
  if (booleanKeys.has(key)) {
    const token = String(value).trim().toLowerCase()
    if (Array.isArray(value)) invalid(line, title + ' 必须为布尔值')
    if (['true', '1', 'yes', 'y', '是', '成功', '通过', '已打断', '打断'].includes(token)) return true
    if (['false', '0', 'no', 'n', '否', '失败', '未通过', '未打断'].includes(token)) return false
    invalid(line, title + ' 必须为布尔值')
  }
  if (arrays.has(key) && Array.isArray(value)) {
    if (
      !value.every(
        (s) => (typeof s === 'string' && s.trim()) || (typeof s === 'number' && Number.isSafeInteger(s)),
      )
    )
      invalid(line, title + ' 列表无效')
    value = value.map((s) => String(s).trim()).join(',')
  }
  if (ids.has(key) && typeof value === 'number' && Number.isSafeInteger(value)) value = String(value)
  if (typeof value !== 'string') invalid(line, title + ' 必须为文本')
  if (ids.has(key) && /[\u0000-\u001f\u007f]/.test(value)) invalid(line, title + ' 不能包含控制字符')
  const limit = ids.has(key) ? 128 : textKeys.has(key) ? 4000 : 500
  if (value.trim().length > limit) invalid(line, title + ' 超过 ' + limit + ' 字符')
  return value.trim()
}
const dictionary = new Map<string, Set<Field>>()
for (const [key, tokens] of names) {
  for (const token of tokens) {
    const set = dictionary.get(token) ?? new Set<Field>()
    set.add(key)
    dictionary.set(token, set)
  }
}
function candidates(column: string) {
  const parts = column.split('.')
  for (let i = 0; i < parts.length; i++) {
    const set = dictionary.get(norm(parts.slice(i).join('.')))
    // A generic leaf named "tags" must not become ontologyTags merely
    // because its enclosing object is called "entity" or "ontology".
    if (set && (!set.has('ontologyTags') || i === parts.length - 1)) return set
  }
}
const payloads = new Map<string, Field>([
  ['asrfinal', 'transcript'],
  ['asrcompleted', 'transcript'],
  ['asrresult', 'transcript'],
  ['asrtext', 'transcript'],
  ['intentrecognized', 'intent'],
  ['intentfinal', 'intent'],
  ['llmcompleted', 'reply'],
  ['replyfinal', 'reply'],
  ['ivrpath', 'ivrPath'],
  ['toolcalled', 'tool'],
  ['taskcompleted', 'taskSuccess'],
])
function parseTable(text: string, profile: EvidenceProfile) {
  let format = profile.format
  const first = text.match(/^[^\n]*\S[^\n]*/m)?.[0]?.trim() ?? ''
  if (format === 'auto') {
    if (!profile.delimiter && (first.startsWith('{') || first.startsWith('[') || first.includes('{"'))) {
      try {
        JSON.parse(text)
        format = 'json'
      } catch {
        format = 'jsonl'
      }
    } else format = 'csv'
  }
  if (format === 'json' || format === 'jsonl')
    return { format, raw: jsonRows(text, profile.path, format === 'jsonl', profile.mapping?.ontologyTags) }
  if (format !== 'csv' && format !== 'tsv') throw new Error('不支持的输入格式')
  const sep = separator(first, profile)
  return { format: sep === '\t' ? 'tsv' : 'csv', raw: delimited(text, sep) }
}

export function parseEvidence(content: string, profile: EvidenceProfile) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > maxBytes)
    throw new Error('输入内容不能超过 4 MiB')
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text.trim()) throw new Error('请提供待导入的数据')
  if (profile.unit !== undefined && !['ms', 's'].includes(profile.unit))
    throw new Error('时间单位仅支持 ms 或 s')
  const { format, raw } = parseTable(text, profile)
  if (!raw.length) throw new Error('没有可导入的数据行')
  const all = new Set<string>()
  for (const { data } of raw)
    for (const column of data.keys()) {
      all.add(column)
      if (all.size > maxColumns) throw new Error('输入字段过多')
    }
  const columns = [...all],
    used = new Set<string>()
  const mapping: Partial<Record<Field, string>> = {}
  const manual = profile.mapping ?? {}
  for (const [key, column] of Object.entries(manual)) {
    if (!own(key) || typeof column !== 'string') throw new Error('映射目标字段无效')
    if (!column) continue
    if (!all.has(safe(column))) throw new Error('未找到映射列：' + fields[key])
    mapping[key] = column
    used.add(column)
  }
  const custom = profile.custom ?? []
  if (custom.length > 8 || new Set(custom.map((m) => m.key)).size !== custom.length)
    throw new Error('扩展指标最多 8 项且标识不能重复')
  for (const metric of custom) {
    safe(metric.key)
    if (!all.has(safe(metric.column))) throw new Error('未找到扩展指标列：' + metric.key)
    used.add(metric.column)
  }
  const matches = new Map<Field, string[]>()
  for (const column of columns) {
    if (used.has(column)) continue
    const found = candidates(column)
    if (!found || found.size !== 1) continue
    const [key] = found
    if (!Object.hasOwn(manual, key)) matches.set(key, [...(matches.get(key) ?? []), column])
  }
  for (const [key, list] of matches) {
    if (list.length !== 1) continue
    mapping[key] = list[0]
    used.add(list[0])
  }
  const events = new Map<string, Field>()
  for (const [event, key] of Object.entries(profile.events ?? {})) {
    if (!own(key) || !key.endsWith('Ms')) throw new Error('事件必须映射到时间字段')
    events.set(safe(event), key)
  }
  const values = columns.filter(
    (c) => !used.has(c) && ['value', '事件值', '值'].includes(norm(c.split('.').at(-1)!)),
  )
  const valueColumn = values.length === 1 ? values[0] : undefined
  const selected = Object.entries(mapping) as [Field, string][]
  const rows = raw.map(({ data, line }) => {
    const row: EvidenceRow = {}
    function assign(key: Field, value: unknown) {
      if (key === 'ontologyTags' ? value == null : blank(value)) return
      const parsed = parseValue(key, value, line, profile.unit)
      if (parsed !== '') Object.assign(row, { [key]: parsed })
    }
    for (const [key, column] of selected) assign(key, data.get(column))
    if (row.event) {
      const event = norm(row.event)
      const stage = events.get(row.event) ?? eventFields.get(event)
      const value = valueColumn ? data.get(valueColumn) : undefined
      const auto = (key: Field) => !Object.hasOwn(manual, key) && row[key] === undefined
      function useValue(key: Field) {
        if (valueColumn && !blank(value) && auto(key)) {
          assign(key, value)
          used.add(valueColumn)
        }
      }
      if (stage && auto(stage)) {
        if (['responseMs', 'asrLatencyMs', 'interruptLatencyMs'].includes(stage)) useValue(stage)
        else if (row.timestamp !== undefined) Object.assign(row, { [stage]: row.timestamp })
      }
      const payload =
        payloads.get(event) ??
        (stage === 'asrFinalMs' ? 'transcript' : stage === 'intentMs' ? 'intent' : undefined)
      if (payload) useValue(payload)
    }
    for (const metric of custom) {
      const value = data.get(metric.column)
      if (!blank(value)) {
        row.custom ??= {}
        row.custom[metric.key] = number(value, line, metric.key)
      }
    }
    return row
  })
  const types = new Map<string, string>()
  for (const { data } of raw) {
    for (const [column, value] of data) {
      const next = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
      const prior = types.get(column)
      types.set(column, prior && prior !== next ? 'mixed' : next)
    }
  }
  return {
    format,
    columns,
    columnTypes: Object.fromEntries(types),
    mapping,
    rows,
    ignored: columns.filter((col) => !used.has(col)),
  }
}
