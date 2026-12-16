import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { useT } from './i18n'
import { Modal, toast } from './ui'

type Props = Omit<ComponentPropsWithoutRef<'button'>, 'type' | 'onClick'> & {
  text: string
  success?: string
  onCopied?: () => void
}

// A permission prompt can outlive this detail, or even the current tenant.
// Keep the fallback local and only display the value the user asked to copy.
export function CopyButton({ text, success, onCopied, ...button }: Props) {
  const tr = useT()
  const attempt = useRef(0)
  const [manual, show] = useState(false)
  useLayoutEffect(() => {
    show(false)
    return () => {
      attempt.current++
    }
  }, [text])
  async function copy() {
    const id = ++attempt.current
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      if (id === attempt.current) show(true)
      return
    }
    if (id !== attempt.current) return
    onCopied?.()
    toast(success ?? tr('已复制'))
  }
  return (
    <>
      <button {...button} type="button" onClick={copy} />
      {manual && (
        <Modal title={tr('手动复制')} onClose={() => show(false)}>
          <label className="field">
            {tr('请手动复制所选内容')}
            <textarea
              data-initial-focus
              readOnly
              spellCheck={false}
              rows={text.includes('\n') ? 6 : 3}
              value={text}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </Modal>
      )}
    </>
  )
}
