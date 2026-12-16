import { useState } from 'react'
import { ChevronDown, Download, LoaderCircle } from 'lucide-react'
import { canFetchEvidence, validFetchParam } from '../evidenceFetch'
import type { State } from '../shared'
import { useT } from './i18n'

type Props = {
  state: State
  fetching: boolean
  unavailable: string
  read: (capabilityId: string, params: Record<string, string>) => void
}

export function EvidenceFetch({ state, fetching, unavailable, read }: Props) {
  const tr = useT()
  const [id, choose] = useState('')
  const [params, edit] = useState<Record<string, string>>({})
  const available = state.capabilities.filter((c) => canFetchEvidence(state, c))
  const picked = available.find((c) => c.id === id)
  // Expose only placeholders already declared by the selected GET capability.
  const keys = Array.from(
    new Set(
      Array.from(
        ((picked?.url || '') + ' ' + (picked?.body || '')).matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g),
        (m) => m[1],
      ),
    ),
  )
  const invalid = keys.length > 32 || keys.some((k) => !validFetchParam(k, ''))
  const badValue = !invalid && keys.some((k) => !validFetchParam(k, params[k] ?? ''))
  const blocked =
    state.policy.approval === 'all'
      ? '当前策略要求审批，不能直接取数'
      : !available.length
        ? '请在能力中心配置并启用低风险只读 HTTP GET 接口。'
        : invalid
          ? '此接口参数不适合直接取数，请检查能力配置。'
          : badValue
            ? '接口参数不支持地址或控制字符。'
            : unavailable
  return (
    <details className="ei-fetch">
      <summary>
        <Download size={15} />
        {tr('从平台接口取数')}
        <ChevronDown size={15} />
      </summary>
      <div>
        <p>
          {tr(
            '使用已配置的接口凭证发起一次只读 GET 请求，自动扫描响应并预览评测方案。确认导入后才会写入批次。',
          )}
        </p>
        {!!available.length && (
          <div className="ei-fetch-inputs">
            <label className="field">
              {tr('只读接口')}
              <select
                value={picked?.id ?? ''}
                onChange={(e) => {
                  choose(e.target.value)
                  edit({})
                }}
              >
                <option value="">{tr('请选择接口')}</option>
                {available.map((cap) => (
                  <option key={cap.id} value={cap.id}>
                    {cap.name} · {cap.id}
                  </option>
                ))}
              </select>
            </label>
            {!invalid &&
              keys.map((k) => (
                <label key={k} className="field">
                  {tr('接口参数')} · {k}
                  <input
                    autoComplete="off"
                    maxLength={1024}
                    value={params[k] ?? ''}
                    onChange={(e) => edit({ ...params, [k]: e.target.value })}
                  />
                </label>
              ))}
            <button
              type="button"
              className="btn"
              disabled={!!blocked || !picked || fetching || keys.some((k) => !params[k]?.trim())}
              onClick={() => picked && read(picked.id, Object.fromEntries(keys.map((k) => [k, params[k]])))}
            >
              {fetching && <LoaderCircle size={14} className="spin" />}
              {tr(fetching ? '正在读取接口…' : '读取并扫描')}
            </button>
          </div>
        )}
        {!!blocked && <p>{tr(blocked)}</p>}
      </div>
    </details>
  )
}
