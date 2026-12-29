import { useLayoutEffect } from 'react'
import { quietMotion } from './motion'

// One delegated listener also covers controls rendered in native dialogs.
// Only the glyph and a non-interactive pseudo-element move. The button keeps
// its coordinates, outline, text selection and native submission behavior.
export function useActionFeedback(enabled: boolean) {
  useLayoutEffect(() => {
    if (!enabled) return
    if (typeof KeyframeEffect === 'undefined' || typeof Animation === 'undefined') return
    const quiet = matchMedia(quietMotion)
    const running = new Map<Element, Animation>()
    function reset() {
      for (const animation of running.values()) animation.cancel()
      running.clear()
    }
    function play(element: Element, id: string, effect: KeyframeEffect) {
      running.get(element)?.cancel()
      const animation = new Animation(effect, document.timeline)
      animation.id = id
      animation.oncancel = animation.onfinish = () => {
        if (running.get(element) === animation) running.delete(element)
      }
      running.set(element, animation)
      animation.play()
    }
    function press(event: MouseEvent) {
      if (quiet.matches || document.hidden) return reset()
      if (!event.isTrusted || !(event.target instanceof Element)) return
      const button = event.target.closest('button:enabled')
      if (!button || button.matches('[aria-disabled="true"], [aria-busy="true"]')) return
      if (
        !button.matches('.btn, .icon-btn, .cmd, .workflow-jumps button, .portal-tools button, [aria-pressed]')
      )
        return
      const glyph = button.querySelector(
        ':scope > svg:not(.spin, .mg-spin, .lucide-chevron-down, .lucide-chevron-right)',
      )
      if (glyph) {
        play(
          glyph,
          'action-tap',
          new KeyframeEffect(
            glyph,
            [
              { rotate: '0deg' },
              { rotate: '-8deg' },
              { rotate: '5deg' },
              { rotate: '-2deg' },
              { rotate: '0deg' },
            ],
            { duration: 260, easing: 'ease-out' },
          ),
        )
      }
      // Older engines ignore pseudoElement. Never fall back to fading the
      // button itself, especially while a destructive action is pending.
      if (button.matches('.btn.primary:not(.danger)') && 'pseudoElement' in KeyframeEffect.prototype) {
        const effect = new KeyframeEffect(
          button,
          [
            { opacity: 0, scale: '0.32' },
            { opacity: 0.92, scale: '0.65', offset: 0.32 },
            { opacity: 0, scale: '1' },
          ],
          { pseudoElement: '::before', duration: 460, easing: 'cubic-bezier(.2,.75,.24,1)' },
        )
        if (effect.pseudoElement === '::before') play(button, 'action-sparks', effect)
      }
    }
    document.addEventListener('click', press, true)
    document.addEventListener('visibilitychange', reset)
    quiet.addEventListener('change', reset)
    return () => {
      document.removeEventListener('click', press, true)
      document.removeEventListener('visibilitychange', reset)
      quiet.removeEventListener('change', reset)
      reset()
    }
  }, [enabled])
}
