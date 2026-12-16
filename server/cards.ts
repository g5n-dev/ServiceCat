import { Router } from 'express'
import { z } from 'zod'
import { cardError, cardIcons, cardThemes, cardTypes, type CardTemplate } from '../cards.ts'
import type { openStore } from './store.ts'

const key = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\w.:-]+$/)
const text = z.string().max(500).optional()
const item = z
  .object({
    label: z.string().max(200),
    value: z.string().max(200),
    action: z.enum(['copy', 'send']).optional(),
  })
  .strict()
const block = z
  .object({
    id: key,
    type: z.enum(cardTypes),
    title: text,
    value: text,
    subtitle: text,
    icon: z.enum(cardIcons).optional(),
    items: z.array(item).max(12).optional(),
  })
  .strict()
export const cardSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    capabilityId: key,
    theme: z.enum(cardThemes),
    blocks: z
      .array(block)
      .min(1)
      .max(24)
      .refine((blocks) => new Set(blocks.map((b) => b.id)).size === blocks.length),
  })
  .strict()
const expected = z.object({ updatedAt: z.number().int().nonnegative().optional() })
const saveDraft = expected.extend({ id: key, draft: cardSchema })
const nextUpdate = (card: CardTemplate) => Math.max(Date.now(), card.updatedAt + 1)
function unpublish(card: CardTemplate): CardTemplate {
  const { published, publishedAt, ...draft } = card
  return { ...draft, updatedAt: nextUpdate(card) }
}

export function cardRoutes({ state, commitConfig, emit }: ReturnType<typeof openStore>) {
  const router = Router()
  function find(id: string) {
    const item = state.cards.find((c) => c.id === id)
    if (!item) throw new Error('卡片不存在或已删除')
    return item
  }
  function valid(card: CardTemplate, updatedAt?: number) {
    if (updatedAt !== undefined && updatedAt !== card.updatedAt)
      throw new Error('卡片已更新，请重新打开再编辑')
  }
  function capability(id: string) {
    if (!state.capabilities.some((c) => c.id === id)) throw new Error('请选择已配置的业务能力')
  }
  function commit(
    action: 'saved' | 'published' | 'unpublished' | 'deleted',
    item: CardTemplate,
    operator: string,
  ) {
    commitConfig(() => {
      const cards = state.cards.slice()
      const index = cards.findIndex((c) => c.id === item.id)
      if (action === 'deleted') cards.splice(index, 1)
      else if (index < 0) cards.push(item)
      else cards[index] = item

      // Replacing a layout and retiring its predecessor must commit together.
      if (action === 'published') {
        for (const [i, other] of cards.entries()) {
          if (other === item || other.published?.capabilityId !== item.draft.capabilityId) continue
          cards[i] = unpublish(other)
          emit('config.cards.unpublished', '', { key: other.id, operator, replacedBy: item.id })
        }
      }
      state.cards = cards
      emit('config.cards.' + action, '', { operator, key: item.id, version: item.version })
    })
  }
  router.post('/', (req, res) => {
    const { id, draft, updatedAt } = saveDraft.parse(req.body)
    capability(draft.capabilityId)
    const current = state.cards.find((c) => c.id === id)
    let card: CardTemplate
    if (current) {
      valid(current, updatedAt)
      card = { ...current, draft, updatedAt: nextUpdate(current) }
    } else {
      if (updatedAt) throw new Error('此卡片已被删除，请另存为新卡片')
      if (state.cards.length >= 200) throw new Error('工作空间最多支持 200 个卡片模板')
      card = { id, draft, version: 0, updatedAt: Date.now() }
    }
    commit('saved', card, res.locals.user.name)
    res.json(card)
  })
  router.post('/:id/publish', (req, res) => {
    const card = find(req.params.id)
    valid(card, expected.parse(req.body).updatedAt)
    const draft = cardSchema.parse(card.draft)
    capability(draft.capabilityId)
    const issue = cardError(draft)
    if (issue) throw new Error(issue)
    const updatedAt = nextUpdate(card)
    const next = { ...card, published: draft, publishedAt: updatedAt, updatedAt, version: card.version + 1 }
    commit('published', next, res.locals.user.name)
    res.json(next)
  })
  router.post('/:id/unpublish', (req, res) => {
    const card = find(req.params.id)
    valid(card, expected.parse(req.body).updatedAt)
    const next = unpublish(card)
    commit('unpublished', next, res.locals.user.name)
    res.json(next)
  })
  router.delete('/:id', (req, res) => {
    const card = find(req.params.id)
    valid(card, expected.parse(req.body ?? {}).updatedAt)
    commit('deleted', card, res.locals.user.name)
    res.json({ ok: true })
  })
  return router
}
