import { ButtonGroup } from './ButtonGroup'
import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { AudioLines, Check, FolderOpen, Trash2, X } from 'lucide-react'
import { presetKey, turnTtsPresets, ttsIssues, type TtsLabel, type TtsPreset } from '../trainingTts'
import type { Turn } from '../turns'
import { useT } from './i18n'
import { TtsPlayer } from './TtsPlayer'
import './tts-review.css'

const dimensions = [
  ['naturalness', '拟人度', '听起来像真人说话'],
  ['emotion', '情绪', '语气贴合语境'],
  ['pauses', '停顿', '断句与呼吸自然'],
  ['pace', '语速', '快慢与节奏合适'],
  ['pronunciation', '发音', '吐字清楚、读音准确'],
] as const

type Props = {
  value: TtsLabel
  onChange: (value: TtsLabel | undefined) => void
  initialText?: string
  sourceTurn?: Turn
  presets: TtsPreset[]
  savedPreset?: TtsPreset
}

function Recording({
  value,
  patch,
  sourceTurn,
  presets,
  savedPreset,
}: Pick<Props, 'value' | 'sourceTurn' | 'presets' | 'savedPreset'> & {
  patch: (fields: Partial<TtsLabel>) => void
}) {
  const tr = useT()
  const input = useRef<HTMLInputElement>(null)
  const receipts = useMemo(
    () => (sourceTurn ? turnTtsPresets(sourceTurn.session.id, sourceTurn.input.id, sourceTurn.events) : []),
    [sourceTurn],
  )
  const selected = value.preset && presetKey(value.preset)
  const historical = savedPreset && !presets.some((p) => presetKey(p) === presetKey(savedPreset))
  const choose = (preset: TtsPreset) => patch({ voice: preset.voice, preset })
  const [file, select] = useState<File>()
  const [local, preview] = useState<{ src: string; digest: string }>()
  const [error, warn] = useState('')
  const pending = !!file && !local
  const fingerprint = value.clipId.trim().startsWith('sha256:')
  const verified = fingerprint && value.clipId.trim() === local?.digest

  function status() {
    if (pending) return tr('正在读取录音…')
    if (!crypto.subtle) return tr('本机试听不上传文件。当前环境无法生成指纹，请手动填写录音编号。')
    if (verified) return tr('录音指纹已核对。文件仅在本机播放。')
    return tr('仅在本机播放，不上传文件。可填写已有编号，或选取录音生成指纹。')
  }
  function clear(message = '') {
    preview(undefined)
    select(undefined)
    warn(message)
  }
  // Read the latest draft when the file finishes loading. An editor may be
  // typing the transcript or scoring while a large file is being hashed.
  const ready = useEffectEvent((url: string, digest: string) => {
    if (fingerprint && value.clipId.trim() !== digest) {
      clear('文件与已保存的录音指纹不符，请重新选择。')
      return
    }
    if (!value.clipId.trim() && digest) patch({ clipId: digest })
    preview({ src: url, digest })
  })
  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    const probe = new Audio()
    let current = true
    function releaseProbe() {
      probe.onerror = null
      probe.onloadedmetadata = null
      probe.removeAttribute('src')
      probe.load()
    }
    function fail() {
      if (current) clear('无法读取录音，请选择可播放的音频文件。')
    }
    probe.preload = 'metadata'
    probe.onerror = fail
    probe.onloadedmetadata = async () => {
      if (!Number.isFinite(probe.duration) || probe.duration <= 0) return fail()
      releaseProbe()
      try {
        let digest = ''
        if (crypto.subtle) {
          const data = await file.arrayBuffer()
          if (!current) return
          const bytes = await crypto.subtle.digest('SHA-256', data)
          digest =
            'sha256:' + Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('')
        }
        if (current) ready(url, digest)
      } catch {
        fail()
      }
    }
    probe.src = url
    return () => {
      current = false
      if (probe.hasAttribute('src')) releaseProbe()
      URL.revokeObjectURL(url)
    }
  }, [file])

  return (
    <>
      <div className="ta-row">
        <input
          ref={input}
          type="file"
          accept="audio/*"
          hidden
          onChange={(event) => {
            const next = event.target.files?.[0]
            event.target.value = ''
            if (!next) return
            if (!next.size || (next.type && !next.type.startsWith('audio/')))
              return clear('无法读取录音，请选择可播放的音频文件。')
            if (next.size > 32 * 1024 * 1024) return clear('本机试听支持 32 MB 以内的录音。')
            warn('')
            select(next)
          }}
        />
        {file ? (
          <button type="button" className="btn sm" onClick={() => clear()}>
            <X size={14} />
            {tr(pending ? '取消读取' : '关闭本机试听')}
          </button>
        ) : (
          <button type="button" className="btn sm" onClick={() => input.current?.click()}>
            <FolderOpen size={14} />
            {tr('选择本机录音')}
          </button>
        )}
        <small role="status">{status()}</small>
      </div>
      {error && (
        <div className="ta-error" role="alert">
          {tr(error)}
        </div>
      )}
      <TtsPlayer src={local?.src} mix={value.mix} onChange={(mix) => patch({ mix })} />
      <div className="tts-pair">
        <label className="ta-note">
          {tr('录音编号或指纹')}
          <input
            className={fingerprint ? 'tts-hash' : undefined}
            required
            maxLength={120}
            value={value.clipId}
            readOnly={pending || verified}
            onChange={(event) => {
              const clipId = event.target.value
              // A manual ID stays editable during playback. Pasting a hash
              // must pass the same check as loading a file against that hash.
              if (local && clipId.trim().startsWith('sha256:') && clipId.trim() !== local.digest)
                return clear('文件与已保存的录音指纹不符，请重新选择。')
              patch({ clipId })
            }}
          />
        </label>
        <label className="ta-note">
          {tr('音色名称')}
          <input
            required
            maxLength={128}
            value={value.voice}
            onChange={(event) => patch({ voice: event.target.value, preset: undefined })}
          />
        </label>
      </div>
      {receipts.length > 0 && (
        <ButtonGroup className="tts-tags ta-row" aria-label={tr('本轮合成')}>
          <small>{tr('本轮合成')}</small>
          {receipts.map((preset) => (
            <button
              key={presetKey(preset)}
              type="button"
              title={tr('确认试听录音对应本次合成后再选择')}
              aria-pressed={selected === presetKey(preset)}
              onClick={() => choose(preset)}
            >
              {selected === presetKey(preset) && <Check size={12} />}
              {preset.voice} · {preset.provider} · {preset.model}
            </button>
          ))}
        </ButtonGroup>
      )}
      {(presets.length > 0 || historical) && (
        <ButtonGroup className="tts-tags ta-row" aria-label={tr('可选音色')}>
          <small>{tr('可选音色')}</small>
          {presets.map((preset) => {
            const id = presetKey(preset)
            const source = preset.provider + ' · ' + preset.model
            return (
              <button
                key={id}
                type="button"
                title={source}
                aria-pressed={selected === id}
                onClick={() => choose(preset)}
              >
                {selected === id && <Check size={12} />}
                {preset.voice}
                {(presets.length > 1 || historical) && ' · ' + source}
              </button>
            )
          })}
          {historical && savedPreset && (
            <button
              type="button"
              aria-pressed={selected === presetKey(savedPreset)}
              onClick={() => choose(savedPreset)}
            >
              {tr('原听评预设')} · {savedPreset.voice} · {savedPreset.model}
            </button>
          )}
        </ButtonGroup>
      )}
      {value.preset ? (
        <div className="ta-row">
          <small className="ta-wrap">
            {tr('标注人所选模型')} · {value.preset.provider} · {value.preset.model}
          </small>
          <button type="button" className="tm-related" onClick={() => patch({ preset: undefined })}>
            {tr('解除音色关联')}
          </button>
        </div>
      ) : (
        value.voice.trim() && <small>{tr('手动音色，未关联模型')}</small>
      )}
    </>
  )
}

// Native radio groups keep arrow navigation and one tab stop per dimension.
// Number keys additionally move down a row, but only within the focused scale.
function rate(event: KeyboardEvent<HTMLDivElement>) {
  if (
    !(event.target instanceof HTMLInputElement) ||
    !/^[1-5]$/.test(event.key) ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  )
    return
  event.preventDefault()
  if (event.repeat) return
  const selector = 'input[value="' + event.key + '"]'
  const choice = event.currentTarget.querySelector<HTMLInputElement>(selector)
  choice?.click()
  const next = event.currentTarget.nextElementSibling
  const focus =
    next?.querySelector<HTMLInputElement>('input:checked') ??
    next?.querySelector<HTMLInputElement>(selector) ??
    choice
  focus?.focus()
}

// Preview horizontal scrubbing on the scale only. Commit one draft edit on
// release and let the browser cancel the gesture when the page scrolls.
function useScrub() {
  const scale = useRef({ start: 0, step: 0 })
  return (event: PointerEvent<HTMLDivElement>) => {
    const row = event.currentTarget
    if (event.type === 'pointerdown') {
      if (
        !event.isPrimary ||
        event.button !== 0 ||
        !(event.target instanceof HTMLInputElement) ||
        event.target.matches(':disabled')
      )
        return
      const choices = row.querySelectorAll<HTMLInputElement>('input')
      const first = choices[0].getBoundingClientRect()
      scale.current = {
        start: first.left + first.width / 2,
        step: choices[1].getBoundingClientRect().left - first.left,
      }
      row.setPointerCapture(event.pointerId)
    }
    if (!row.hasPointerCapture(event.pointerId)) return
    const { start, step } = scale.current
    const score = Math.min(5, Math.max(1, 1 + Math.round((event.clientX - start) / step)))
    const next = row.querySelector<HTMLInputElement>('input[value="' + score + '"]')
    if (!next) return
    const previous = row.querySelector('[data-preview]')
    if (event.type === 'pointerup') {
      previous?.removeAttribute('data-preview')
      next.click()
      next.focus()
    } else if (previous !== next) {
      previous?.removeAttribute('data-preview')
      next.setAttribute('data-preview', '')
    }
  }
}

export default function TtsListening({
  value,
  onChange,
  initialText,
  sourceTurn,
  presets,
  savedPreset,
}: Props) {
  const tr = useT()
  const id = useId()
  const scrub = useScrub()
  const [removing, confirm] = useState(false)
  const patch = (fields: Partial<TtsLabel>) => {
    if (removing) confirm(false)
    onChange({ ...value, ...fields })
  }
  const count = dimensions.filter(([key]) => Number.isFinite(value[key])).length
  return (
    <section className="tts-review" aria-label={tr('TTS 拟人度听评')}>
      <header className="ta-row ta-between">
        <strong className="ta-row">
          <AudioLines size={17} />
          {tr('TTS 拟人度听评')}
          <small>{count} / 5</small>
        </strong>
        {removing ? (
          <div className="ta-row">
            <button type="button" className="btn sm" onClick={() => confirm(false)}>
              {tr('取消')}
            </button>
            <button
              type="button"
              className="btn sm danger"
              onClick={() => {
                confirm(false)
                onChange(undefined)
              }}
            >
              {tr('确认移除听评')}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('移除听评')}
            title={tr('移除听评')}
            onClick={() => confirm(true)}
          >
            <Trash2 size={15} />
          </button>
        )}
      </header>
      <Recording
        value={value}
        patch={patch}
        sourceTurn={sourceTurn}
        presets={presets}
        savedPreset={savedPreset}
      />
      <div className="ta-note">
        <div className="ta-row ta-between">
          <label htmlFor={id}>{tr('实际合成文本')}</label>
          {initialText?.trim() && !value.transcript && (
            <button type="button" className="tm-related" onClick={() => patch({ transcript: initialText })}>
              {tr('带入当前答复')}
            </button>
          )}
        </div>
        <textarea
          id={id}
          required
          rows={2}
          maxLength={12000}
          value={value.transcript}
          onChange={(event) => patch({ transcript: event.target.value })}
        />
      </div>
      <div className="ta-row ta-between">
        <b>{tr('人声评分')}</b>
        <small>{tr('点击或滑动评分，按 1–5 连续评分。5 分最高。')}</small>
      </div>
      <div className="tts-scale">
        {dimensions.map(([key, name, hint]) => (
          <div
            key={key}
            className="tts-row"
            role="radiogroup"
            aria-label={tr(name)}
            onKeyDown={rate}
            onPointerDown={scrub}
            onPointerMove={scrub}
            onPointerUp={scrub}
            onLostPointerCapture={(event) =>
              event.currentTarget.querySelector('[data-preview]')?.removeAttribute('data-preview')
            }
          >
            <div>
              <b>{tr(name)}</b>
              <small>{tr(hint)}</small>
            </div>
            {[1, 2, 3, 4, 5].map((score) => (
              <label key={score}>
                <input
                  required
                  type="radio"
                  name={id + key}
                  value={score}
                  checked={value[key] === score}
                  aria-keyshortcuts={String(score)}
                  aria-label={tr(name) + ' ' + score + ' ' + tr('分')}
                  onChange={() => patch({ [key]: score })}
                />
                <span>{score}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
      <ButtonGroup className="tts-tags ta-row" aria-label={tr('听感缺陷')}>
        <small>{tr('听感缺陷（选填）')}</small>
        {ttsIssues.map((issue) => {
          const checked = value.issues.includes(issue)
          return (
            <button
              type="button"
              key={issue}
              aria-pressed={checked}
              onClick={() =>
                patch({
                  issues: checked
                    ? value.issues.filter((current) => current !== issue)
                    : [...value.issues, issue],
                })
              }
            >
              {checked && <Check size={12} />}
              {tr(issue)}
            </button>
          )
        })}
      </ButtonGroup>
    </section>
  )
}
