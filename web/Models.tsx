import { ButtonGroup } from './ButtonGroup'
import { useT } from './i18n'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Bot,
  Braces,
  Cable,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Cpu,
  KeyRound,
  Loader2,
  LockKeyhole,
  MessageSquareText,
  Mic,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  Unplug,
  Volume2,
} from 'lucide-react'
import {
  DASHSCOPE_ASR_MODEL,
  MINIMAX_TTS_MODELS,
  MINIMAX_ENDPOINTS,
  MINIMAX_VOICE,
  type ModelConfig,
  type ModelDraft,
} from '../models.ts'
import { api, Modal, toast, type PageProps } from './ui'
import { useVisitState } from './navigation'
import './models.css'

type Kind = ModelConfig['kind']
type Provider = ModelConfig['provider']
const kinds: Kind[] = ['asr', 'chat', 'tts']
const labels = { asr: '语音识别', chat: '对话模型', tts: '语音合成' }
const fallback = { asr: '浏览器识别', chat: '本地规则', tts: '浏览器朗读' }
const icons = { asr: Mic, chat: MessageSquareText, tts: Volume2 }
const protocols = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
  dashscope: 'DashScope ASR',
  minimax: 'MiniMax TTS',
}
const presets = [
  {
    title: '阿里云百炼',
    provider: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    Icon: Braces,
  },
  {
    title: 'Ollama',
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen2.5:0.5b',
    Icon: Cpu,
  },
  {
    title: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    Icon: Bot,
  },
  {
    title: 'Anthropic',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: '',
    Icon: Radio,
  },
  {
    title: 'DeepSeek',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: '',
    Icon: AudioLines,
  },
  { title: '自定义服务', provider: 'openai', baseUrl: '', model: '', Icon: Server },
] as const
type Preset = (typeof presets)[number]
const localVoice = {
  title: '本机 Rust 语音',
  provider: 'openai',
  baseUrl: 'http://127.0.0.1:4321/v1',
  model: 'whisper-base',
} as const
const qwenVoice = {
  title: '百炼语音识别',
  provider: 'dashscope',
  baseUrl: '',
  model: DASHSCOPE_ASR_MODEL,
} as const
const miniMaxVoice = {
  title: 'MiniMax 语音合成',
  provider: 'minimax',
  baseUrl: MINIMAX_ENDPOINTS[0],
  model: MINIMAX_TTS_MODELS[0],
} as const
type Service = Preset | typeof localVoice | typeof qwenVoice | typeof miniMaxVoice
const voiceProviders = (kind: Kind): Service[] => [
  localVoice,
  ...(kind === 'asr' ? [qwenVoice] : [miniMaxVoice]),
  presets[2],
  presets[5],
]
const workspacePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
function endpoint(workspace: string, region: string) {
  return 'https://' + workspace + '.' + region + '.maas.aliyuncs.com/api/v1'
}
function readWorkspace(value: string) {
  const url = URL.parse(value.trim().replace(/\/+$/, ''))
  if (!url || url.href !== url.origin + '/api/v1') return
  if (
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    ['http:', 'https:'].includes(url.protocol)
  )
    return { local: true }
  const [workspace, region] = url.hostname.split('.')
  if (
    workspacePattern.test(workspace) &&
    workspace !== 'token-plan' &&
    ['cn-beijing', 'ap-southeast-1'].includes(region) &&
    url.href === endpoint(workspace, region)
  ) {
    return { local: false, workspace, region }
  }
}

function template(preset: Service, kind: Kind, tr: ReturnType<typeof useT>): ModelDraft {
  const { provider, baseUrl, model } = preset
  const title = tr(preset.title)
  const voiceService = kind !== 'chat'
  const local = preset === localVoice
  return {
    name:
      preset === qwenVoice || preset === miniMaxVoice
        ? title
        : preset.baseUrl
          ? voiceService
            ? title + ' ' + tr(labels[kind])
            : title
          : '',
    model: voiceService
      ? kind === 'asr'
        ? local || preset === qwenVoice
          ? model
          : 'whisper-1'
        : local
          ? 'macos-say'
          : preset === miniMaxVoice
            ? model
            : 'tts-1'
      : model,
    baseUrl,
    provider,
    kind,
    voice: local ? 'Tingting' : preset === miniMaxVoice ? MINIMAX_VOICE : 'alloy',
    stream: preset !== qwenVoice,
    timeoutMs: 45000,
    maxTokens: 1024,
  }
}

function isAliyun(url: string) {
  return /(?:dashscope|maas)\.aliyuncs\.com\//.test(url)
}

function modelError(message: string, tr: ReturnType<typeof useT>) {
  const http = /^模型服务返回 HTTP (\d+) · (.+)$/.exec(message)
  if (http) return tr('模型服务返回 HTTP') + ' ' + http[1] + ' · ' + tr(http[2])
  const field = /^请检查模型参数 · (.+)$/.exec(message)
  return field ? tr('请检查模型参数') + ' · ' + field[1] : tr(message)
}
function probeText(kind: Kind, text: string, tr: ReturnType<typeof useT>) {
  if (kind === 'chat') return text
  const bytes = /^语音合成成功 · (\d+) 字节$/.exec(text)
  return bytes ? tr('语音合成成功') + ' · ' + bytes[1] + ' ' + tr('字节') : tr(text)
}
type Probe = { latencyMs: number; text: string }

// Accept pasted API endpoints while retaining vendor-specific prefixes such as /compatible-mode/v1.
function chatBase(value: string) {
  const url = URL.parse(value.trim())
  if (!url || url.username || url.password || /[?#]/.test(value)) return value
  if (/\/(?:chat\/completions|models)\/?$/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/(?:chat\/completions|models)\/?$/, '')
    return url.href.replace(/\/+$/, '')
  }
  return value
}

function Editor({
  initial,
  models,
  onClose,
  onSaved,
  quick = false,
}: {
  quick?: boolean
  initial: ModelDraft
  models: ModelConfig[]
  onClose: () => void
  onSaved?: (model: ModelConfig) => void
}) {
  const tr = useT()

  const [draft, setDraft] = useState(initial)
  const [keyReset, setKeyReset] = useState(false)
  const inFlight = useRef<AbortController | null>(null)
  useEffect(() => () => inFlight.current?.abort(), [])
  const [discoveryError, setDiscoveryError] = useState('')
  const [ids, setIds] = useState<string[]>([])
  const [pending, setPending] = useState('')
  const [probe, setProbe] = useState<Probe>()
  const [error, setError] = useState('')
  const dash = draft.provider === 'dashscope'
  const mini = draft.provider === 'minimax'
  const address = dash ? readWorkspace(draft.baseUrl) : undefined
  const [region, setRegion] = useState(address?.region ?? 'cn-beijing')
  const [workspace, setWorkspace] = useState(address?.workspace ?? '')
  const saved = models.find((model) => model.id === draft.id)
  const hasKey = !!saved?.hasKey
  const keyMatches =
    hasKey && saved.provider === draft.provider && saved.baseUrl === draft.baseUrl.trim().replace(/\/+$/, '')
  const blocked = draft.apiKey?.trim().startsWith('sk-sp-')
  const choices = draft.kind === 'chat' ? presets : voiceProviders(draft.kind)
  const preset = dash
    ? qwenVoice
    : mini
      ? miniMaxVoice
      : choices.find((p) => p.provider === draft.provider && p.baseUrl === draft.baseUrl)
  const payload = {
    ...draft,
    temperature: draft.temperature ?? null,
    baseUrl: quick ? chatBase(draft.baseUrl) : draft.baseUrl,
    name: draft.name.trim() || draft.model.trim().slice(0, 80),
  }
  function change(fields: Partial<ModelDraft>) {
    if ('baseUrl' in fields || 'apiKey' in fields || 'provider' in fields || 'clearKey' in fields) setIds([])
    if ('baseUrl' in fields || 'provider' in fields) {
      if (draft.apiKey?.trim()) setKeyReset(true)
      fields = { ...fields, apiKey: '' }
    } else if ('apiKey' in fields) setKeyReset(false)
    setDraft({ ...draft, ...fields })
    // Local metadata does not change the tested request.
    if (quick && Object.keys(fields).every((field) => field === 'name' || field === 'active')) return
    setDiscoveryError('')
    setProbe(undefined)
    setError('')
  }
  function applyPreset(p: Service, kind: Kind) {
    setWorkspace('')
    setRegion('cn-beijing')
    change({
      ...template(p, kind, tr),
      clearKey: false,
      temperature: undefined,
      active: kind === draft.kind ? draft.active : !models.some((m) => m.active && m.kind === kind),
    })
  }
  function fromWorkspace(id: string, zone: string) {
    setRegion(zone)
    setWorkspace(id)
    change({
      baseUrl: workspacePattern.test(id) && id !== 'token-plan' ? endpoint(id, zone) : '',
    })
  }
  function editUrl(baseUrl: string) {
    if (quick) return change({ baseUrl, model: '' })
    if (!dash) return change({ baseUrl })
    const parsed = readWorkspace(baseUrl)
    if (parsed?.region) setRegion(parsed.region)
    setWorkspace(parsed?.workspace ?? '')
    change({ baseUrl })
  }
  const canTest =
    !!draft.baseUrl.trim() &&
    !!draft.model.trim() &&
    !blocked &&
    (!dash || !!address) &&
    (!(dash || mini) || keyMatches || !!draft.apiKey?.trim()) &&
    (!mini || (!!draft.voice?.trim() && MINIMAX_TTS_MODELS.includes(draft.model)))
  async function run(action: 'save' | 'test' | 'discover') {
    if (inFlight.current || blocked || (action !== 'discover' && !canTest)) return
    if (quick && action === 'save' && !probe) return
    const controller = new AbortController()
    inFlight.current = controller
    const fail = quick && action === 'discover' ? setDiscoveryError : setError
    setDiscoveryError('')
    setError('')
    if (action !== 'save') setProbe(undefined)
    setPending(action)
    try {
      if (action === 'save') {
        const path = draft.id ? '/models/' + draft.id : '/models'
        const model = await api<ModelConfig>(path, payload, draft.id ? 'PUT' : 'POST', controller.signal)
        if (controller.signal.aborted) return
        toast(draft.id ? '模型配置已更新' : '模型已添加')
        onSaved?.(model)
        onClose()
      } else if (action === 'test') {
        setProbe(await api<Probe>('/models/test', payload, 'POST', controller.signal))
      } else {
        const { models: results } = await api<{ models: string[] }>(
          '/models/discover',
          payload,
          'POST',
          controller.signal,
        )
        setIds(results)
        if (!results.length) fail('服务没有返回可用模型，请手动输入模型 ID')
      }
    } catch (e) {
      if (!controller.signal.aborted) fail(e instanceof Error ? e.message : '请求失败，请重试')
    } finally {
      inFlight.current = null
      setPending('')
    }
  }
  const nameField = (
    <label className="field">
      {tr('显示名称')}
      <input
        value={draft.name}
        maxLength={80}
        placeholder={tr('留空使用模型 ID')}
        onChange={(e) => change({ name: e.target.value })}
      />
    </label>
  )
  const endpointField = (
    <label className="field">
      {tr('服务地址 · Base URL')}
      <input
        type="url"
        className="mono"
        list={mini ? 'minimax-urls' : undefined}
        value={draft.baseUrl}
        autoComplete="off"
        spellCheck={false}
        maxLength={1024}
        required
        placeholder={dash ? endpoint('workspace-id', region) : 'https://example.com/v1'}
        onChange={(e) => editUrl(e.target.value)}
      />
      {mini && (
        <datalist id="minimax-urls">
          {MINIMAX_ENDPOINTS.map((url) => (
            <option key={url} value={url} />
          ))}
        </datalist>
      )}
    </label>
  )
  const keyField = (
    <div>
      <label className="field">
        <span className="mg-label">
          API Key{' '}
          {keyMatches && (
            <span className="mg-secured">
              <LockKeyhole size={12} />
              {tr('已加密保存')}
            </span>
          )}
        </span>
        <input
          type="password"
          value={draft.apiKey || ''}
          autoComplete="new-password"
          maxLength={4096}
          disabled={draft.clearKey}
          placeholder={
            keyMatches
              ? tr('留空保留已保存的密钥')
              : quick
                ? tr('无需鉴权时可留空')
                : mini
                  ? tr('请填写 MiniMax API Key')
                  : dash
                    ? address?.local
                      ? tr('仅填写本机测试密钥')
                      : tr('填写同一地域的百炼标准 API Key')
                    : tr('仅发送至本机服务端与指定模型服务，无需鉴权可留空')
          }
          onChange={(e) => change({ apiKey: e.target.value })}
        />
      </label>
      {hasKey && !keyMatches && !draft.apiKey && !draft.clearKey ? (
        <div className="mg-help mg-warning">
          {dash || mini
            ? tr('地址或协议已更改，请重新填写密钥。')
            : tr('更改服务地址或协议后，请重新输入密钥或选中移除密钥')}
        </div>
      ) : keyReset ? (
        <div className="mg-help mg-warning">{tr('地址或协议已更改，已清空本次输入的密钥。')}</div>
      ) : null}
      {hasKey && !dash && !mini && (
        <label className="mg-check mg-clear">
          <input
            type="checkbox"
            checked={!!draft.clearKey}
            onChange={(e) => change({ apiKey: '', clearKey: e.target.checked })}
          />
          {tr('移除已保存的密钥')}
        </label>
      )}
      {(dash || isAliyun(draft.baseUrl) || blocked) && (
        <div className={'mg-help' + (blocked ? ' mg-warning' : '')}>
          {tr('后台调用请使用同地域的百炼标准 API Key。')}{' '}
          {tr('个人套餐请在顶栏「运营助手」选择「阿里云 Token Plan」。密钥只在个人会话首次启动时输入。')}{' '}
          <a
            href="https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage"
            target="_blank"
            rel="noreferrer"
          >
            {tr('套餐使用规范')}
          </a>
          {blocked && (
            <div>
              <button
                type="button"
                className="mg-link"
                disabled={!!pending}
                onClick={() => {
                  onClose()
                  window.dispatchEvent(new Event('servicecat-open-token-plan'))
                }}
              >
                {tr('放弃编辑并打开运营助手')}
                <ArrowRight size={14} />
              </button>
            </div>
          )}
        </div>
      )}
      {preset === localVoice && (
        <div className="mg-help">
          {tr('在本机运行 Rust 语音服务，使用 Whisper 识别中文和 macOS 系统语音合成，无需密钥。')}
        </div>
      )}
    </div>
  )
  const discoverButton = (
    <button
      className="btn"
      type="button"
      disabled={!draft.baseUrl.trim() || blocked}
      onClick={() => run('discover')}
    >
      {pending === 'discover' ? <Loader2 className="mg-spin" size={14} /> : <RefreshCw size={14} />}
      {quick ? tr('获取模型列表') : tr('获取列表')}
    </button>
  )
  const modelField = (
    <div className="field">
      <label htmlFor="mg-model-id">{tr('模型 ID')}</label>
      <div className="mg-discover">
        {mini ? (
          <select id="mg-model-id" value={draft.model} onChange={(e) => change({ model: e.target.value })}>
            {MINIMAX_TTS_MODELS.map((model) => (
              <option key={model}>{model}</option>
            ))}
          </select>
        ) : (
          <input
            id="mg-model-id"
            className="mono"
            required
            value={draft.model}
            readOnly={dash}
            maxLength={200}
            placeholder={tr(quick ? '选择列表中的模型，或手动输入 ID' : '输入或获取模型 ID')}
            onChange={(e) => change({ model: e.target.value })}
          />
        )}
        {!mini && !dash && !quick && discoverButton}
      </div>
      {mini && (
        <div className="mg-help mg-asr-note">
          {tr('通过 MiniMax HTTP 接口流式合成 MP3。请使用与密钥匹配的地区地址和音色 ID。')}
        </div>
      )}
      {dash && (
        <div className="mg-help mg-asr-note">
          {tr('按段识别中文语音，单段不超过 5 分钟、10 MB。测试会发送一段静音 WAV，可能产生费用。')}
        </div>
      )}
      {!!ids.length && (
        <select
          aria-label={tr('选择已发现模型')}
          value={ids.includes(draft.model) ? draft.model : ''}
          onChange={(e) => change({ model: e.target.value })}
        >
          <option value="" disabled>
            {tr('发现')} {ids.length} {tr('个模型，请选择')}
          </option>
          {ids.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      )}
    </div>
  )
  const advanced = (
    <details className="mg-advanced">
      <summary>
        <SlidersHorizontal size={15} />
        {tr('调用参数')}
        <ChevronDown size={14} />
      </summary>
      <div className="mg-grid">
        <label className="field">
          {tr('超时（秒）')}
          <input
            type="number"
            required
            min={1}
            max={300}
            value={draft.timeoutMs / 1000 || ''}
            onChange={(e) => change({ timeoutMs: 1000 * Number(e.target.value) })}
          />
        </label>
        {draft.kind === 'chat' && (
          <>
            <label className="field">
              {tr('输出上限（Token）')}
              <input
                type="number"
                required
                min={1}
                max={131072}
                value={draft.maxTokens || ''}
                onChange={(e) => change({ maxTokens: Number(e.target.value) })}
              />
            </label>
            <label className="field">
              {tr('温度')}
              <input
                type="number"
                min={0}
                max={draft.provider === 'anthropic' ? 1 : 2}
                step="any"
                placeholder={tr('模型默认')}
                value={draft.temperature ?? ''}
                onChange={(e) =>
                  change({ temperature: e.target.value === '' ? undefined : Number(e.target.value) })
                }
              />
            </label>
            <label className="mg-check">
              <input
                type="checkbox"
                checked={draft.stream}
                onChange={(e) => change({ stream: e.target.checked })}
              />
              {tr('流式输出')}
            </label>
          </>
        )}
      </div>
    </details>
  )
  const activationField = (
    <label className="mg-check">
      <input
        type="checkbox"
        checked={!!draft.active}
        onChange={(e) => change({ active: e.target.checked })}
      />
      {tr('设为默认' + labels[draft.kind])}
    </label>
  )
  const probeButton = (
    <button
      type="button"
      className={quick && !probe ? 'btn primary' : 'btn'}
      disabled={!!pending || !canTest}
      onClick={() => run('test')}
    >
      {pending === 'test' ? <Loader2 className="mg-spin" size={15} /> : <Cable size={15} />}
      {tr('测试连接')}
    </button>
  )
  const feedback = (
    <>
      {error && (
        <div className="mg-message mg-error" role="alert">
          <CircleAlert size={16} />
          {modelError(error, tr)}
        </div>
      )}
      {probe && (
        <div className="mg-message" role="status">
          <CheckCircle2 size={16} />
          {tr('测试通过 ·')} {probe.latencyMs} ms · {probeText(draft.kind, probe.text, tr)}
        </div>
      )}
    </>
  )

  if (quick) {
    const current = models.find((m) => m.active && m.kind === 'chat')
    return (
      <main className="page mg-page mg-quick">
        <header className="page-head">
          <div>
            <h1>{tr('快速接入 OpenAI 兼容模型')}</h1>
            <p>{tr('填写地址和密钥，选择一个对话模型，测试通过后再保存。')}</p>
          </div>
          <button className="btn" type="button" onClick={onClose} disabled={pending === 'save'}>
            <ArrowLeft size={15} />
            {tr('返回模型列表')}
          </button>
        </header>
        <form
          className="mg-editor mg-setup"
          onSubmit={(event) => {
            event.preventDefault()
            void run('test')
          }}
        >
          <section className="panel">
            <fieldset disabled={!!pending}>
              <h2>
                <span>1</span>
                {tr('连接服务')}
              </h2>
              {endpointField}
              {payload.baseUrl !== draft.baseUrl ? (
                <p className="mg-help">
                  {tr('已识别接口路径，基础地址为')} <code>{payload.baseUrl}</code>
                </p>
              ) : (
                <p className="mg-help">{tr('填写服务商的基础地址，通常以 /v1 结尾。')}</p>
              )}
              {keyField}
              <div className="mg-fetch">
                {discoverButton}
                <small>
                  <LockKeyhole size={13} />
                  {tr('确认保存后，密钥由服务端加密存储。')}
                </small>
              </div>
              {discoveryError && (
                <div className="mg-message mg-error" role="alert">
                  <CircleAlert size={16} />
                  {modelError(discoveryError, tr)}
                </div>
              )}
              <h2>
                <span>2</span>
                {tr('选择对话模型')}
              </h2>
              {modelField}
              {nameField}
              {advanced}
            </fieldset>
          </section>
          <section className="panel">
            <fieldset disabled={!!pending}>
              <h2>
                <span>3</span>
                {tr('测试与保存')}
              </h2>
              <div className="mg-trial">
                <div>
                  <MessageSquareText size={17} />
                  <strong>{draft.model.trim() || tr('尚未选择模型')}</strong>
                </div>
                <p>{tr('测试只会发送一条连接确认消息，服务商可能收取费用。')}</p>
                {probeButton}
              </div>
              {feedback}
              {activationField}
              <div className="mg-help">
                {draft.active ? (
                  tr('保存后，跟随默认配置的智能体将切换到此模型。')
                ) : (
                  <>
                    {tr('仅保存配置。当前默认仍为')} <b>{current?.name || tr('本地规则')}</b>
                  </>
                )}
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => run('save')}
                disabled={!probe || !!pending}
              >
                {pending === 'save' ? <Loader2 className="mg-spin" size={15} /> : <CheckCircle2 size={15} />}
                {tr('确认保存')}
              </button>
            </fieldset>
          </section>
        </form>
      </main>
    )
  }
  return (
    <Modal title={draft.id ? tr('编辑模型') : tr('添加模型')} width={586} onClose={onClose}>
      <form
        className="mg-editor"
        onSubmit={(event) => {
          event.preventDefault()
          void run('save')
        }}
      >
        <fieldset disabled={!!pending}>
          <ButtonGroup variant="segment" className="mg-kinds">
            {kinds.map((kind) => {
              const Icon = icons[kind]
              return (
                <button
                  key={kind}
                  type="button"
                  disabled={!!draft.id && draft.kind !== kind}
                  aria-pressed={draft.kind === kind}
                  onClick={() =>
                    draft.kind !== kind && applyPreset(kind === 'chat' ? presets[0] : localVoice, kind)
                  }
                >
                  <Icon size={15} />
                  {tr(labels[kind])}
                </button>
              )
            })}
          </ButtonGroup>
          <div className="mg-grid">
            <label className="field">
              {tr('服务商预设')}
              <select
                value={preset?.title ?? '自定义服务'}
                onChange={(e) => {
                  const next = choices.find((p) => p.title === e.target.value)
                  if (next) applyPreset(next, draft.kind)
                }}
              >
                {choices.map((p) => (
                  <option key={p.title} value={p.title}>
                    {tr(p.title)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {tr('协议')}
              <select
                value={draft.provider}
                disabled={draft.kind !== 'chat'}
                onChange={(e) => {
                  const provider = e.target.value as Provider
                  applyPreset(
                    presets.find((p) => p.provider === provider && p.title !== '阿里云百炼')!,
                    draft.kind,
                  )
                }}
              >
                {Object.entries(protocols)
                  .filter(([id]) =>
                    draft.kind === 'chat' ? id !== 'dashscope' && id !== 'minimax' : id === draft.provider,
                  )
                  .map(([id, label]) => (
                    <option key={id} value={id}>
                      {tr(label)}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {nameField}
          {dash && (
            <div className="mg-workspace">
              <div className="mg-grid">
                <label className="field">
                  {tr('百炼地域')}
                  <select value={region} onChange={(e) => fromWorkspace(workspace, e.target.value)}>
                    <option value="cn-beijing">{tr('中国内地 · 北京')}</option>
                    <option value="ap-southeast-1">{tr('国际 · 新加坡')}</option>
                  </select>
                </label>
                <label className="field">
                  {tr('工作空间 ID')}
                  <input
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={tr('填写百炼控制台中的 ID')}
                    className="mono"
                    value={workspace}
                    maxLength={63}
                    onChange={(e) => fromWorkspace(e.target.value.trim().toLowerCase(), region)}
                  />
                </label>
              </div>
              <div className={'mg-help' + ((draft.baseUrl || workspace) && !address ? ' mg-warning' : '')}>
                {address?.local
                  ? tr('已使用本机测试地址，请勿填写云端密钥。')
                  : (draft.baseUrl || workspace) && !address
                    ? tr('请检查工作空间 ID 和地域，服务地址须以 /api/v1 结尾。')
                    : tr('填写 ID 自动生成地址，也可直接粘贴工作空间服务地址。')}
              </div>
            </div>
          )}
          {endpointField}
          {keyField}
          {modelField}
          {draft.kind === 'tts' && (
            <label className="field">
              {tr('音色 ID')}
              <input
                value={draft.voice ?? ''}
                required
                placeholder="alloy"
                onChange={(e) => change({ voice: e.target.value })}
              />
            </label>
          )}
          {advanced}
          {activationField}
        </fieldset>
        {feedback}
        <footer>
          {probeButton}
          <button type="button" className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button type="submit" className="btn primary" disabled={!!pending || !canTest}>
            {pending === 'save' && <Loader2 className="mg-spin" size={15} />}
            {tr('保存模型')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

export function Models({ state, go, sub, user, onSub }: PageProps) {
  const tr = useT()

  const [draft, setDraft] = useState<ModelDraft>()
  const [remove, setRemove] = useState<ModelConfig>()
  const [search, setSearch] = useVisitState<string>('models.q', '')
  const [pending, setPending] = useState('')
  const [checks, setChecks] = useState<Record<string, { signature: string; probe?: Probe; error?: string }>>(
    {},
  )
  const { models, agents } = state
  const admin = !user || user.role === 'admin'
  const audioTab = sub === 'audio' || sub === 'tts' || sub === 'asr'
  const matchesTab = (model: ModelConfig) =>
    !sub || sub === 'all' || (sub === 'audio' ? model.kind !== 'chat' : model.kind === sub)
  const matchesSearch = (model: ModelConfig) =>
    [model.model, model.name, model.baseUrl, tr(labels[model.kind]), tr(protocols[model.provider])].some(
      (value) => value.toLowerCase().includes(search.trim().toLowerCase()),
    )
  const visible = models.filter(matchesTab).filter(matchesSearch)
  function open(preset: Service, kind: Kind = 'chat') {
    setDraft({ ...template(preset, kind, tr), active: !models.some((m) => m.kind === kind && m.active) })
  }
  async function action(item: ModelConfig, command: 'test' | 'activate' | 'deactivate' | 'delete') {
    if (pending) return
    setPending(item.id)
    const signature = JSON.stringify(item)
    try {
      if (command === 'test') {
        const probe = await api<Probe>('/models/test', { id: item.id })
        setChecks((c) => ({ ...c, [item.id]: { signature, probe } }))
      } else if (command === 'delete') {
        await api('/models/' + item.id, undefined, 'DELETE')
        setRemove(undefined)
        toast('模型已移除')
      } else {
        await api('/models/' + item.id + '/' + command, {})
        toast(command === 'activate' ? '默认模型已更新' : tr('已恢复') + tr(fallback[item.kind]))
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : '操作失败'
      if (command === 'test') setChecks((c) => ({ ...c, [item.id]: { signature, error } }))
      else toast(modelError(error, tr), true)
    } finally {
      setPending('')
    }
  }
  if (sub === 'connect' && admin)
    return (
      <Editor
        quick
        models={models}
        initial={{ ...template(presets[5], 'chat', tr), active: false }}
        onClose={() => go('models', undefined, 'chat')}
      />
    )
  if (user?.role === 'operator')
    return (
      <div className="page mg-page">
        <header className="page-head">
          <div>
            <h1>{tr('选择服务模型')}</h1>
            <p>{tr('这些模型已由管理员接入。设置默认模型后，跟随默认配置的智能体将同步更新。')}</p>
          </div>
        </header>
        <div className="panel mg-list">
          {visible.map((m) => {
            const Icon = icons[m.kind]
            return (
              <div
                className="between"
                style={{ padding: 20, borderBottom: '1px solid var(--line)' }}
                key={m.id}
              >
                <div className="row">
                  <Icon size={18} />
                  {m.name}
                  <span className="muted">{tr(labels[m.kind])}</span>
                </div>
                <button
                  className={'btn sm' + (m.active ? '' : ' primary')}
                  onClick={() => action(m, m.active ? 'deactivate' : 'activate')}
                >
                  {m.active ? tr('取消默认') : tr('设为默认')}
                </button>
              </div>
            )
          })}
          {!visible.length && <div className="empty">{tr('该类型尚未接入模型，可联系管理员添加。')}</div>}
        </div>
      </div>
    )
  return (
    <div className="page mg-page">
      <div className="page-head">
        <div>
          <h1>{tr('模型接入')}</h1>
          <p>
            {admin
              ? tr('设置工作区默认模型，或在智能体中为不同业务指定模型。')
              : tr('可切换工作区默认模型。接入新服务与维护凭证请联系管理员。')}
          </p>
        </div>
        {admin && (
          <button
            className="btn primary"
            onClick={() => (audioTab ? open(localVoice, sub === 'tts' ? 'tts' : 'asr') : open(presets[0]))}
          >
            <Plus size={16} />
            {tr('添加模型')}
          </button>
        )}
      </div>
      <section className="mg-route panel">
        {kinds.map((kind) => {
          const model = models.find((item) => item.kind === kind && item.active)
          const Icon = icons[kind]
          return (
            <button
              key={kind}
              type="button"
              onClick={() => {
                if (!admin) return onSub?.(kind)
                if (model) setDraft(model)
                else open(kind === 'chat' ? presets[0] : localVoice, kind)
              }}
            >
              <span className={'mg-icon' + (model ? ' enabled' : '')}>
                <Icon size={19} />
              </span>
              <span className="mg-route-label">
                <span>{tr(labels[kind])}</span>
                <strong title={model?.name}>{model?.name || tr(fallback[kind])}</strong>
              </span>
              {admin && (model ? <Pencil size={14} /> : <Plus size={16} />)}
              {kind !== 'tts' && (
                <span className="mg-arrow">
                  <ArrowRight size={15} />
                </span>
              )}
            </button>
          )
        })}
      </section>
      <section>
        <div className="mg-toolbar">
          <h2>
            {sub === 'audio' ? tr('语音配置') : tr(labels[sub as Kind] || '模型列表')}{' '}
            <span>{visible.length}</span>
          </h2>
          <label>
            <Search size={15} />
            <input
              type="search"
              value={search}
              placeholder={tr('搜索模型、协议或地址')}
              aria-label={tr('搜索模型')}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
        </div>
        <div className="panel mg-list">
          {!visible.length && (
            <div className="mg-empty">
              <Unplug size={24} className="empty-icon" aria-hidden="true" />
              {models.length
                ? tr('没有匹配的模型')
                : admin
                  ? tr('还未接入模型，可从下方选择服务商快速配置')
                  : tr('请联系管理员接入模型')}
            </div>
          )}
          {visible.map((item) => {
            const count = agents.filter(
              (agent) =>
                item.kind === 'chat' &&
                (agent.modelId === item.id ||
                  agent.modelRoute?.alternatives.includes(item.id) ||
                  (!agent.modelId && item.active)),
            ).length
            const Icon = icons[item.kind]
            const check = checks[item.id]?.signature === JSON.stringify(item) && checks[item.id]
            return (
              <div key={item.id} className="mg-row">
                <div className="mg-title">
                  <span className="mg-icon">
                    <Icon size={17} />
                  </span>
                  <div>
                    <div>
                      <strong title={item.name}>{item.name}</strong>
                      {item.active && <span className="tag green">{tr('默认')}</span>}
                    </div>
                    <small className="mono" title={item.model}>
                      {item.model}
                    </small>
                  </div>
                </div>
                <div className="mg-endpoint">
                  <span>
                    {tr(protocols[item.provider])}
                    {item.hasKey && <KeyRound size={13} aria-label={tr('密钥已保存')} />}
                  </span>
                  <small title={item.baseUrl}>{item.baseUrl || tr('服务地址由管理员维护')}</small>
                </div>
                {item.kind === 'chat' ? (
                  <button type="button" className="mg-link" onClick={() => go('agents')}>
                    {count === 1 ? (
                      tr('1 个智能体')
                    ) : (
                      <>
                        {count} {tr('个智能体')}
                      </>
                    )}
                  </button>
                ) : (
                  <span className="muted">{tr(labels[item.kind])}</span>
                )}
                <div className="mg-actions">
                  {admin && (
                    <button className="btn sm" disabled={!!pending} onClick={() => action(item, 'test')}>
                      {pending === item.id && <Loader2 size={14} className="mg-spin" />}
                      {tr('测试连接')}
                    </button>
                  )}
                  <button
                    className="btn sm"
                    disabled={!!pending}
                    onClick={() => action(item, item.active ? 'deactivate' : 'activate')}
                  >
                    {item.active ? tr('取消默认') : tr('设为默认')}
                  </button>
                  {admin && (
                    <button
                      className="icon-btn"
                      title={tr('编辑模型')}
                      aria-label={tr('编辑 ') + item.name}
                      onClick={() => setDraft(item)}
                    >
                      <Pencil size={15} />
                    </button>
                  )}
                  {admin && (
                    <button
                      className="icon-btn"
                      title={tr('删除模型')}
                      aria-label={tr('删除 ') + item.name}
                      onClick={() => setRemove(item)}
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
                {check && (
                  <div className={'mg-message' + (check.error ? ' mg-error' : '')} role="status">
                    {check.probe ? (
                      <>
                        <CheckCircle2 size={15} />
                        {tr('测试通过 ·')} {check.probe.latencyMs} ms ·{' '}
                        {probeText(item.kind, check.probe.text, tr)}
                      </>
                    ) : (
                      <>
                        <CircleAlert size={15} />
                        {modelError(check.error || '', tr)}
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>
      {admin && (
        <section className="mg-presets">
          <h2>{tr('服务商预设')}</h2>
          <div>
            {audioTab
              ? voiceProviders(sub === 'tts' ? 'tts' : 'asr').map((service) => (
                  <button
                    type="button"
                    key={tr(service.title)}
                    onClick={() => open(service, sub === 'tts' ? 'tts' : 'asr')}
                  >
                    <AudioLines size={17} />
                    {tr(service.title)}
                    <Plus size={14} />
                  </button>
                ))
              : presets.map(({ title, Icon }, index) => (
                  <button type="button" key={tr(title)} onClick={() => open(presets[index])}>
                    <Icon size={17} />
                    {tr(title)}
                    <Plus size={14} />
                  </button>
                ))}
            {(!sub || sub === 'all' || sub === 'audio') && (
              <button type="button" onClick={() => open(miniMaxVoice, 'tts')}>
                <Volume2 size={17} />
                {tr(miniMaxVoice.title)}
                <Plus size={14} />
              </button>
            )}
            {!audioTab && (!sub || sub === 'all') && (
              <button type="button" onClick={() => open(qwenVoice, 'asr')}>
                <Mic size={17} />
                {tr(qwenVoice.title)}
                <Plus size={14} />
              </button>
            )}
          </div>
          <p className="mg-help">
            <LockKeyhole size={13} />
            {tr('密钥由服务端加密保存。测试连接会实际调用所选服务，可能产生费用。')}
          </p>
        </section>
      )}
      {draft && (
        <Editor
          initial={draft}
          models={models}
          onSaved={(model) => {
            if (!matchesSearch(model)) setSearch('')
            if (!matchesTab(model)) onSub?.(model.kind)
          }}
          onClose={() => {
            setDraft(undefined)
            setChecks({})
          }}
        />
      )}
      {remove && (
        <Modal title={tr('删除模型')} onClose={() => setRemove(undefined)} width={420}>
          <p className="mg-confirm">
            {tr('确认删除「')}
            {remove.name}
            {tr('」及其凭证？')}
            {remove.active && tr('工作区将恢复使用') + tr(fallback[remove.kind]) + tr('。')}
          </p>
          <div className="mg-actions">
            <button className="btn" onClick={() => setRemove(undefined)}>
              {tr('取消')}
            </button>
            <button className="btn danger" disabled={!!pending} onClick={() => action(remove, 'delete')}>
              {tr('确认删除')}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
