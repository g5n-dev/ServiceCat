import { memo } from 'react'
import { changedText } from './textChanges'

type Props = { before: string; after: string; side?: 'before' | 'after' }

// Keep the original text selectable and searchable, including whitespace.
export const ChangedText = memo(function ChangedText({ before, after, side = 'after' }: Props) {
  if (before === after) return before
  return changedText(before, after).map((part, index) => {
    const text = part[side]
    if (!text || part.before === part.after) return text
    return (
      <mark key={index} data-diff={side}>
        {text}
      </mark>
    )
  })
})
