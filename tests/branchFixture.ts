import { expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Session } from '../conversation'

export async function branchFixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const post = async (path: string, data: object) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok()).toBeTruthy()
    return res.json()
  }
  const start = async (name: string) => (await post('', { agentId: 'mia', name })).id as string
  const say = async (id: string, text: string) => {
    await post('/' + id + '/messages', { text })
  }
  async function fork(id: string, n: number) {
    const state = await (await page.request.get(prefix + '/api/state')).json()
    const s = state.sessions.find((v: Session) => v.id === id) as Session
    const message = s.messages.filter((m) => m.role === 'user')[n - 1]
    return (await post('/' + id + '/fork', { messageId: message.id })).id as string
  }
  const a = await start('父会话')
  await say(a, '你好')
  await say(a, '查订单 SC20260519')
  await say(a, '父会话结尾')
  const other = await start('无关的会话')
  await say(other, '你好')
  const b = await fork(a, 1)
  await say(b, '营业时间')
  await say(b, '申请人工服务')
  const c = await fork(b, 2)
  await say(c, '修改地址')
  return { prefix, a, b, c, fork, say }
}
