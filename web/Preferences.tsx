import { identity, Language, Translation } from './i18n'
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
import { CatColorContext, CatMark, catUrl, type CatColor } from './CatMark'
import { Modal } from './ui'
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
}
type PreferencesValue = Preferences & {
  dark: boolean
  saved: boolean
  requestedLanguage: Preferences['language']
  languageError: boolean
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
  const [saved, markSaved] = useState(true)
  // Keep the previous UI mounted while switching languages. A cold English
  // start waits for its dictionary before mounting any text or form controls.
  const [translate, setTranslation] = useState<typeof identity | undefined>(() =>
    settings.language === 'en' ? undefined : identity,
  )
  const [languageError, setLanguageError] = useState(false)
  const language = translate === identity ? 'zh-CN' : 'en'
  useLayoutEffect(() => {
    setLanguageError(false)
    if (settings.language === 'zh-CN') {
      setTranslation(() => identity)
      return
    }
    let current = true
    import('./english').then(
      (module) => {
        if (current) setTranslation(() => module.translate)
      },
      () => {
        if (current) setLanguageError(true)
      },
    )
    return () => {
      current = false
    }
  }, [settings.language])
  const systemDark = useSyncExternalStore(subscribe, () => system.matches)
  const dark = settings.mode === 'system' ? systemDark : settings.mode === 'dark'
  const color = settings.catColor === 'theme' ? settings.skin : settings.catColor
  const key = storageKey(account)

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = dark ? 'dark' : 'light'
    root.dataset.skin = settings.skin
    root.dataset.soundStyle = settings.soundStyle
    root.lang = language
  }, [dark, settings.skin, settings.soundStyle, language])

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
      language,
      requestedLanguage: settings.language,
      languageError,
      dark,
      saved,
      update,
      toggleDark: () => update({ mode: dark ? 'light' : 'dark' }),
    }
  }, [dark, saved, settings, language, languageError])
  if (!translate)
    return languageError ? (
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
  return (
    <PreferencesContext.Provider value={value}>
      <CatColorContext.Provider value={color}>
        <Language.Provider value={language}>
          <Translation.Provider value={translate}>{children}</Translation.Provider>
        </Language.Provider>
      </CatColorContext.Provider>
    </PreferencesContext.Provider>
  )
}

export function usePreferences() {
  const value = useContext(PreferencesContext)
  if (!value) throw new Error('PreferencesProvider is required')
  return value
}

export function PreferenceButton() {
  const [open, show] = useState(false)
  function close() {
    show(false)
  }
  const { language, requestedLanguage, languageError, skin, catColor, mode, soundStyle, saved, update } =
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
            <fieldset>
              <legend>{en ? 'Language' : '界面语言'}</legend>
              <div className="pref-languages">
                {(['zh-CN', 'en'] as const).map((id) => (
                  <label key={id} className="pref-choice" lang={id}>
                    <input
                      type="radio"
                      name="language"
                      checked={requestedLanguage === id}
                      onChange={() => update({ language: id })}
                    />
                    {id === 'en' ? 'English' : '简体中文'}
                    {requestedLanguage === id && <Check size={15} aria-hidden />}
                  </label>
                ))}
              </div>
            </fieldset>
            <footer>
              <small role="status">
                {languageError
                  ? '英语加载失败，可继续使用中文或刷新页面重试。'
                  : language !== requestedLanguage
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
