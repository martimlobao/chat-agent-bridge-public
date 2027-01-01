import { describe, expect, it } from 'vitest'
import { splitLinks } from './links'

const links = (text: string) =>
  splitLinks(text).flatMap((part) => (part.kind === 'link' ? [[part.text, part.href]] : []))

describe('splitLinks', () => {
  it('links http(s) and www URLs, keeping the surrounding text', () => {
    expect(splitLinks('See https://example.com/a?b=1 now')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { kind: 'text', text: ' now' },
    ])
    expect(links('go to www.example.org/x')).toEqual([
      ['www.example.org/x', 'https://www.example.org/x'],
    ])
  })

  it('never links other schemes', () => {
    expect(links('javascript:alert(1) data:text/html,hi ftp://example.com mailto:a@b.c')).toEqual(
      [],
    )
  })

  it('leaves sentence punctuation outside the link but keeps balanced parentheses', () => {
    expect(links('Read https://example.com/page.')).toEqual([
      ['https://example.com/page', 'https://example.com/page'],
    ])
    expect(links('(see https://en.wikipedia.org/wiki/Foo_(bar))')).toEqual([
      ['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
    ])
  })

  it('stops at markup characters', () => {
    expect(links('<a href="https://evil.example">x</a>')).toEqual([
      ['https://evil.example', 'https://evil.example/'],
    ])
  })
})
