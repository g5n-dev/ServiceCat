// These spans are also used by the approval UI and receipt journal. They
// identify the original words only. Permission is decided by the planner.
export function feeDecisionParts(text: string) {
  if (
    !/费|报价|代扣|扣款|支付|付款|fee/i.test(text) ||
    !/[；;。，,]/.test(text) ||
    !/SC\d{8}[\s\S]*SC\d{8}/i.test(text)
  )
    return
  const ids = [...text.matchAll(/\bSC\d{8}(?![a-z0-9_-])/gi)]
  if (ids.length !== 2 || ids[0][0].toUpperCase() === ids[1][0].toUpperCase()) return
  const boundary = /^(?:\s*[;；。]\s*|\s*[,，]\s*(?=(?:请)?(?:不要|先别|撤回|暂停)))/.exec(
    text.slice(ids[0].index + ids[0][0].length),
  )
  let cut = ids[0].index + ids[0][0].length
  let separator = boundary?.[0]
  // A pause after the order number can still belong to the object.
  // Take an explicit boundary before a separate read in preference to
  // speech punctuation within the payment instruction.
  const remainder = text.slice(cut, ids[1].index)
  const query = /[；;。，,]\s*(?=(?:请)?查(?:一下|询)?(?:物流|订单)?\s*$)/.exec(remainder)
  if (query && /费|授权|扣款|报价|支付|付款/.test(remainder.slice(0, query.index))) {
    cut += query.index
    separator = query[0]
  }
  // A named withdrawal may include its object after the number.
  // Never extend the first span past the next identifier.
  if (!separator) {
    const tail = text.slice(cut, ids[1].index)
    const join = /[；;。]|[，,](?=(?:\s*请)?\s*查)/.exec(tail)
    if (!join || !/(?:授权|同意|确认)/.test(tail.slice(0, join.index))) return
    cut += join.index
    separator = join[0]
  }
  const words = [text.slice(0, cut).trim(), text.slice(cut + separator.length).trim()]
  return words.map((input, n) => ({ input, orderId: ids[n][0].toUpperCase() }))
}

export function feeDecisionText(text: string, orderId?: string) {
  const parts = feeDecisionParts(text)
  return parts ? parts.find((p) => p.orderId === orderId)?.input : text
}
