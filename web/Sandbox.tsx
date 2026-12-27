import { useEffect, useRef, useState } from 'react'
import { maxSandboxBytes, type Sandbox, type ToolMock } from '../sandbox'
import type { Capability } from '../shared'
import { useT } from './i18n'
import './sandbox.css'

type DraftTool = { kind: ToolMock['kind']; text: string; error: string }
export type SandboxDraft = { tools: Record<string, DraftTool>; model: string }

class ToolDraftError extends Error {
  constructor(
    readonly toolId: string,
    message: string,
  ) {
    super(message + ' · ' + toolId)
  }
}

export function emptySandbox(saved?: Sandbox): SandboxDraft {
  const tools = Object.fromEntries(
    Object.entries(saved?.tools ?? {}).map(([id, mock]) => [
      id,
      {
        kind: mock.kind,
        text: mock.kind === 'success' ? JSON.stringify(mock.result, null, 2) : '',
        error: mock.kind === 'failure' ? mock.error : '',
      },
    ]),
  )
  return { tools, model: saved?.model ?? '' }
}

export function parseSandbox(value: SandboxDraft | undefined): Sandbox | undefined {
  if (!value) return
  const tools: Sandbox['tools'] = Object.create(null)
  for (const [id, draft] of Object.entries(value.tools)) {
    const { kind } = draft
    if (kind === 'success') {
      try {
        tools[id] = { kind, result: JSON.parse(draft.text) }
      } catch {
        throw new ToolDraftError(id, '模拟返回必须是合法 JSON')
      }
    } else if (kind === 'failure') {
      if (!draft.error.trim()) throw new ToolDraftError(id, '请填写模拟错误信息')
      tools[id] = { kind, error: draft.error.trim() }
    } else tools[id] = { kind }
  }
  const sandbox = { tools, model: value.model.trim() || undefined }
  if (new TextEncoder().encode(JSON.stringify(sandbox)).length > maxSandboxBytes)
    throw Error('沙盒配置不能超过 64 KiB')
  return sandbox
}

type Props = {
  capabilities: Capability[]
  value: SandboxDraft | undefined
  onChange: (value: SandboxDraft | undefined) => void
  disabled?: boolean
  required?: boolean
  toolsOnly?: boolean
  issue?: Error
}

export function SandboxPanel({ capabilities, value, onChange, disabled, required, toolsOnly, issue }: Props) {
  const tr = useT()
  const [selected, select] = useState('')
  const panel = useRef<HTMLFieldSetElement>(null)
  // A temporarily disabled mock is a local draft only. Never include it in
  // parseSandbox until the user explicitly selects the behavior again.
  const previous = useRef<SandboxDraft | undefined>(undefined)
  const removed = useRef(new Map<string, DraftTool>())
  const external = capabilities.filter((cap) => cap.kind !== 'builtin')
  const available = new Set(external.map((cap) => cap.id))
  const unavailable = value && Object.keys(value.tools).filter((key) => !available.has(key))
  const id =
    external.find((cap) => cap.id === selected)?.id ??
    external.find((cap) => value && Object.hasOwn(value.tools, cap.id))?.id ??
    external[0]?.id
  const mock = value && Object.hasOwn(value.tools, id) ? value.tools[id] : undefined
  const invalid = issue instanceof ToolDraftError && issue.toolId === id
  useEffect(() => {
    if (issue instanceof ToolDraftError) select(issue.toolId)
  }, [issue])
  useEffect(() => {
    if (invalid && !disabled) panel.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [invalid, issue, disabled])
  function update(next?: DraftTool) {
    if (!value) return
    const tools = { ...value.tools }
    if (next) onChange({ ...value, tools: { ...tools, [id]: next } })
    else {
      // Keep the preselected tool visible even after removing its only mock.
      select(id)
      if (mock) removed.current.set(id, mock)
      delete tools[id]
      onChange({ ...value, tools })
    }
  }
  return (
    <fieldset ref={panel} className="sandbox-panel" disabled={disabled}>
      {!required && (
        <label className="sandbox-switch">
          <input
            type="checkbox"
            checked={!!value}
            onChange={(e) => {
              if (value) previous.current = value
              onChange(e.target.checked ? (previous.current ?? emptySandbox()) : undefined)
            }}
          />
          {tr('使用沙盒')}
        </label>
      )}
      {value && (
        <>
          <small>{tr('仅使用模拟结果。未配置时阻止调用，请勿填写真实凭据或客户资料。')}</small>
          {unavailable?.map((key) => (
            <div className="between" key={key}>
              <small>
                {tr('模拟能力已移除')} · {key}
              </small>
              <button
                type="button"
                className="btn sm"
                aria-label={tr('移除模拟配置') + ' ' + key}
                onClick={() => {
                  const tools = { ...value.tools }
                  delete tools[key]
                  onChange({ ...value, tools })
                }}
              >
                {tr('移除模拟配置')}
              </button>
            </div>
          ))}
          {id && (
            <>
              <div className="sandbox-options">
                <label className="field">
                  {tr('模拟能力')}
                  <select aria-label={tr('模拟能力')} value={id} onChange={(e) => select(e.target.value)}>
                    {external.map((cap) => (
                      <option key={cap.id} value={cap.id}>
                        {Object.hasOwn(value.tools, cap.id) ? '✓ ' : ''}
                        {cap.name} · {cap.id}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {tr('模拟行为')}
                  <select
                    aria-label={tr('模拟行为')}
                    value={mock?.kind ?? 'missing'}
                    onChange={(e) => {
                      const kind = e.target.value as ToolMock['kind'] | 'missing'
                      const last = mock ?? removed.current.get(id)
                      update(
                        kind === 'missing'
                          ? undefined
                          : {
                              kind,
                              text: last?.text || JSON.stringify({ message: tr('沙盒返回示例') }, null, 2),
                              error: last?.error ?? '',
                            },
                      )
                    }}
                  >
                    <option value="missing">{tr('未配置')}</option>
                    <option value="success">{tr('模拟成功')}</option>
                    <option value="failure">{tr('模拟失败')}</option>
                    <option value="timeout">{tr('模拟超时')}</option>
                  </select>
                </label>
              </div>
              {mock?.kind === 'success' && (
                <label className="field">
                  {tr('模拟返回 JSON')}
                  <textarea
                    className="mono"
                    aria-label={tr('模拟返回 JSON')}
                    aria-invalid={invalid}
                    rows={4}
                    spellCheck={false}
                    value={mock.text}
                    onChange={(e) => update({ ...mock, text: e.target.value })}
                  />
                </label>
              )}
              {mock?.kind === 'failure' && (
                <label className="field">
                  {tr('模拟错误信息')}
                  <input
                    aria-label={tr('模拟错误信息')}
                    aria-invalid={invalid}
                    maxLength={500}
                    value={mock.error}
                    onChange={(e) => update({ ...mock, error: e.target.value })}
                  />
                </label>
              )}
            </>
          )}
          {!toolsOnly && (
            <label className="field">
              {tr('模拟模型回复')}
              <textarea
                aria-label={tr('模拟模型回复')}
                rows={2}
                maxLength={8000}
                placeholder={tr('留空时阻止模型调用')}
                value={value.model}
                onChange={(e) => onChange({ ...value, model: e.target.value })}
              />
            </label>
          )}
        </>
      )}
    </fieldset>
  )
}
