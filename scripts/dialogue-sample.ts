import { expect, type APIRequestContext } from '@playwright/test'
import type { Flow, State } from '../shared.ts'
import type { Ontology } from '../ontology.ts'

// Only used with disposable local workspaces. Install an example through
// the same operations available to an administrator, including the flow,
// manually linked product and opening customer message.
export async function prepareDialogue(request: APIRequestContext, prefix: string) {
  const api = prefix + '/api'
  async function post<T>(path: string, data: unknown): Promise<T> {
    const response = await request.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBeTruthy()
    return response.json()
  }
  const state = async (): Promise<State> => (await request.get(api + '/state')).json()
  const flow: Flow = {
    id: 'order-service',
    name: '订单服务流程',
    enabled: true,
    nodes: [
      { id: 'start', type: 'trigger', x: 0, y: 0, label: '接收客户请求', value: '*' },
      { id: 'verify', type: 'condition', x: 240, y: 0, label: '核对订单号', value: 'orderId=SC20260519' },
      { id: 'tool', type: 'capability', x: 480, y: 0, label: '调用订单服务', value: '' },
      { id: 'reply', type: 'reply', x: 720, y: 0, label: '回复客户', value: '{{result}}' },
    ],
    edges: [
      { id: 'check', source: 'start', target: 'verify' },
      { id: 'accepted', source: 'verify', target: 'tool', branch: 'yes' },
      { id: 'fallback', source: 'verify', target: 'tool', branch: 'no' },
      { id: 'answer', source: 'tool', target: 'reply' },
    ],
  }
  const agent = (await state()).agents.find((a) => a.id === 'mia')!
  await post('/flows', flow)
  await post('/agents', { ...agent, id: 'service', name: '小喵客服', flowId: flow.id })
  const graph = '/knowledge/ontology'
  const product = '银杉耳机'
  const node = async (name: string, type: string, description: string) => {
    const network = await post<Ontology>(graph + '/nodes', { name, type, description })
    return network.nodes.find((n) => n.name === name)!.id
  }
  const headset = await node(product, 'product', '无线耳机。物流查询、寄修和补寄记录均可由原订单号定位。')
  const repair = await node('售后寄修', 'process', '核对原订单和售后凭证。')
  const voucher = await node('签收凭证', 'concept', '快递公司提供的签收记录。')
  const rule = await node('补寄规则', 'policy', '补寄前核对签收记录，已发货的订单交由人工复核。')
  const network = await post<Ontology>(graph + '/edges', { from: rule, to: voucher, type: 'requires' })
  const shipping = network.nodes.find((n) => n.name === '物流查询' && n.type === 'intent')!.id
  await post(graph + '/edges', { from: rule, to: headset, type: 'appliesTo' })
  await post(graph + '/edges', { from: repair, to: headset, type: 'appliesTo' })
  await post(graph + '/edges', { from: shipping, to: headset, type: 'related' })
  await post(graph + '/edges', { from: repair, to: voucher, type: 'requires' })
  const { id } = await post<{ id: string }>('/sessions', {
    agentId: 'service',
    channel: 'chat',
    name: '林女士',
  })
  const say = (text: string, partial = false) =>
    post('/sessions/' + id + (partial ? '/partial' : '/messages'), { text })
  await say('我想修改收货地址')
  return { id, say, state, product }
}

// Use only with a new, disposable workspace. The child has a higher
// priority than its parent and independent work can overtake the approval.
export const nestedRequest = '我要查订单 SC20260518，然后修改地址到杭州市文三路88号，再查物流，另外营业时间'
export const partialRequest = '我要查订单 SC20260518，然后修改地址到杭州市文三路88号'
export const speechFirst = '营业时间，另外' + partialRequest + '，再查物流'
export async function prepareSchedule(request: APIRequestContext, prefix: string) {
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await request.get(api + '/state')).json()
  const post = async (path: string, data: unknown) => {
    const res = await request.post(api + path, { data })
    expect(res.ok(), path + ' ' + res.status()).toBeTruthy()
    return res.json()
  }
  const base = (await state()).rules
  await post('/rules/priority/apply', {
    base,
    rules: base.map(({ id, priority }) => ({
      id,
      priority: id === 'order.query' ? 50 : priority,
      parentId:
        id === 'order.address' ? 'order.query' : id === 'logistics.query' ? 'order.address' : undefined,
    })),
  })
  const { id } = await post('/sessions', { name: '叶女士', agentId: 'mia', channel: 'chat' })
  const say = (text: string, draft = false) =>
    post('/sessions/' + id + (draft ? '/partial' : '/messages'), { text })
  const url = prefix + '/studio#sessions/' + id
  return { id, post, say, url, state }
}
