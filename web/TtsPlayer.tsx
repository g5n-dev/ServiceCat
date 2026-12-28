import { RangeInput } from './RangeInput'
import { ButtonGroup } from './ButtonGroup'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Coffee, Headphones, LoaderCircle, RotateCcw, TrafficCone } from 'lucide-react'
import { ambienceScenes, type AmbienceScene, type TtsLabel } from '../trainingTts'
import { useT } from './i18n'
import './tts-player.css'

type Mix = NonNullable<TtsLabel['mix']>
type Props = { src?: string; mix?: Mix; onChange: (mix?: Mix) => void }
const shortcuts = [
  { id: undefined, title: '原声', Icon: Headphones },
  { id: 'cafe', title: ambienceScenes.cafe, Icon: Coffee },
  { id: 'street', title: ambienceScenes.street, Icon: TrafficCone },
] as const
const moreScenes = (Object.keys(ambienceScenes) as AmbienceScene[]).filter(
  (scene) => !shortcuts.some(({ id }) => scene === id),
)

// The local file stays in the browser's native, seekable media pipeline.
// Keep only the two most recently heard ambience tracks for A/B replay.
function createMixer(audio: HTMLAudioElement) {
  const context = new AudioContext()
  const dry = context.createGain()
  dry.connect(context.destination)
  const cache = new Map<AmbienceScene, AudioBuffer>()
  let voice: MediaElementAudioSourceNode | undefined
  let buffer: AudioBuffer | undefined
  let active: { track: AudioBufferSourceNode; wet: GainNode } | undefined
  let gainDb = -12
  function level() {
    // Preserve the requested amplitude ratio with a bounded sum of gains.
    // Muting the native player must also silence the independent loop.
    const ratio = buffer ? 10 ** (gainDb / 20) : 0
    const scale = buffer ? 0.97 / (1 + ratio) : 1
    const now = context.currentTime
    dry.gain.setTargetAtTime(scale, now, 0.01)
    if (!active) return
    const gain = active.wet.gain
    if (audio.muted || !audio.volume) gain.setValueAtTime(0, now)
    else gain.setTargetAtTime(scale * ratio * audio.volume, now, 0.01)
  }
  function stop() {
    if (!active) return
    const { track, wet } = active
    active = undefined
    const now = context.currentTime
    if (audio.paused || audio.ended || audio.seeking) {
      wet.disconnect()
      track.stop()
    } else {
      wet.gain.setTargetAtTime(0, now, 0.005)
      track.stop(now + 0.03)
    }
  }
  function resume() {
    if (!audio.paused && !audio.ended) void context.resume().catch(() => audio.pause())
  }
  function play() {
    resume()
    if (!buffer || active || audio.paused || audio.ended || audio.seeking || audio.readyState < 3) return
    const track = context.createBufferSource()
    track.buffer = buffer
    track.loop = true
    track.playbackRate.value = audio.playbackRate
    const wet = context.createGain()
    wet.gain.value = 0
    track.connect(wet).connect(context.destination)
    track.onended = () => {
      track.disconnect()
      wet.disconnect()
    }
    active = { track, wet }
    level()
    track.start(0, audio.currentTime % buffer.duration)
  }
  function reset() {
    stop()
    buffer = undefined
    level()
  }
  const listeners = new AbortController()
  const subscribe = (event: string, handler: () => void) =>
    audio.addEventListener(event, handler, { signal: listeners.signal })
  subscribe('play', resume)
  subscribe('playing', play)
  subscribe('seeked', play)
  for (const event of ['waiting', 'seeking', 'emptied']) subscribe(event, stop)
  function idle() {
    stop()
    void context.suspend()
  }
  if (audio.paused) idle()
  for (const event of ['pause', 'ended', 'error']) subscribe(event, idle)
  subscribe('volumechange', level)
  subscribe('ratechange', () => {
    if (active) active.track.playbackRate.value = audio.playbackRate
  })
  return {
    reset,
    async select(scene: AmbienceScene, signal: AbortSignal) {
      reset()
      let clip = cache.get(scene)
      if (!clip) {
        const response = await fetch('/ambience/' + scene + '.mp3', { signal })
        if (!response.ok) throw Error()
        clip = await context.decodeAudioData(await response.arrayBuffer())
        signal.throwIfAborted()
      }
      cache.delete(scene)
      if (cache.size >= 2) cache.delete(cache.keys().next().value!)
      cache.set(scene, clip)
      // Attach only after decoding succeeds. Failed downloads must leave the
      // native player usable, and a given element can only be attached once.
      if (!voice) {
        voice = context.createMediaElementSource(audio)
        voice.connect(dry)
      }
      buffer = clip
      level()
      play()
    },
    adjust(value: number) {
      gainDb = value
      level()
    },
    close() {
      listeners.abort()
      stop()
      voice?.disconnect()
      dry.disconnect()
      cache.clear()
      void context.close()
    },
  }
}

export function TtsPlayer(props: Props) {
  // A new file must never reuse the preceding file's audio graph or playhead.
  return props.src || props.mix ? <Player key={props.src} {...props} /> : null
}

function Player({ src, mix, onChange }: Props) {
  const tr = useT()
  const audio = useRef<HTMLAudioElement>(null)
  const mixer = useRef<ReturnType<typeof createMixer>>(undefined)
  const selected = mix?.scene
  const extra = selected && moreScenes.includes(selected) ? selected : ''
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('ready')
  const [retry, refresh] = useState(0)
  const lastGain = useRef(mix?.gainDb ?? -12)
  useLayoutEffect(() => {
    const element = audio.current
    return () => {
      element?.pause()
      mixer.current?.close()
      mixer.current = undefined
    }
  }, [])
  useEffect(() => {
    if (!src) return
    if (!selected) {
      mixer.current?.reset()
      setStatus('ready')
      return
    }
    const request = new AbortController()
    async function load(scene: AmbienceScene) {
      setStatus('loading')
      try {
        const player = (mixer.current ??= createMixer(audio.current!))
        await player.select(scene, request.signal)
        if (!request.signal.aborted) setStatus('ready')
      } catch {
        if (request.signal.aborted) return
        mixer.current?.reset()
        setStatus('error')
      }
    }
    void load(selected)
    return () => request.abort()
  }, [src, selected, retry])
  useEffect(() => {
    if (mix) {
      lastGain.current = mix.gainDb
      mixer.current?.adjust(mix.gainDb)
    }
  }, [mix?.gainDb, selected, retry])
  return (
    <div className="tts-player" data-status={status} data-scene={selected || 'dry'}>
      {src ? (
        <audio
          className="tts-source"
          aria-label={tr('样本试听')}
          controls
          preload="metadata"
          src={src}
          ref={audio}
        />
      ) : (
        <small>{tr('选择匹配的录音即可试听已保存的混音。')}</small>
      )}
      <ButtonGroup className="tts-controls" aria-label={tr('试听环境')}>
        {shortcuts.map(({ id, title, Icon }) => (
          <button
            type="button"
            key={title}
            aria-pressed={selected === id}
            onClick={() => {
              if (id !== selected) onChange(id ? { scene: id, gainDb: lastGain.current } : undefined)
            }}
          >
            {id && selected === id && status === 'loading' ? (
              <LoaderCircle className="spin" size={15} />
            ) : (
              <Icon aria-hidden size={15} />
            )}
            {tr(title)}
          </button>
        ))}
        <div className="tts-more" data-active={!!extra}>
          <select
            aria-label={tr('更多环境')}
            value={extra}
            onChange={(event) => {
              const scene = moreScenes.find((key) => key === event.currentTarget.value)
              if (scene) onChange({ scene, gainDb: lastGain.current })
            }}
          >
            <option disabled value="">
              {tr('更多环境')}
            </option>
            {moreScenes.map((id) => (
              <option key={id} value={id}>
                {tr(ambienceScenes[id])}
              </option>
            ))}
          </select>
          {extra && status === 'loading' ? (
            <LoaderCircle className="spin" size={14} aria-hidden />
          ) : (
            <ChevronDown size={14} aria-hidden />
          )}
        </div>
      </ButtonGroup>
      {mix && (
        <div className="tts-level">
          <label>
            {tr('背景增益')}
            <RangeInput
              aria-label={tr('背景增益')}
              aria-valuetext={mix.gainDb + ' dB'}
              min={-36}
              max={0}
              step={1}
              value={mix.gainDb}
              onChange={(event) => onChange({ scene: mix.scene, gainDb: event.currentTarget.valueAsNumber })}
            />
          </label>
          <span>{mix.gainDb} dB</span>
          <button
            type="button"
            className="icon-btn"
            title={tr('重置为 −12 dB')}
            aria-label={tr('重置为 −12 dB')}
            disabled={mix.gainDb === -12}
            onClick={() => onChange({ ...mix, gainDb: -12 })}
          >
            <RotateCcw size={14} />
          </button>
          <small>{tr('增益相对原声设置，不代表实测信噪比。')}</small>
        </div>
      )}
      {mix && status === 'error' && (
        <div role="alert" className="tts-problem">
          {tr('环境声不可用，当前仅播放原声。')}
          <button type="button" className="btn sm" onClick={() => refresh((n) => n + 1)}>
            {tr('重试')}
          </button>
        </div>
      )}
    </div>
  )
}
