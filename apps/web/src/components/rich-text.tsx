import type { Mentions } from '@bridge/shared/mentions'
import { splitText } from '../lib/links'

/** Message text as React nodes (never HTML): http(s) links and resolved @mentions. */
export function RichText({ text, mentions }: { text: string; mentions: Mentions }) {
  return (
    <p className="text-[0.9375rem] leading-snug break-words whitespace-pre-wrap">
      {splitText(text, mentions).map((part, index) =>
        part.kind === 'link' ? (
          <a
            // biome-ignore lint/suspicious/noArrayIndexKey: parts are derived from immutable text.
            key={index}
            href={part.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent underline underline-offset-2 break-all"
          >
            {part.text}
          </a>
        ) : part.kind === 'mention' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are derived from immutable text.
          <span key={index} className="font-medium text-accent">
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </p>
  )
}
