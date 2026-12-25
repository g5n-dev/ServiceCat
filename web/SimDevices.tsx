import { useLiveSignal } from './useLiveMotion'
import { useEffect, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  Cable,
  Cloud,
  Cpu,
  PhoneCall,
  PhoneOff,
  RefreshCw,
} from 'lucide-react'
import type { SessionBrief } from '../sessionBrief'
import { BriefFields, briefIssue, cleanBrief } from './BriefFields'
import { voiceHistoryLimit, type SimDevice } from '../sim'
import { api, format, Modal, tenantPrefix, type PageProps } from './ui'
import { useT } from './i18n'
import './sim-devices.css'

type Fleet = { devices: SimDevice[]; ready: boolean }
const engines = { cascade: '级联', realtime: '端到端', parallel: '级联 + 问候候选仲裁' }
function routeHint(d: SimDevice, engine = d.engine) {
  if (engine === 'cascade') return '使用工作区语音识别、对话和语音合成。'
  if (engine === 'parallel')
    return d.greetings?.length === 0
      ? '未授权并行问候，回复由工作区处理。'
      : '符合条件时，工作区 ASR 与实时模型并行。仅当两者识别出相同的授权问候语时，才采用实时回复。'
  if (d.realtimeRouting === 'guided')
    return '工作区可按策略向模型发送本地知识或订单状态。单号明确时可提前拟答，终稿核实后才播报。敏感请求由工作区处理并使用 TTS 回复。'
  if (d.realtimeRouting !== 'intent') return '实时模型直接回复，不触发工作区预取或工具。'
  return d.greetings?.length === 0
    ? '问候清单为空。实时模型只提供转写终稿，工作区按策略处理并使用 TTS 回复。'
    : '等待转写终稿。只有规则允许的清单内问候使用原生语音，其他输入交给工作区按策略处理并使用 TTS 回复。'
}

const disconnects: Record<string, string> = {
  timeout: '连接超时',
  protocol: '协议错误',
  shutdown: '服务关闭',
  storage: '存储异常',
  disconnect: '连接断开',
}
const statuses = {
  offline: '离线',
  idle: '空闲',
  ringing: '来电',
  dialing: '拨号中',
  answering: '接听中',
  connected: '通话中',
  ending: '挂断中',
}
const size = (n: number) =>
  n >= 1048576 ? (n / 1048576).toFixed(2) + ' MiB' : (n / 1024).toFixed(1) + ' KiB'

export default function SimDevices({ state, go }: PageProps) {
  const tr = useT()
  const [fleet, setFleet] = useState<Fleet>()
  const [id, choose] = useState('')
  const [error, fail] = useState('')
  const [epoch, reload] = useState(0)
  const [busy, lock] = useState(false)
  const devices = fleet?.devices || []
  const active = devices.find((d) => d.id === id) ?? devices[0]
  const routed = active?.engine === 'realtime' && (active.realtimeRouting ?? 'direct') !== 'direct'
  const agent = state.agents.find((a) => a.id === active?.agentId)
  const call = active?.sessionId ? state.sessions.find((s) => s.id === active.sessionId) : undefined
  const utterance = call?.messages.findLast((m) => m.role === 'user')
  const response = call?.messages.findLast((m) => m.role === 'assistant' || m.role === 'operator')
  const status = useLiveSignal<HTMLSpanElement>(active?.id, active?.status)
  const rx = useLiveSignal<HTMLElement>(
    active?.id,
    active && size(active.rxBytes),
    active?.status === 'connected',
  )
  const tx = useLiveSignal<HTMLElement>(
    active?.id,
    active && size(active.txBytes),
    active?.status === 'connected',
  )
  const [problem, warn] = useState('')
  const refresh = () => reload((n) => n + 1)
  useEffect(() => {
    if (busy) return
    const ctrl = new AbortController()
    let timer: number
    async function read() {
      try {
        const data = await api<Fleet>(
          '/sim',
          undefined,
          'GET',
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(6000)]),
        )
        if (!ctrl.signal.aborted) {
          setFleet(data)
          fail('')
        }
      } catch (e) {
        if (!ctrl.signal.aborted) fail((e as Error).message)
      }
      if (!ctrl.signal.aborted) timer = window.setTimeout(read, document.hidden ? 12000 : 2000)
    }
    void read()
    return () => {
      ctrl.abort()
      clearTimeout(timer)
    }
  }, [epoch, busy])
  async function command(payload: object) {
    if (!active || busy || error) return
    lock(true)
    warn('')
    try {
      const result = await api<SimDevice>(
        '/sim/' + encodeURIComponent(active.id),
        payload,
        'POST',
        AbortSignal.timeout(10000),
      )
      setFleet((f) => f && { ...f, devices: f.devices.map((d) => (d.id === result.id ? result : d)) })
    } catch (e) {
      warn((e as Error).message)
    } finally {
      lock(false)
    }
  }
  const online = devices.filter((d) => d.status !== 'offline').length
  const connected = devices.filter((d) => d.status === 'connected').length
  return (
    <div className="page sd-page">
      <header className="page-head">
        <div>
          <h1>{tr('语音终端')}</h1>
          <p>
            {tr('管理通过设备协议接入的终端，查看通话状态和双向音频。使用浏览器麦克风请前往「实时语音」。')}
          </p>
        </div>
        <div className="row">
          <button className="btn" disabled={busy} onClick={refresh}>
            <RefreshCw size={15} />
            {tr('刷新')}
          </button>
          <button className="btn primary" onClick={() => go('trace', undefined, 'voice')}>
            {tr('通话记录')}
            <ArrowUpRight size={15} />
          </button>
        </div>
      </header>
      {error && (
        <p role="alert" className="danger">
          {tr('设备状态未更新')} · {tr(error)}
        </p>
      )}
      {!fleet && !error && <p>{tr('正在加载')}</p>}
      {fleet && (
        <>
          <section className="panel sd-path">
            <div>
              <Cloud />
              <section>
                <b>ServiceCat</b>
                <small>{tr((active?.ready ?? fleet.ready) ? '语音模型已配置' : '待配置语音模型')}</small>
              </section>
            </div>
            <span>WSS</span>
            <div>
              <Cpu />
              <section>
                <b>{tr('已绑定终端')}</b>
                <small>
                  {tr('在线')} {online} / {devices.length}
                </small>
              </section>
            </div>
            <span>{tr('双向音频')}</span>
            <div>
              <PhoneCall />
              <section>
                <b>{tr('终端通话')}</b>
                <small>
                  {tr('通话中')} {connected}
                </small>
              </section>
            </div>
          </section>
          {!fleet.ready && active?.engine !== 'realtime' && (
            <div className="sd-warning">
              {tr('接打电话前请配置语音识别和语音合成。')}{' '}
              <button className="tm-related" onClick={() => go('models', undefined, 'audio')}>
                {tr('语音配置')} ↗
              </button>
            </div>
          )}
          {active && (
            <section className="sd-columns">
              <aside className="panel">
                <h2>
                  {tr('设备列表')} <small>{devices.length}</small>
                </h2>
                {devices.map((d) => (
                  <button
                    key={d.id}
                    aria-pressed={active.id === d.id}
                    disabled={busy}
                    onClick={() => {
                      choose(d.id)
                      warn('')
                    }}
                  >
                    <span>{d.id}</span>
                    <small>{tr(statuses[d.status])}</small>
                  </button>
                ))}
              </aside>
              <div className="panel sd-station">
                <div className="sd-heading">
                  <h2>{active.id}</h2>
                  <span
                    ref={status}
                    data-device-status={active.status}
                    className={'tag ' + (active.status === 'offline' ? '' : 'green')}
                  >
                    {tr(statuses[active.status])}
                  </span>
                  <small>
                    {tr('智能体')} · {agent?.name ?? active.agentId} ·{' '}
                    {tr(active.autoAnswer ? '自动接听' : '手动接听')}
                  </small>
                </div>
                <div className="sd-pipeline">
                  <strong>{tr(engines[active.engine])}</strong>
                  {active.engine !== 'realtime' && <span>ASR → {tr('对话引擎')} → TTS</span>}
                  {routed && (
                    <span>{tr(active.realtimeRouting === 'guided' ? '只读结果注入' : '实时转写分流')}</span>
                  )}
                  {(active.engine !== 'realtime' || routed) && agent?.modelRoute && (
                    <span>
                      {tr('对话模型上限')} × {1 + agent.modelRoute.alternatives.length}
                    </span>
                  )}
                  {(active.engine !== 'realtime' || routed) && active.computeWindows && (
                    <span>
                      {tr('合成目标字数')} {active.computeWindows.join(' → ')}
                    </span>
                  )}
                  {active.initialBytes !== undefined && (
                    <span>
                      {tr('流控起始窗口')} {size(active.initialBytes)}
                    </span>
                  )}
                  {active.engine !== 'cascade' && (
                    <>
                      <span>
                        {active.provider === 'dashscope' ? 'Qwen Omni Realtime' : 'OpenAI Realtime'}
                      </span>
                      <span>
                        {tr('实时模型历史消息上限')} {voiceHistoryLimit(active)}
                      </span>
                    </>
                  )}
                  {active.engine === 'parallel' && (
                    <span>
                      {tr('仲裁等待')} {active.arbitrationMs ?? 350} ms
                    </span>
                  )}
                </div>
                {active.engine !== 'cascade' && <small>{tr(routeHint(active))}</small>}
                {active.observerProvider && (
                  <small>
                    <b>{tr('转写复核')}</b> ·{' '}
                    {active.observerProvider === 'dashscope' ? 'DashScope' : 'OpenAI'} ·{' '}
                    {tr('部署配置。额外发送音频，仅比对转写，不生成回复。')}
                  </small>
                )}
                {!active.ready && active.engine !== 'cascade' && (
                  <small>
                    {tr('请核对端到端引擎的服务地址和密钥。')}
                    {routed && (
                      <>
                        {' '}
                        {tr('转写分流还需启用工作区语音合成。')}{' '}
                        <button className="tm-related" onClick={() => go('models', undefined, 'audio')}>
                          {tr('语音配置')} ↗
                        </button>
                      </>
                    )}
                  </small>
                )}
                {['idle', 'offline'].includes(active.status) &&
                  (active.engine === 'parallel' || (active.allowedEngines?.length ?? 0) > 1) && (
                    <Engine
                      key={active.id + ':' + active.engine + ':' + active.arbitrationMs}
                      d={active}
                      disabled={busy || !!error}
                      apply={command}
                    />
                  )}
                <div className="sd-traffic">
                  <div>
                    <ArrowUp size={16} />
                    {tr('设备上行')} <b ref={rx}>{size(active.rxBytes)}</b>
                  </div>
                  <div>
                    <ArrowDown size={16} />
                    {tr('云端下行')} <b ref={tx}>{size(active.txBytes)}</b>
                  </div>
                </div>
                {active.status === 'connected' && (
                  <section className="sd-flow">
                    {active.flow ? (
                      <>
                        <div>
                          <b>{tr('下行在途')}</b>
                          <span>
                            {size(active.flow.pendingBytes)} / {size(active.flow.windowBytes)}
                          </span>
                        </div>
                        <div className="sd-meter" key={active.id}>
                          <progress
                            aria-label={tr('下行在途')}
                            max={active.flow.windowBytes}
                            value={active.flow.pendingBytes}
                          />
                          {active.flow.targetBytes != null && active.flow.windowBytes > 0 && (
                            <i
                              aria-hidden="true"
                              title={tr('下行目标') + ' · ' + size(active.flow.targetBytes)}
                              style={{
                                left: (100 * active.flow.targetBytes) / active.flow.windowBytes + '%',
                              }}
                            />
                          )}
                        </div>
                        <div className="sd-flow-meta">
                          <span>
                            {tr('下行目标')} <b>{size(active.flow.targetBytes ?? active.flow.windowBytes)}</b>
                          </span>
                          <span>
                            {tr('上行目标（帧）')} <b>{active.flow.uploadTarget ?? '—'}</b>
                          </span>
                          <span>
                            {tr('满窗回执')}{' '}
                            <b>{active.flow.ackMs == null ? '—' : active.flow.ackMs + ' ms'}</b>
                          </span>
                          <span>
                            {tr('本段调窗')} <b>{active.flow.adjustments ?? 0}</b>
                          </span>
                          <span>
                            {tr('单段积压峰值')} <b>{size(active.flow.peakBytes)}</b>
                          </span>
                          <span>
                            {tr('丢弃帧')} <b>{active.flow.droppedFrames}</b>
                          </span>
                          <span>
                            {tr('打断次数')} <b>{active.flow.stops}</b>
                          </span>
                          <span>
                            {tr('终端停播')}{' '}
                            <b>{active.flow.stopMs === undefined ? '—' : active.flow.stopMs + ' ms'}</b>
                          </span>
                        </div>
                      </>
                    ) : (
                      <small>{tr('旧协议，未启用终端流控')}</small>
                    )}
                    <button className="btn sm" onClick={() => go('trace', undefined, 'system')}>
                      {tr('系统 APM')} ↗
                    </button>
                  </section>
                )}
                {active.status === 'offline' && active.disconnectedAt && (
                  <small>
                    {tr(disconnects[active.disconnectReason || ''] || '连接断开')} ·{' '}
                    {format(active.disconnectedAt)}
                  </small>
                )}
                {!active.sessionId &&
                  active.lastSessionId &&
                  state.sessions.some((s) => s.id === active.lastSessionId) && (
                    <button className="btn sm" onClick={() => go('sessions', active.lastSessionId)}>
                      <AudioLines size={15} />
                      {tr('上次通话')} ↗
                    </button>
                  )}
                {!agent?.enabled && <p>{tr('请启用绑定的智能体。')}</p>}
                <Controls
                  device={active}
                  rules={state.rules}
                  key={active.id + ':' + active.engine + ':' + active.status + ':' + active.callId}
                  ready={active.ready}
                  disabled={busy || !!error}
                  run={(action, number, brief) =>
                    command(
                      action === 'dial'
                        ? { action, number, brief }
                        : { action, callId: active.callId, brief },
                    )
                  }
                />
                {problem && (
                  <p className="danger" role="alert">
                    {tr(problem)} · {tr('请先核对设备状态再重试。')}
                  </p>
                )}
                {call && (
                  <section className="sd-transcript">
                    <div>
                      <b>{tr('本机通话')}</b> <small>{call.name}</small>
                    </div>
                    {utterance && (
                      <p>
                        <b>{tr('客户')}</b>
                        {utterance.text}
                      </p>
                    )}
                    {response && (
                      <p>
                        <b>{tr(response.role === 'assistant' ? '智能体' : '坐席')}</b>
                        {response.text}
                      </p>
                    )}
                    {utterance?.caseInfo?.simDownlinkMs !== undefined && (
                      <button className="btn sm" onClick={() => go('quality', utterance.id, 'metrics')}>
                        Tvoice · {utterance.caseInfo.simDownlinkMs} ms ↗
                      </button>
                    )}
                  </section>
                )}
                {active.sessionId && (
                  <button className="btn sm" onClick={() => go('sessions', active.sessionId)}>
                    <AudioLines size={15} />
                    {tr('查看通话会话')} ↗
                  </button>
                )}
              </div>
            </section>
          )}
          <details className="panel sd-setup" open={!devices.length}>
            <summary>
              <Cable size={17} />
              {tr('接入示例 · Linux SIM 网关')}
            </summary>
            <ol>
              <li>
                <b>{tr('注册设备')}</b>
                <p>
                  {tr(
                    '在服务端通过 SERVICECAT_SIM_DEVICES 绑定租户、设备、智能体和独立令牌，按需设置可拨号码。',
                  )}
                </p>
              </li>
              <li>
                <b>{tr('连接通话音频')}</b>
                <p>{tr('在设备上配置 AT 串口和通话专用的 ALSA 录放设备，启动 sdk/sim 客户端。')}</p>
              </li>
              <li>
                <b>{tr('核对连接')}</b>
                <p>{tr('网关通过 WSS 连接云端。请替换为设备可达的 TLS 域名，空闲后用已授权的号码测试。')}</p>
                <code>
                  wss://{location.host}
                  {tenantPrefix}/api/sim/{active?.id || '{deviceId}'}/stream
                </code>
              </li>
            </ol>
          </details>
        </>
      )}
    </div>
  )
}
type Action = (action: 'dial' | 'answer' | 'hangup', number?: string, brief?: SessionBrief) => void
function Controls({
  device: d,
  rules,
  ready,
  disabled,
  run,
}: {
  device: SimDevice
  rules: PageProps['state']['rules']
  ready: boolean
  disabled: boolean
  run: Action
}) {
  const tr = useT()
  const [number, set] = useState('')
  const [confirm, ask] = useState(false)
  const [draft, edit] = useState<SessionBrief>({})
  const cleaned = cleanBrief(draft)
  const brief = d.engine === 'cascade' && Object.keys(cleaned).length ? cleaned : undefined
  const issue = brief && briefIssue(brief)
  const settings = d.engine === 'cascade' && (
    <details className="sd-brief">
      <summary>
        {tr('本次通话背景')}
        {brief ? ' · ' + tr('已设置') : ''}
      </summary>
      <BriefFields rules={rules} value={draft} change={edit} disabled={disabled} />
      {issue && <small role="alert">{tr(issue)}</small>}
    </details>
  )
  if (d.status === 'offline') return <p>{tr('等待终端连接')}</p>
  if (d.status !== 'idle')
    return (
      <>
        {d.status === 'ringing' && settings}
        <div className="row">
          {d.status === 'ringing' && (
            <button
              className="btn primary"
              disabled={disabled || !ready || !d.callId || !!issue}
              onClick={() => run('answer', undefined, brief)}
            >
              <PhoneCall size={16} />
              {tr('接听')}
            </button>
          )}
          <button
            className="btn danger"
            disabled={disabled || !d.callId || d.status === 'ending'}
            onClick={() => run('hangup')}
          >
            <PhoneOff size={16} />
            {tr(d.status === 'ringing' ? '拒接' : '挂断')}
          </button>
        </div>
      </>
    )
  if (!d.canDial) return <p>{tr('仅接听，未配置可拨号码。')}</p>
  return (
    <>
      {settings}
      <div className="sd-dial">
        <input
          type="tel"
          autoComplete="off"
          aria-label={tr('被叫号码')}
          placeholder={tr('已授权的号码（+国家码）')}
          maxLength={16}
          value={number}
          onChange={(e) => set(e.target.value.trim())}
        />
        <button
          className="btn primary"
          disabled={!ready || disabled || !!issue || !/^\+[1-9]\d{6,14}$/.test(number)}
          onClick={() => ask(true)}
        >
          <PhoneCall size={15} />
          {tr('拨号')}
        </button>
        {confirm && (
          <Modal title={tr('确认拨打真实电话')} onClose={() => ask(false)}>
            <p>
              {d.id} → <b>{number}</b>
            </p>
            <p>{tr('将通过所选终端呼出，可能产生通话费用。使用 SIM 网关时请核对运营商资费。')}</p>
            <div className="sd-confirm">
              <button className="btn" data-initial-focus onClick={() => ask(false)}>
                {tr('取消')}
              </button>
              <button
                className="btn primary"
                disabled={disabled || !ready}
                onClick={() => {
                  ask(false)
                  run('dial', number, brief)
                  set('')
                }}
              >
                {tr('确认拨号')}
              </button>
            </div>
          </Modal>
        )}
      </div>
    </>
  )
}

function Engine({ d, disabled, apply }: { d: SimDevice; disabled: boolean; apply: (v: object) => void }) {
  const tr = useT()
  const [engine, choose] = useState(d.engine)
  const [ms, wait] = useState(String(d.arbitrationMs ?? 350))
  return (
    <details className="sd-engine">
      <summary>{tr('调整语音路径')}</summary>
      <div>
        <label>
          {tr('对话引擎')}
          <select
            value={engine}
            disabled={disabled}
            onChange={(e) => choose(e.target.value as SimDevice['engine'])}
          >
            {(d.allowedEngines ?? [d.engine]).map((v) => (
              <option key={v} value={v}>
                {tr(engines[v])}
              </option>
            ))}
          </select>
        </label>
        {engine === 'parallel' && (
          <label>
            {tr('仲裁等待')} · ms
            <input
              type="number"
              min={0}
              max={2000}
              step={1}
              value={ms}
              disabled={disabled}
              onChange={(e) => wait(e.target.value)}
            />
          </label>
        )}
        <button
          className="btn sm"
          disabled={disabled || !ms || !Number.isInteger(+ms) || +ms < 0 || +ms > 2000}
          onClick={() => apply({ action: 'configure', engine, arbitrationMs: +ms })}
        >
          {tr('应用到此终端')}
        </button>
      </div>
      <small>
        {engine !== d.engine && engine !== 'cascade' && (
          <>
            {tr('实时模型历史消息上限')} {voiceHistoryLimit(d, engine)} ·{' '}
          </>
        )}
        {(engine !== d.engine || engine === 'cascade') && tr(routeHint(d, engine))}{' '}
        {tr('重启后恢复部署配置。')}
      </small>
    </details>
  )
}
