// Shared by operator comparisons and the runtime warranty copy check.
const cn: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}
export function parseNumber(raw: string) {
  if (/^\d/.test(raw)) return Number(raw)
  if (raw.length === 1 && Object.hasOwn(cn, raw)) return cn[raw]
  const m =
    /^(?:([一二两三四五六七八九])百)?(?:([一二三四五六七八九]?)十|([零〇]))?([一二三四五六七八九])?$/.exec(
      raw,
    )
  // Do not guess the meaning of e.g. 一百二 or 二〇二五.
  if (!m || (m[3] && (!m[1] || !m[4])) || (m[1] && m[4] && m[2] === undefined && !m[3])) return
  return (
    (m[1] ? cn[m[1]] * 100 : 0) + (m[2] === undefined ? 0 : m[2] ? cn[m[2]] * 10 : 10) + (m[4] ? cn[m[4]] : 0)
  )
}
