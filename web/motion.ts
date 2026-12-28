export const quietMotion = '(prefers-reduced-motion: reduce), (forced-colors: active)'

export const motionAllowed = () => !document.hidden && !matchMedia(quietMotion).matches
