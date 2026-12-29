// Width folding and ASCII case changes preserve the original UTF-16 offsets.
// A visitor can see identifiers already in their own message, never a staff vocabulary.
export const fold = (text: string) => text.replace(/[！-～A-Z]/g, (c) => c.normalize('NFKC').toLowerCase())
export const tokens = (source: string) =>
  source.matchAll(/(?<![a-z0-9_-])[a-z][a-z0-9_-]{0,31}(?![a-z0-9_-])/g)
export const publicCode = (value: string) => /^(?:sc|sf)\d{6,24}$/.test(value)
