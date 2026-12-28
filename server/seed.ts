import { defaultCards, cardForTask } from '../cards.ts'
import { defaultInterruption } from '../speech.ts'
import type { State, Session, Capability, IntentRule, Flow, Version } from '../shared.ts'
import { randomUUID } from 'node:crypto'

const registry: [string, string, string, string[], Capability['risk'], number][] = [
  [
    'order.query',
    '订单查询',
    '按订单号查询订单详情和发货状态',
    ['订单', '发货', '查单', 'order status'],
    'low',
    20,
  ],
  [
    'logistics.query',
    '物流查询',
    '查询包裹位置及配送进度',
    ['物流', '快递', '到哪', '配送', '什么时候到', '包裹', 'track'],
    'low',
    60,
  ],
  [
    'order.cancel',
    '取消订单',
    '仅在审批通过且订单未发货时取消',
    ['取消', '退单', '不要这单', 'cancel order'],
    'high',
    80,
  ],
  [
    'order.address',
    '修改地址',
    '为未发货订单变更收货地址',
    ['改地址', '修改地址', '换地址', '收货地址', '地址改'],
    'medium',
    70,
  ],
  ['order.refund', '申请退款', '提交退款请求并核验结果', ['退款', '退货', 'refund'], 'high', 80],
  [
    'knowledge.query',
    '知识咨询',
    '检索智能体专属知识',
    ['营业时间', '工作时间', '售后政策', '保修', '运费', '包邮'],
    'low',
    30,
  ],
  ['human.transfer', '转接人工', '将会话交给人工客服', ['人工', '找客服', '真人', '转接'], 'low', 90],
]
const flow: Flow = {
  id: 'order-service',
  name: '订单服务流程',
  enabled: true,
  nodes: [
    { id: 'start', type: 'trigger', x: 30, y: 82, label: '接收客户意图', value: '*' },
    { id: 'if', type: 'condition', x: 306, y: 82, label: '是否取消订单', value: 'order.cancel' },
    { id: 'check', type: 'approval', x: 580, y: 20, label: '人工审批', value: '' },
    { id: 'call', type: 'capability', x: 580, y: 250, label: '调用匹配能力', value: '' },
    { id: 'reply', type: 'reply', x: 854, y: 250, label: '反馈执行结果', value: '{{result}}' },
  ],
  edges: [
    { id: 'e1', source: 'start', target: 'if' },
    { id: 'e2', source: 'if', target: 'check', branch: 'yes' },
    { id: 'e3', source: 'if', target: 'call', branch: 'no' },
    { id: 'e4', source: 'check', target: 'call' },
    { id: 'e5', source: 'call', target: 'reply' },
  ],
}
export function version(state: State, note: string): Version {
  const { policy, agents, rules, flows, interruption } = state
  return structuredClone({
    id: randomUUID(),
    createdAt: Date.now(),
    policy,
    agents,
    rules,
    flows,
    interruption,
    note,
  })
}
// Upgrade only the original fixture reply, even if the demo conversation
// has since received new messages. Never reconstruct real historical replies.
export function attachDemoCard(state: State) {
  const session = state.sessions.find((s) => s.demo && s.id === 'SC-8216')
  if (!session) return
  const job = state.tasks.find(
    (t) => t.sessionId === session.id && t.id === 'task-SC-8216' && t.capabilityId === 'logistics.query',
  )
  if (!job) return
  const message = session.messages.find(
    (m) => m.role === 'assistant' && m.createdAt >= job.updatedAt && m.createdAt - job.updatedAt < 1000,
  )
  if (message && !message.card) message.card = cardForTask(state, job)
}
export function seed(demos: boolean, tenantId = 'default'): State {
  const rules: IntentRule[] = registry.map(([type, name, , keywords, risk, priority]) => ({
    id: type,
    type,
    name,
    keywords,
    risk,
    priority,
    enabled: true,
    capabilityId: type,
  }))
  const capabilities: Capability[] = registry.map(([id, name, description, , risk]) => ({
    id,
    name,
    description,
    risk,
    kind: 'builtin',
    timeoutMs: 10000,
    idempotent: true,
    enabled: true,
  }))
  const state: State = {
    cards: defaultCards(),
    interruption: structuredClone(defaultInterruption),
    rules,
    capabilities,
    models: [],
    agents: [
      {
        id: 'mia',
        name: '小喵客服',
        description: '电商售前与售后服务',
        prompt:
          '你是小喵，负责回答客户的咨询。用简洁、自然的中文回复，每次不超过三句。只根据已获取的信息回答，不能编造订单、承诺补偿或声称完成未执行的操作。',
        knowledge: '在线客服工作时间为每天 9:00 至 21:00。订单满 99 元免运费。耳机保修期一年。',
        modelId: '',
        capabilityIds: capabilities.map((c) => c.id),
        enabled: true,
      },
    ],
    sessions: [],
    tasks: [],
    events: [],
    policy: {
      minConfidence: 0.65,
      approval: 'write',
      timeoutMs: 10000,
      retries: 1,
      allowInterrupt: true,
      allowPredict: true,
      maxConcurrent: 4,
    },
    flows: [structuredClone(flow)],
    versions: [],
    settings: {
      workspace: '默认工作空间',
      operator: '客服',
      budget: 0,
      inputPrice: 0,
      outputPrice: 0,
      retentionDays: 30,
    },
    evaluations: [
      ['帮我查一下昨天的订单', 'order.query'],
      ['订单 SC20260519 物流到哪里了', 'logistics.query'],
      ['帮我取消订单 SC20260518', 'order.cancel'],
      ['找人工客服', 'human.transfer'],
      ['耳机保修多久', 'knowledge.query'],
      ['可以开电子发票吗', 'unknown'],
    ].map(([text, expected]) => ({ id: randomUUID(), agentId: 'mia', text, expected })),
  }
  state.versions.push(version(state, '初始工作空间'))
  if (!demos) return state
  const demosAt = Date.now() - 60000
  const visitors: [string, number, Session['channel'], Session['status'], string, string[], number][] = [
    [
      '林晓雨',
      44,
      'chat',
      'active',
      'logistics.query',
      [
        '你好，想问下我的快递到哪了？',
        '您好，我是小喵。请提供订单号，我帮您查询物流进度。',
        '订单号是 SC20260519，明天能收到吗？',
        '您的包裹已到达杭州转运中心，预计明天送达。请留意快递员的电话。',
      ],
      0,
    ],
    ['陈宇航', 32, 'phone', 'active', 'order.query', ['想查一下昨天的订单发货了吗？'], 2],
    [
      '苏晴',
      68,
      'wechat',
      'human',
      'order.refund',
      ['我想申请退款，可以帮我处理吗？', '您好，请问是哪一笔订单？', '就是上周买的蓝牙音箱。'],
      1,
    ],
    ['周明远', 52, 'voice', 'active', 'order.address', ['收货地址填错了，还能改吗？'], 0],
    [
      '许安然',
      49,
      'chat',
      'active',
      'knowledge.query',
      ['耳机的保修期是多久？', '耳机保修期为一年。', '好的，谢谢你！'],
      0,
    ],
    ['吴先生', 22, 'phone', 'ended', 'unknown', ['发票可以重新开吗？'], 0],
    [
      '唐可心',
      23,
      'wechat',
      'ended',
      'knowledge.query',
      ['请问多少金额可以包邮？', '订单满 99 元就可以包邮。'],
      0,
    ],
    [
      '江一帆',
      11,
      'chat',
      'ended',
      'order.query',
      ['我昨天买的商品发货了吗？', '昨天的订单还在准备发货。'],
      0,
    ],
    ['顾悦', 65, 'voice', 'ended', 'unknown', ['我有两张优惠券，可以一起用吗？'], 0],
  ]
  visitors.forEach(([name, avatar, channel, status, type, texts, unread], i) => {
    const updatedAt = demosAt - [0, 2, 4, 8, 12, 17, 26, 39, 52][i] * 60000
    const id = 'SC-' + (8216 - i),
      intentId = 'intent-' + id,
      taskId = 'task-' + id,
      ts = updatedAt - 865
    const messages = texts.map((text, k) => ({
      id: randomUUID(),
      text,
      role: k % 2 ? ('assistant' as const) : ('user' as const),
      createdAt: updatedAt - (texts.length - 1 - k) * 19000,
    }))
    const rule = rules.find((r) => r.type === type)
    const entities: Record<string, string> = i === 0 ? { orderId: 'SC20260519' } : {}
    const done = [0, 4, 6, 7].includes(i)
    const intent = {
      id: intentId,
      type,
      revision: i === 0 ? 3 : 1,
      confidence: rule?.type?.length ? (i === 0 ? 0.96 : 0.91) : 0,
      status: !rule ? 'unknown' : done ? 'completed' : 'missing',
      entities,
      risk: rule?.risk || 'low',
      capabilityId: rule?.capabilityId,
      createdAt: ts,
    }
    const session: Session = {
      id,
      name,
      agentId: 'mia',
      avatar: '/avatars/' + avatar + '.jpg',
      demo: true,
      channel,
      status,
      createdAt: messages[0].createdAt - 1800,
      updatedAt,
      unread,
      messages,
      intents: [intent],
    }
    state.sessions.push(session)
    const result =
      i === 0
        ? {
            orderId: 'SC20260519',
            carrier: '顺丰速运',
            tracking: 'SF1438270965210',
            location: '杭州转运中心',
            status: '运输中',
            eta: '预计明天送达',
          }
        : { text: texts[1] }
    if (done)
      state.tasks.push({
        id: taskId,
        sessionId: id,
        intentId,
        capabilityId: type,
        status: 'completed',
        createdAt: ts + 205,
        updatedAt: ts + 491,
        attempts: 1,
        input: entities,
        result,
      })
    const events: [string, number, Record<string, unknown>][] = [
      ['message.received', 0, { channel }],
      ['intent.recognized', 86, { type, confidence: intent.confidence }],
      ['policy.evaluated', 118, { risk: intent.risk }],
    ]
    if (done)
      events.push(
        ['capability.matched', 147, { name: rule!.name }],
        ['execution.dispatched', 205, { input: entities }],
        ['execution.completed', 491, { result, durationMs: 286 }],
        ['response.generated', 865, { durationMs: 374 }],
      )
    for (const [type, ms, data] of events)
      state.events.push({
        id: randomUUID(),
        tenantId,
        agentId: 'mia',
        sessionId: id,
        intentId,
        taskId: done && ms >= 205 ? taskId : undefined,
        traceId: 'trace-' + id,
        time: ts + ms,
        type,
        version: 1,
        data,
      })
  })
  attachDemoCard(state)
  state.events.sort((a, b) => a.time - b.time)
  return state
}
