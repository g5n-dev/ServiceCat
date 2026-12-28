import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  refFromModel,
  resolveSimulatorModel,
  createSimulator,
  RESPONSES_ONLY_MODELS,
  type SimulatorModelRef,
} from '../../server/tau2/simulator.ts'

function ref(partial: Partial<SimulatorModelRef> & { model: string }): SimulatorModelRef {
  return refFromModel({
    modelId: partial.modelId ?? `id-${partial.model}`,
    provider: partial.provider ?? 'openai',
    model: partial.model,
    apiKeyPresent: partial.apiKeyPresent ?? true,
  })
}

test('no configured model falls back to the deterministic scripted user', () => {
  const r = resolveSimulatorModel({})
  assert.equal(r.mode, 'scripted')
  assert.equal(r.reason, 'no-model')
  assert.equal(r.modelId, null)
})

test('explicit chat-compatible simulator model is accepted as LLM', () => {
  const r = resolveSimulatorModel({ explicit: ref({ model: 'gpt-4o-mini' }) })
  assert.equal(r.mode, 'llm')
  assert.equal(r.inherited, false)
  if (r.mode === 'llm') assert.equal(r.model.model, 'gpt-4o-mini')
})

test('inherited chat-compatible agent model is accepted after the protocol check', () => {
  const r = resolveSimulatorModel({ inherited: ref({ model: 'gpt-4o-mini' }) })
  assert.equal(r.mode, 'llm')
  assert.equal(r.inherited, true)
})

test('model without an API key falls back to scripted (no-key)', () => {
  const r = resolveSimulatorModel({ explicit: ref({ model: 'gpt-4o-mini', apiKeyPresent: false }) })
  assert.equal(r.mode, 'scripted')
  assert.equal(r.reason, 'no-key')
})

test('inherited Responses-only model is rejected and must be explicitly overridden', () => {
  const r = resolveSimulatorModel({ inherited: ref({ model: 'o3' }) })
  assert.equal(r.mode, 'scripted')
  assert.equal(r.reason, 'responses-only-inherited')
})

test('explicit Responses-only model is rejected too', () => {
  for (const model of ['o4-mini', 'o4-mini-deep-research']) {
    const r = resolveSimulatorModel({ explicit: ref({ model }) })
    assert.equal(r.mode, 'scripted')
    assert.equal(r.reason, 'responses-only-explicit')
  }
})

test('explicit chat override wins over an inherited Responses-only agent model', () => {
  const r = resolveSimulatorModel({
    inherited: ref({ model: 'o3' }),
    explicit: ref({ model: 'gpt-4o-mini' }),
  })
  assert.equal(r.mode, 'llm')
  assert.equal(r.inherited, false)
  if (r.mode === 'llm') assert.equal(r.model.model, 'gpt-4o-mini')
})

test('unknown protocol is rejected rather than guessed', () => {
  const r = resolveSimulatorModel({ explicit: ref({ model: 'some-model', provider: 'anthropic' }) })
  assert.equal(r.mode, 'scripted')
  assert.equal(r.reason, 'unknown-protocol')
})

test('all Responses-only guards are listed explicitly', () => {
  assert.ok(RESPONSES_ONLY_MODELS.has('o3'))
  assert.ok(RESPONSES_ONLY_MODELS.has('o4-mini'))
  assert.ok(RESPONSES_ONLY_MODELS.has('o4-mini-deep-research'))
})

test('createSimulator returns the LLM seam for a validated model and scripted otherwise', () => {
  const llm = createSimulator([], resolveSimulatorModel({ explicit: ref({ model: 'gpt-4o-mini' }) }))
  assert.equal(llm.simulator.name, 'llm_user_simulator')

  const scripted = createSimulator(['Thanks.'], resolveSimulatorModel({ inherited: ref({ model: 'o3' }) }))
  assert.equal(scripted.simulator.name, 'scripted_deterministic_user')
  const msg = scripted.simulator.generateNextMessage([])
  assert.equal(msg?.content, 'Thanks.')
})
