import { describe, expect, it } from 'vitest'
import {
  fileTypeLabel,
  formatBytes,
  formatDuration,
  formatListTimestamp,
  formatProgress,
  groupByDay,
  mediaSummary,
  messagePreview,
} from './format'

// Local wall-clock times, so the tests hold in any time zone.
const local = (y: number, m: number, d: number, h: number, min: number) =>
  Math.floor(new Date(y, m - 1, d, h, min).getTime() / 1000)

describe('groupByDay', () => {
  it('starts a new day at local midnight, not after 24 hours', () => {
    const messages = [
      { id: 'a', sentAt: local(2026, 11, 14, 23, 52) },
      { id: 'b', sentAt: local(2026, 11, 14, 23, 59) },
      { id: 'c', sentAt: local(2026, 11, 15, 0, 3) },
      { id: 'd', sentAt: local(2026, 11, 15, 9, 0) },
    ]
    const groups = groupByDay(messages)
    expect(groups.map((group) => group.items.map((m) => m.id))).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ])
    expect(groups.map((group) => group.date.getDate())).toEqual([14, 15])
  })

  it('separates the same date in different months', () => {
    const groups = groupByDay([
      { sentAt: local(2026, 10, 15, 12, 0) },
      { sentAt: local(2026, 11, 15, 12, 0) },
    ])
    expect(groups).toHaveLength(2)
  })
})

describe('formatListTimestamp', () => {
  const now = new Date(2026, 10, 16, 10, 30) // Monday 16 November 2026
  const format = (sentAt: number) => formatListTimestamp(sentAt, now, 'en-GB')

  it('shows the time for today, even just after midnight', () => {
    expect(format(local(2026, 11, 16, 0, 5))).toBe('00:05')
  })

  it('shows Yesterday for the previous calendar day, even minutes ago', () => {
    expect(
      formatListTimestamp(local(2026, 11, 15, 23, 59), new Date(2026, 10, 16, 0, 1), 'en-GB'),
    ).toBe('Yesterday')
  })

  it('shows the weekday within the last week', () => {
    expect(format(local(2026, 11, 12, 18, 0))).toBe('Thu')
  })

  it('shows day and month earlier this year, and the year otherwise', () => {
    expect(format(local(2026, 11, 9, 18, 0))).toBe('9 Nov')
    expect(format(local(2025, 3, 2, 18, 0))).toBe('02/03/2025')
  })
})

describe('messagePreview', () => {
  const preview = (
    type: Parameters<typeof messagePreview>[0]['type'],
    text: string | null,
    fromMe = false,
    voiceNote = false,
  ) => messagePreview({ type, text, mentions: {}, fromMe, voiceNote })

  it('labels non-text messages and keeps their caption', () => {
    expect(preview('audio', null, false, true)).toBe('Voice message')
    expect(preview('audio', null)).toBe('Audio')
    expect(preview('image', 'Sunset')).toBe('Photo: Sunset')
    expect(preview('other', null)).not.toMatch(/other/)
  })

  it('names polls and events by their first line only', () => {
    expect(preview('poll', 'Lunch?\n- Pizza\n- Sushi')).toBe('Poll: Lunch?')
  })

  it('prefixes own messages and flattens whitespace', () => {
    expect(preview('text', 'Line one\n\nline two ', true)).toBe('You: Line one line two')
  })

  it('treats a text message without a body as deleted', () => {
    expect(preview('text', null)).toBe('This message was deleted')
  })
})

describe('media formatting', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [839_680, '820 KB'],
    [4_299_161, '4.1 MB'],
    [52_428_800, '50 MB'],
    [3 * 1024 ** 3, '3.0 GB'],
  ])('formats %d bytes as %s', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected)
  })

  it.each([
    [0, '0:00'],
    [7, '0:07'],
    [754, '12:34'],
    [3723, '1:02:03'],
  ])('formats %d seconds as %s', (seconds, expected) => {
    expect(formatDuration(seconds)).toBe(expected)
  })

  it('summarises whatever is known', () => {
    expect(mediaSummary('Video', { durationSeconds: 32, size: 4_299_161 })).toBe(
      'Video · 0:32 · 4.1 MB',
    )
    expect(mediaSummary('Photo', { durationSeconds: null, size: null })).toBe('Photo')
  })

  it('names file types by extension, then by MIME subtype', () => {
    expect(fileTypeLabel('Lease.final.pdf', 'application/pdf')).toBe('PDF')
    expect(fileTypeLabel(null, 'application/vnd.ms-excel')).toBe('MS-EXCEL')
    expect(fileTypeLabel('README', 'application/octet-stream')).toBe('File')
  })
})

describe('formatProgress', () => {
  it('names the unit once when both sides share it', () => {
    const MB = 1024 * 1024
    expect(formatProgress(34 * MB, 120 * MB)).toBe('34 of 120 MB')
    expect(formatProgress(820 * 1024, 120 * MB)).toBe('820 KB of 120 MB')
    expect(formatProgress(34 * MB, null)).toBe('34 MB')
  })
})
