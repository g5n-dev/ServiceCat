import { createHmac } from 'node:crypto'

export type CardTarget = {
  provider: 'feishu' | 'wecom'
  webhook: string
  secret?: string
}

export type MissionCard = {
  event: 'assigned' | 'reassigned' | 'reminder' | 'disputed' | 'completed' | 'test'
  title: string
  url: string
  count: number
  note: string
}

export class MissionCardError extends Error {}

// Match the original string, before URL normalization. Each endpoint has exactly
// one variable part; no alternate host, userinfo, port, query or trailing path.
const endpoints = {
  feishu: /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9_-]{8,128}$/,
  wecom: /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[a-zA-Z0-9_-]{8,128}$/,
}

export function validateTarget(target: CardTarget): void {
  if (
    !target ||
    (target.provider !== 'feishu' && target.provider !== 'wecom') ||
    typeof target.webhook !== 'string' ||
    !endpoints[target.provider].test(target.webhook)
  ) {
    throw new MissionCardError('请填写对应平台的官方机器人 Webhook 地址')
  }
  if (
    target.secret !== undefined &&
    (typeof target.secret !== 'string' || target.secret.length > 256 || /[\s\p{C}]/u.test(target.secret))
  ) {
    throw new MissionCardError('机器人签名密钥格式无效')
  }
  if (target.provider === 'wecom' && target.secret) {
    throw new MissionCardError('企业微信群机器人不使用签名密钥')
  }
}

const events = {
  assigned: ['新挑战已分发', '开始评测', 'blue'],
  reassigned: ['挑战已转派', '查看任务', 'blue'],
  reminder: ['评测待完成', '继续评测', 'orange'],
  disputed: ['评测分歧待裁决', '查看分歧', 'orange'],
  completed: ['评测已完成', '查看结果', 'green'],
  test: ['通知测试', '打开工作台', 'blue'],
}

function shorten(text: string, size: number) {
  const chars = Array.from(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim())
  return chars.length > size ? chars.slice(0, size - 1).join('') + '…' : chars.join('')
}

export function cardPayload(target: CardTarget, card: MissionCard) {
  validateTarget(target)
  const link = typeof card?.url === 'string' && card.url.length <= 2048 && URL.parse(card.url)
  if (
    !link ||
    !/^https?:\/\//.test(card.url) ||
    /[\s\p{C}\\]/u.test(card.url) ||
    link.username ||
    link.password
  ) {
    throw new MissionCardError('评测卡片跳转地址无效')
  }
  if (
    !Object.hasOwn(events, card.event) ||
    !Number.isSafeInteger(card.count) ||
    card.count < 0 ||
    typeof card.title !== 'string' ||
    typeof card.note !== 'string' ||
    !card.title.trim()
  ) {
    throw new MissionCardError('评测卡片内容无效')
  }
  // Avoid forwarding a pasted robot URL or signing key to the whole group.
  const key = target.webhook.split(/[\/=]/).at(-1)!
  if (
    [card.title, card.note, card.url].some(
      (text) => text.includes(key) || (target.secret && text.includes(target.secret)),
    )
  ) {
    throw new MissionCardError('评测卡片内容无效')
  }
  const [status, action, template] = events[card.event]
  const desc = status + (card.count ? ' · ' + card.count + ' 题' : '')
  const note = shorten(card.note, 240)
  const url = card.url
  if (target.provider === 'wecom') {
    return {
      msgtype: 'template_card',
      template_card: {
        card_type: 'text_notice',
        source: { desc: 'ServiceCat 评测' },
        main_title: { title: shorten(card.title, 26), desc },
        ...(note && { sub_title_text: note }),
        jump_list: [{ type: 1, title: action, url }],
        card_action: { type: 1, url },
      },
    }
  }

  const timestamp = String(Math.floor(Date.now() / 1000))
  // Feishu signs an empty message with timestamp + LF + secret as the HMAC key.
  const sign = target.secret && createHmac('sha256', timestamp + '\n' + target.secret).digest('base64')
  const plain = (content: string) => ({ tag: 'plain_text', content })
  return {
    ...(sign && { timestamp, sign }),
    msg_type: 'interactive',
    card: {
      schema: '2.0',
      header: { template, title: plain('ServiceCat · ' + desc) },
      body: {
        elements: [
          { tag: 'div', text: plain(shorten(card.title, 100)) },
          ...(note ? [{ tag: 'div', text: plain(note) }] : []),
          {
            tag: 'button',
            type: 'primary',
            text: plain(action),
            behaviors: [{ type: 'open_url', default_url: url }],
          },
        ],
      },
    },
  }
}

const maxResponse = 16 * 1024
const invalidResponse = '机器人响应格式无效'
const tooLarge = '机器人响应过大'

async function acknowledgement(response: Response, provider: CardTarget['provider'], signal: AbortSignal) {
  const reader = response.body?.getReader()
  const cancel = () => {
    void reader?.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (response.status === 429) throw new MissionCardError('机器人发送频率超限，请稍后重试')
    if (!response.ok || response.redirected) throw new MissionCardError('机器人请求失败，请检查 Webhook 地址')
    if (Number(response.headers.get('content-length')) > maxResponse) throw new MissionCardError(tooLarge)
    if (!reader) throw new MissionCardError(invalidResponse)

    const bytes = Buffer.alloc(maxResponse)
    let offset = 0
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (value.byteLength > maxResponse - offset) throw new MissionCardError(tooLarge)
      bytes.set(value, offset)
      offset += value.byteLength
    }
    let body
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)))
    } catch {
      throw new MissionCardError(invalidResponse)
    }

    // Never report success based on HTTP alone. Feishu also sends StatusCode
    // for older clients; a contradictory acknowledgement is not a success.
    const code =
      provider === 'wecom' ? body?.errcode : body?.code === undefined ? body?.StatusCode : body.code
    if (!Number.isSafeInteger(code)) throw new MissionCardError(invalidResponse)
    if (code !== 0 || (provider === 'feishu' && body.StatusCode !== undefined && body.StatusCode !== 0)) {
      if (provider === 'feishu' && code === 19021)
        throw new MissionCardError('飞书签名校验失败，请检查密钥和服务器时间')
      if (provider === 'feishu' && code === 19022)
        throw new MissionCardError('飞书拒绝当前服务器 IP，请检查白名单')
      throw new MissionCardError('机器人拒绝消息，请检查 Webhook 和安全设置')
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader?.releaseLock()
  }
}

export async function sendMissionCard(
  target: CardTarget,
  card: MissionCard,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<void> {
  const body = JSON.stringify(cardPayload(target, card))
  const aborted = '机器人发送已取消'
  if (signal.aborted) throw new MissionCardError(aborted)
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, 8000)
  try {
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    const request = transport(target.webhook, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    })
    const response = await Promise.race([request, interrupted])
    await acknowledgement(response, target.provider, controller.signal)
  } catch (err) {
    // Network failures and abort reasons may include the complete Webhook URL.
    if (signal.aborted) throw new MissionCardError(aborted)
    if (controller.signal.aborted) throw new MissionCardError('机器人发送超时，请稍后重试')
    if (err instanceof MissionCardError) throw err
    throw new MissionCardError('无法连接机器人，请检查网络和 Webhook 地址')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
