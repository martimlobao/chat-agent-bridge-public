import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { RichText } from './rich-text'

it('renders resolved mentions and links as separate nodes, and markup as text', () => {
  const html = renderToStaticMarkup(
    <RichText
      text="parabéns @10000000000001 e @12345 <b>hi</b> https://example.com/@10000000000001 @447700900203."
      mentions={{ '10000000000001': '<img src=x onerror=alert(1)>', '447700900203': 'Ana' }}
    />,
  )
  expect(html).toBe(
    '<p class="text-[0.9375rem] leading-snug break-words whitespace-pre-wrap">parabéns ' +
      '<span class="font-medium text-accent">@&lt;img src=x onerror=alert(1)&gt;</span>' +
      ' e @12345 &lt;b&gt;hi&lt;/b&gt; ' +
      '<a href="https://example.com/@10000000000001" target="_blank" rel="noopener noreferrer" class="text-accent underline underline-offset-2 break-all">https://example.com/@10000000000001</a>' +
      ' <span class="font-medium text-accent">@Ana</span>.</p>',
  )
})
