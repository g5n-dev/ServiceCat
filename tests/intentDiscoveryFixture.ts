import type { DiscoveryState } from '../intentDiscovery.ts'
import type { environment } from './httpFixture.ts'

export const path = '/quality/discovery'
export const settings = path + '/settings'
export const run = path + '/run'
export const minute = 60000
export const interval = 20 * minute
type Env = Awaited<ReturnType<typeof environment>>

export async function examples(env: Pick<Env, 'guest'>) {
  for (const texts of [['发票怎么开', '怎么开发票'], ['我想开个发票']]) {
    const { id } = await env.guest.call('/sessions', {}, 201)
    for (const text of texts) await env.guest.call('/sessions/' + id + '/messages', { text })
  }
}
export const read = (env: Env): Promise<DiscoveryState> => env.admin.call(path)
