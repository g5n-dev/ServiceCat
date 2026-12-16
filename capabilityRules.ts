const writeNames =
  /(?:cancel|refund|delete|address|create|payment|update|write|pay|transfer_money|modify|return|remove|send|dispatch)/i
export function isWrite(id: string) {
  return writeNames.test(id)
}

export const overridesMethod = (key: string) =>
  /^_*(?:x[-_])?(?:http[-_])?method(?:[-_]override)?$/i.test(key)
