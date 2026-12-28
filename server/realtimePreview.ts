// Adapted from HubDesk 39236e9. Qwen replaces drafts while OpenAI appends deltas.
// This observer has no authority to bind the final input, request a response
// or supply guidance. A malformed preview must not lose a valid final.
export function interimTranscript(notify: (partial: string) => unknown, earlyAudio: boolean) {
  let item: string | undefined
  let draft = ''
  let draftKey: string | undefined
  let current: string | undefined = ''
  let disabled = false
  const seen = new Set<string>()
  function publish(next: string) {
    if (current === next) return
    try {
      // A busy client may also have cleared the previous revision. Do not
      // suppress a return to that text, or retry on a timer ahead of a final.
      current = notify(next) === false ? undefined : next
    } catch {
      // An optional observer cannot change the outcome of the exchange.
      disabled = true
    }
  }
  function clear() {
    disabled = true
    publish('')
  }
  function committed(id?: string) {
    if (item && item !== id) return clear()
    if (!disabled) publish(draft)
  }
  function update(event: Record<string, unknown>, inputId?: string) {
    if (disabled) return
    const { item_id: id, event_id: key, content_index: index, text, stash = '', delta } = event
    if (
      (index !== undefined && index !== 0) ||
      (id !== undefined && (typeof id !== 'string' || !id || id.length > 256)) ||
      (inputId && inputId !== id) ||
      (item && item !== id)
    )
      return clear()
    item = id
    // On an opted-in connection the provisional ID is checked again on
    // commit. Other clients must wait for that receipt, including on retries.
    const visible = earlyAudio || !item || !!inputId
    if (key !== undefined) {
      if (typeof key !== 'string' || !key || key.length > 256) return clear()
      if (seen.has(key)) {
        // Reuse the assembled text, never append a retransmitted delta twice.
        if (visible && current === undefined && key === draftKey) publish(draft)
        return
      }
      if (seen.size >= 256) return clear()
      seen.add(key)
    }
    // Qwen Audio sends text + replaceable stash even on .delta. Only
    // compatible transports with a literal delta field send append-only text.
    if (event.type === 'conversation.item.input_audio_transcription.delta' && text === undefined) {
      if (typeof delta !== 'string' || stash !== '' || draft.length + delta.length > 250) return clear()
      draft += delta
    } else {
      if (typeof text !== 'string' || typeof stash !== 'string' || text.length + stash.length > 250)
        return clear()
      draft = text + stash
    }
    draftKey = key
    if (visible) publish(draft)
  }
  return { update, committed, clear }
}
