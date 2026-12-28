import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, ArrowUpRight, ChevronsUpDown, Layers3, X } from 'lucide-react'
import { useT } from './i18n'
import { CatMark } from './CatMark'
import { type MenuPage, type MenuGroup, type MenuLink, type Section, type locateMenu } from './workspaceMenu'

type Location = ReturnType<typeof locateMenu>
type Props = {
  groups: MenuGroup[]
  current: Location
  visitKey: string
  folded: boolean
  mobile: boolean
  compact: boolean
  workspace: string
  home: () => void
  manage: () => void
  close: () => void
  open: (link: MenuLink) => void
  label: (page: MenuPage) => string
  renderPage: (
    page: MenuPage,
    selected: boolean,
    current: boolean,
    trigger?: (button: HTMLButtonElement) => void,
    popupOpen?: boolean,
  ) => ReactNode
}
export function WorkspaceSidebar({
  groups,
  current,
  visitKey,
  folded,
  mobile,
  compact,
  workspace,
  home,
  manage,
  close,
  open,
  label,
  renderPage,
}: Props) {
  const tr = useT()
  const rail = useRef<HTMLElement>(null)
  const mini = folded && !compact
  // Browsing another branch must not navigate away from the editor.
  const [manual, choose] = useState<MenuPage | null>()
  const [closed, collapse] = useState<string[]>([])
  const [all, showAll] = useState(false)
  const [popup, setPopup] = useState<{ page: MenuPage; anchor: HTMLButtonElement }>()
  const popupRef = useRef<HTMLDivElement>(null)
  const flyout =
    mini && popup
      ? groups
          .flatMap((group) => group.items)
          .find((section) => section.page === popup.page && section.links.length)
      : undefined
  const selected = current?.section.page
  const expanded = manual === undefined ? selected : manual
  const groupName = current?.group.label
  useLayoutEffect(() => {
    setPopup(undefined)
    choose(undefined)
    showAll(false)
    if (groupName) collapse((old) => (old.includes(groupName) ? old.filter((k) => k !== groupName) : old))
  }, [visitKey, groupName, mobile, mini])
  useLayoutEffect(() => {
    if (!mobile) return
    const target =
      rail.current?.querySelector<HTMLElement>('.navlink.selected') ?? rail.current?.querySelector('button')
    target?.focus({ preventScroll: true })
  }, [mobile])
  const currentKey = current?.link?.id ?? current?.link?.sub ?? current?.link?.view
  useLayoutEffect(() => {
    const target =
      rail.current?.querySelector<HTMLElement>('.branch.expanded .navlink') ??
      rail.current?.querySelector<HTMLElement>('.navlink.selected')
    const container = target?.closest<HTMLElement>('nav,footer')
    if (!target || !container) return
    const reveal = () => {
      const branch = target.closest('.branch.expanded')
      const item = branch?.querySelector<HTMLElement>('.subnav [aria-current="page"]')
      const row = item?.offsetHeight ? item : target
      const area = container.getBoundingClientRect()
      const gap = container.tagName === 'NAV' ? 16 : 6
      const box =
        branch && branch.clientHeight <= area.height - 2 * gap
          ? branch.getBoundingClientRect()
          : row.getBoundingClientRect()
      if (box.bottom > area.bottom - gap) container.scrollTop += box.bottom - area.bottom + gap
      else if (box.top < area.top + gap) container.scrollTop -= area.top - box.top + gap
    }
    const observer = new ResizeObserver(reveal)
    observer.observe(container)
    reveal()
    return () => observer.disconnect()
  }, [selected, currentKey, expanded, mini, mobile, all, visitKey])
  useLayoutEffect(() => {
    const panel = popupRef.current
    if (!panel || !popup) return
    const { anchor } = popup
    function position() {
      if (!panel) return
      const top = anchor.getBoundingClientRect().top
      panel.style.top = Math.max(8, Math.min(top, innerHeight - panel.offsetHeight - 8)) + 'px'
    }
    function dismiss(event: Event) {
      if (event.target instanceof Node && !anchor.contains(event.target) && !panel?.contains(event.target))
        setPopup(undefined)
    }
    const observer = new ResizeObserver(position)
    observer.observe(panel)
    position()
    const first = panel.querySelector<HTMLElement>('[aria-current]') ?? panel.querySelector('button')
    first?.focus({ preventScroll: true })
    first?.scrollIntoView({ block: 'nearest' })
    window.addEventListener('resize', position)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('scroll', dismiss, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('scroll', dismiss, true)
    }
  }, [popup])
  function showPopup(page: MenuPage, anchor: HTMLButtonElement) {
    showAll(false)
    setPopup(popup?.page === page ? undefined : { page, anchor })
  }
  function closePopup() {
    popup?.anchor.focus({ preventScroll: true })
    setPopup(undefined)
  }
  function toggle(page: MenuPage) {
    choose(expanded === page ? null : page)
    showAll(false)
  }
  function submenu({ page, links }: Section) {
    const active = selected === page
    const limit = 8
    const long = links.length > limit
    const pin = active && current?.link && links.indexOf(current.link) >= limit ? current.link : undefined
    const visible = !all && long ? [...links.slice(0, limit - (pin ? 1 : 0)), ...(pin ? [pin] : [])] : links
    return (
      <div className="subnav" id={'menu-' + page}>
        {visible.map((link) => {
          const name = link.literal ? link.label : tr(link.label)
          return (
            <button
              key={link.page + '/' + (link.sub ?? link.id ?? link.view ?? '')}
              className="ellipsis"
              title={name}
              aria-current={active && link === current?.link ? 'page' : undefined}
              aria-label={link.dialog ? name + tr('，打开对话框') : undefined}
              aria-haspopup={link.dialog ? 'dialog' : undefined}
              onClick={() => {
                if (mini) closePopup()
                open(link)
              }}
            >
              {name}
              {link.dialog && <ArrowUpRight size={13} aria-hidden="true" />}
            </button>
          )
        })}
        {long && (
          <button className="menu-more" aria-expanded={all} onClick={() => showAll(!all)}>
            {all ? tr('收起列表') : tr('显示全部')} · {links.length}
          </button>
        )}
      </div>
    )
  }
  function branch(section: Section) {
    const { page, links } = section
    const active = selected === page
    const shown = !mini && expanded === page
    const floating = flyout?.page === page
    const row = renderPage(
      page,
      active,
      active && (!(shown || floating) || !current?.link),
      links.length
        ? (anchor) => {
            if (mini) showPopup(page, anchor)
            else {
              choose(page)
              showAll(false)
              open({ page, label: label(page) })
            }
          }
        : undefined,
      mini && links.length ? floating : undefined,
    )
    if (!links.length) return row
    return (
      <div
        className={'branch' + (shown ? ' expanded' : '')}
        key={page}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') {
            e.preventDefault()
            if (mini) showPopup(page, e.currentTarget.querySelector<HTMLButtonElement>('.navlink')!)
            else choose(page)
          } else if (e.key === 'ArrowLeft' && shown) {
            e.preventDefault()
            choose(null)
            e.currentTarget.querySelector<HTMLElement>('.navlink')?.focus()
          }
        }}
      >
        <div>
          {row}
          <button
            className="nav-arrow"
            aria-expanded={shown}
            aria-controls={shown ? 'menu-' + page : undefined}
            aria-label={label(page) + tr('子菜单')}
            onClick={() => toggle(page)}
          >
            <ChevronRight size={14} />
          </button>
        </div>
        {shown && submenu(section)}
      </div>
    )
  }
  const footer = groups.at(-1)!
  return (
    <aside
      ref={rail}
      id="workspace-menu"
      className="sidebar"
      inert={compact && !mobile}
      role={mobile ? 'dialog' : undefined}
      aria-label={tr('工作空间导航')}
      aria-modal={mobile || undefined}
      onKeyDown={(event) => {
        if (!mobile || event.key !== 'Tab' || !event.currentTarget.contains(event.target as Node)) return
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')
        const first = buttons[0],
          last = buttons[buttons.length - 1]
        if (event.target !== (event.shiftKey ? first : last)) return
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }}
    >
      {mobile && (
        <button className="icon-btn sidebar-close" aria-label={tr('收起菜单')} onClick={close}>
          <X size={18} />
        </button>
      )}
      <button className="brand" onClick={home} aria-label="ServiceCat">
        <CatMark motion="greet" size={34} />
        <span>ServiceCat</span>
      </button>
      <button className="workspace" title={tr('工作空间')} onClick={manage}>
        <span className="ws-icon">
          <Layers3 size={16} />
        </span>
        <span className="ellipsis">{workspace}</span>
        <ChevronsUpDown size={14} />
      </button>
      <nav aria-label={tr('工作空间导航')}>
        {groups.slice(0, -1).map(({ label: heading, items }) => {
          const hidden = !mini && closed.includes(heading)
          const name = tr(heading)
          return (
            <div key={heading} role="group" aria-label={name}>
              {!mini && (
                <p>
                  <button
                    className="menu-heading"
                    aria-expanded={!hidden}
                    aria-current={hidden && groupName === heading ? 'location' : undefined}
                    onClick={() =>
                      collapse((old) => (hidden ? old.filter((k) => k !== heading) : [...old, heading]))
                    }
                  >
                    {name}
                    <ChevronRight aria-hidden="true" size={13} />
                  </button>
                </p>
              )}
              {!hidden && items.map(branch)}
            </div>
          )
        })}
      </nav>
      {!!footer.items.length && <footer aria-label={tr(footer.label)}>{footer.items.map(branch)}</footer>}
      {flyout && (
        <div
          ref={popupRef}
          className="menu-flyout"
          role="group"
          aria-label={label(flyout.page)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' || event.key === 'ArrowLeft') {
              event.preventDefault()
              closePopup()
              return
            }
            if (
              event.key !== 'ArrowDown' &&
              event.key !== 'ArrowUp' &&
              event.key !== 'Home' &&
              event.key !== 'End'
            )
              return
            event.preventDefault()
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
            const index = buttons.indexOf(event.target as HTMLButtonElement)
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
            buttons[next]?.focus()
          }}
        >
          <strong>{label(flyout.page)}</strong>
          {submenu(flyout)}
        </div>
      )}
    </aside>
  )
}
