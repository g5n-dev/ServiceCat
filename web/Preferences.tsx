import { Language, Translation, useLocale } from './i18n'
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { Check, Monitor, Moon, Palette, Sun } from 'lucide-react'
import { CatColorContext, CatMotionContext, CatMark, catUrl, type CatColor } from './CatMark'
import { Modal } from './ui'
import { useActionFeedback } from './useActionFeedback'
import './preferences.css'

export const skins = [
  ['emerald', '翡翠', 'Emerald'],
  ['blue', '海蓝', 'Ocean'],
  ['violet', '紫罗兰', 'Violet'],
  ['amber', '琥珀', 'Amber'],
] as const
const modes = [
  ['light', Sun, '浅色', 'Light'],
  ['dark', Moon, '深色', 'Dark'],
  ['system', Monitor, '跟随系统', 'System'],
] as const
type Preferences = {
  skin: (typeof skins)[number][0]
  catColor: CatColor | 'theme'
  mode: (typeof modes)[number][0]
  language: 'zh-CN' | 'en'
  soundStyle: 'lines' | 'particles'
  signalMotion: boolean
  entityMarks: boolean
}
type PreferencesValue = Preferences & {
  dark: boolean
  saved: boolean
  requested: Preferences['language']
  unavailable: boolean
  update: (change: Partial<Preferences>) => void
  toggleDark: () => void
}
const PreferencesContext = createContext<PreferencesValue | null>(null)

function storageKey(account: string) {
  return 'servicecat.preferences.v1:' + account
}
function readPreferences(account: string): Preferences {
  function read(key: string) {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  }
  const guest = account.slice(0, account.lastIndexOf('/') + 1) + 'guest'
  for (const name of new Set([account, guest])) {
    try {
      const value = JSON.parse(read(storageKey(name)) || 'null') as Preferences | null
      if (
        value &&
        skins.some(([id]) => id === value.skin) &&
        modes.some(([id]) => id === value.mode) &&
        (value.language === 'zh-CN' || value.language === 'en')
      )
        return {
          skin: value.skin,
          catColor: skins.some(([id]) => id === value.catColor) ? value.catColor : 'theme',
          mode: value.mode,
          language: value.language,
          soundStyle: value.soundStyle === 'particles' ? 'particles' : 'lines',
          signalMotion: value.signalMotion !== false,
          entityMarks: value.entityMarks !== false,
        }
    } catch {
      /* Ignore obsolete or malformed settings. */
    }
  }
  const old = read('theme')
  return {
    skin: 'emerald',
    catColor: 'theme',
    mode: old === 'dark' || old === 'light' ? old : 'system',
    language: 'zh-CN',
    soundStyle: 'lines',
    signalMotion: true,
    entityMarks: true,
  } satisfies Preferences
}

const system = window.matchMedia('(prefers-color-scheme: dark)')
function subscribe(listener: () => void) {
  system.addEventListener('change', listener)
  return () => system.removeEventListener('change', listener)
}
export function PreferencesProvider({ account, children }: { account: string; children: ReactNode }) {
  return (
    <AccountPreferences key={account} account={account}>
      {children}
    </AccountPreferences>
  )
}
function AccountPreferences({ account, children }: { account: string; children: ReactNode }) {
  const [settings, set] = useState<Preferences>(() => readPreferences(account))
  useActionFeedback(settings.signalMotion)
  const [saved, markSaved] = useState(true)
  const systemDark = useSyncExternalStore(subscribe, () => system.matches)
  const dark = settings.mode === 'system' ? systemDark : settings.mode === 'dark'
  const color = settings.catColor === 'theme' ? settings.skin : settings.catColor
  const key = storageKey(account)
  const { language, dictionary, unavailable } = useLocale(settings.language)
  const [started, markStarted] = useState(settings.language !== 'en')
  useLayoutEffect(() => {
    if (settings.language === language) markStarted(true)
  }, [settings.language, language])

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = dark ? 'dark' : 'light'
    root.dataset.skin = settings.skin
    root.dataset.soundStyle = settings.soundStyle
    root.dataset.signalMotion = settings.signalMotion ? 'on' : 'off'
    root.lang = language
  }, [dark, settings.skin, settings.soundStyle, settings.signalMotion, language])

  useLayoutEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (icon) icon.href = catUrl(color)
  }, [color])

  useLayoutEffect(() => {
    try {
      const value = JSON.stringify(settings)
      if (localStorage.getItem(key) !== value) localStorage.setItem(key, value)
      markSaved(true)
    } catch {
      markSaved(false)
    }
  }, [key, settings])
  useLayoutEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) set(readPreferences(account))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [account, key])

  const value = useMemo<PreferencesValue>(() => {
    function update(change: Partial<Preferences>) {
      set((current) => ({ ...current, ...change }))
    }
    return {
      ...settings,
      requested: settings.language,
      language,
      unavailable,
      dark,
      saved,
      update,
      toggleDark: () => update({ mode: dark ? 'light' : 'dark' }),
    }
  }, [dark, saved, settings, language, unavailable])
  // A cold English start must not flash a different language. Keep a live
  // workspace mounted if a later switch is slow, cancelled or unavailable.
  if (!started && settings.language !== language) {
    return unavailable ? (
      <div className="splash connection-retry" role="alert">
        English could not load.
        <button className="btn" onClick={() => window.location.reload()}>
          Reload
        </button>
        <button className="btn" lang="zh-CN" onClick={() => value.update({ language: 'zh-CN' })}>
          简体中文
        </button>
      </div>
    ) : (
      <div className="splash" role="status">
        ServiceCat
      </div>
    )
  }
  return (
    <PreferencesContext.Provider value={value}>
      <CatColorContext.Provider value={color}>
        <CatMotionContext.Provider value={settings.signalMotion}>
          <Language.Provider value={language}>
            <Translation.Provider value={dictionary}>{children}</Translation.Provider>
          </Language.Provider>
        </CatMotionContext.Provider>
      </CatColorContext.Provider>
    </PreferencesContext.Provider>
  )
}

export function usePreferences() {
  const value = useContext(PreferencesContext)
  if (!value) throw new Error('PreferencesProvider is required')
  return value
}

const motion = window.matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)')
function subscribeMotion(fn: () => void) {
  motion.addEventListener('change', fn)
  return () => motion.removeEventListener('change', fn)
}
export function useSignalMotion() {
  const { signalMotion } = usePreferences()
  const allowed = useSyncExternalStore(subscribeMotion, () => motion.matches)
  return signalMotion && allowed
}

// Shared across the live inspector, transcript, recorded steps and knowledge map.
// Reduced motion always wins. The saved preference survives a change of OS settings.
export function SignalSwitch({ compact = false }: { compact?: boolean }) {
  const { signalMotion: enabled, update, language } = usePreferences()
  const en = language === 'en'
  const name = en ? 'Conversation & map effects' : '对话与图谱动效'
  return (
    <button
      type="button"
      className="signal-switch"
      aria-label={name}
      title={name}
      role="switch"
      aria-checked={enabled}
      onClick={() => update({ signalMotion: !enabled })}
    >
      {compact ? (en ? 'Effects' : '动效') : name}
      <i aria-hidden />
    </button>
  )
}

export function PreferenceButton() {
  const [open, show] = useState(false)
  function close() {
    show(false)
  }
  const { language, requested, unavailable, skin, catColor, mode, soundStyle, saved, entityMarks, update } =
    usePreferences()
  const en = language === 'en'
  const title = en ? 'Appearance & language' : '外观与语言'
  const follow = en ? 'Follow theme' : '跟随主题'
  return (
    <>
      <button
        type="button"
        aria-label={title}
        title={title}
        className="icon-btn pref-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => show(true)}
      >
        <Palette size={18} />
      </button>
      {open && (
        <Modal title={title} width={468} onClose={close}>
          <div className="pref-panel" translate="no">
            <div aria-hidden="true" className="pref-preview">
              <span>
                <CatMark size={28} />
              </span>
              <div>
                <strong>ServiceCat</strong>
                <p>{en ? 'How can I help today?' : '您好，今天有什么可以帮您？'}</p>
              </div>
              <div>{en ? 'Track my order' : '查一下订单进度'}</div>
            </div>
            <fieldset>
              <legend>{en ? 'Theme color' : '主题色'}</legend>
              <div className="pref-skins">
                {skins.map(([id, cn, english]) => (
                  <label key={id} className="pref-choice" data-skin={id}>
                    <input
                      type="radio"
                      name="skin"
                      checked={skin === id}
                      onChange={() => update({ skin: id })}
                    />
                    <span className="pref-swatch">{skin === id && <Check size={15} aria-hidden />}</span>
                    {en ? english : cn}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>{en ? 'ServiceCat icon' : '客服喵图标'}</legend>
              <div className="pref-icons">
                <button
                  type="button"
                  className="pref-choice"
                  aria-pressed={catColor === 'theme'}
                  title={follow}
                  aria-label={follow}
                  onClick={() => update({ catColor: 'theme' })}
                >
                  {follow}
                </button>
                {skins.map(([id, cn, english]) => {
                  const label = en ? 'ServiceCat · ' + english : '客服喵 · ' + cn
                  return (
                    <button
                      key={id}
                      type="button"
                      className="pref-choice"
                      aria-pressed={catColor === id}
                      title={label}
                      aria-label={label}
                      onClick={() => update({ catColor: id })}
                    >
                      <CatMark size={26} color={id} />
                      {catColor === id && <Check size={13} className="pref-icon-check" aria-hidden />}
                    </button>
                  )
                })}
              </div>
            </fieldset>
            <fieldset>
              <legend>{en ? 'Appearance' : '显示模式'}</legend>
              <div className="pref-modes">
                {modes.map(([id, Icon, cn, english]) => (
                  <label key={id} className="pref-choice">
                    <input
                      type="radio"
                      name="mode"
                      checked={mode === id}
                      onChange={() => update({ mode: id })}
                    />
                    <Icon size={15} aria-hidden />
                    {en ? english : cn}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>{en ? 'Sound field' : '声场'}</legend>
              <div className="pref-modes">
                {(
                  [
                    ['lines', en ? 'Lines' : '线条'],
                    ['particles', en ? 'Particles' : '粒子'],
                  ] as const
                ).map(([id, label]) => (
                  <label key={id} className="pref-choice">
                    <input
                      type="radio"
                      name="soundStyle"
                      checked={soundStyle === id}
                      onChange={() => update({ soundStyle: id })}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="pref-effects">
              <SignalSwitch />
              <button
                className="signal-switch"
                role="switch"
                type="button"
                aria-checked={entityMarks}
                onClick={() => update({ entityMarks: !entityMarks })}
              >
                {en ? 'Highlight entities in messages' : '对话原文标记实体'}
                <i aria-hidden />
              </button>
              <small>
                {en
                  ? 'Controls intent, text, voice, map and button effects. Respects reduced motion.'
                  : '控制意图、文字、声场、星图和按钮特效，遵循系统的减少动态效果设置。'}
              </small>
            </div>
            <fieldset>
              <legend>{en ? 'Language' : '界面语言'}</legend>
              <div className="pref-languages">
                {(['zh-CN', 'en'] as const).map((id) => (
                  <label key={id} className="pref-choice" lang={id}>
                    <input
                      type="radio"
                      name="language"
                      checked={requested === id}
                      onChange={() => update({ language: id })}
                    />
                    {id === 'en' ? 'English' : '简体中文'}
                    {requested === id && <Check size={15} aria-hidden />}
                  </label>
                ))}
              </div>
              {unavailable ? (
                <small role="alert">English could not load. Reload the page to retry.</small>
              ) : (
                requested !== language && <small lang="en">Loading English…</small>
              )}
            </fieldset>
            <footer>
              <small role="status">
                {unavailable
                  ? '英语加载失败，可继续使用中文或刷新页面重试。'
                  : requested !== language
                    ? '正在加载英语…'
                    : saved
                      ? en
                        ? 'Saved in this browser'
                        : '已保存在此浏览器中'
                      : en
                        ? 'Storage unavailable. Changes are temporary.'
                        : '浏览器存储不可用，本次更改仅临时生效。'}
              </small>
              <button type="button" className="btn primary" onClick={close}>
                {en ? 'Done' : '完成'}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </>
  )
}
