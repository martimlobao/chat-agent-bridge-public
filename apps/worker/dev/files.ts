// Real, small files of every kind, generated here so the UI exercises actual decoding.
// Shared by the seed and the fake collector, which pads them to the size a message declares.
import { deflateSync } from 'node:zlib'
import type { MediaKind } from '@bridge/shared'

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function pngChunk(type: string, data: Uint8Array) {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length)
  chunk.set(new TextEncoder().encode(type), 4)
  chunk.set(data, 8)
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)))
  return chunk
}

type Rgba = [number, number, number, number]

/** An RGBA PNG drawn by `pixel`. */
function png(width: number, height: number, pixel: (x: number, y: number) => Rgba) {
  const raw = new Uint8Array((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), row + 1 + x * 4)
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 6, 0, 0, 0], 8)
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', new Uint8Array()),
  ])
}

export const landscapePng = (width: number, height: number) =>
  png(width, height, (x, y) => {
    const sky = y < height * 0.62
    const sun = (x - width * 0.7) ** 2 + (y - height * 0.35) ** 2 < (height * 0.12) ** 2
    const hill = y > height * 0.55 + Math.sin(x / 60) * height * 0.06
    const t = y / height
    const [r, g, b] = sun
      ? [255, 214, 120]
      : hill || !sky
        ? [40 + 30 * t, 110 - 40 * t, 70 - 20 * t]
        : [250 - 120 * t, 160 - 40 * t, 120 + 100 * t]
    return [r, g, b, 255]
  })

/** A tall photo, to show that images keep their own aspect ratio. */
export const towerPng = (width: number, height: number) =>
  png(width, height, (x, y) => {
    const tower = Math.abs(x - width / 2) < width * 0.12 + (y / height) * width * 0.1
    const window = tower && Math.floor(y / 18) % 2 === 0 && Math.floor(x / 10) % 2 === 0
    return window ? [255, 230, 150, 255] : tower ? [70, 70, 90, 255] : [120, 170, 230, 255]
  })

/** A transparent smiley sticker. */
export const stickerPng = (size: number) =>
  png(size, size, (x, y) => {
    const c = size / 2
    const d = Math.hypot(x - c, y - c)
    if (d > size * 0.46) return [0, 0, 0, 0]
    if (d > size * 0.43) return [120, 70, 0, 255]
    const eye = Math.hypot(Math.abs(x - c) - size * 0.15, y - size * 0.38) < size * 0.05
    const mouth = Math.abs(d - size * 0.25) < size * 0.025 && y > c + size * 0.05
    return eye || mouth ? [90, 50, 0, 255] : [255, 200, 40, 255]
  })

/** 16-bit mono PCM WAV of a few rising tones. */
export function toneWav(seconds: number, base: number) {
  const rate = 8000
  const samples = rate * seconds
  const data = new DataView(new ArrayBuffer(44 + samples * 2))
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) data.setUint8(offset + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  data.setUint32(4, 36 + samples * 2, true)
  ascii(8, 'WAVEfmt ')
  data.setUint32(16, 16, true)
  data.setUint16(20, 1, true)
  data.setUint16(22, 1, true)
  data.setUint32(24, rate, true)
  data.setUint32(28, rate * 2, true)
  data.setUint16(32, 2, true)
  data.setUint16(34, 16, true)
  ascii(36, 'data')
  data.setUint32(40, samples * 2, true)
  for (let i = 0; i < samples; i++) {
    const t = i / rate
    const frequency = base * 2 ** (Math.floor(t * 2) / 12)
    const envelope = Math.min(1, (t % 0.5) * 20) * Math.max(0, 1 - (t % 0.5) * 2)
    data.setInt16(44 + i * 2, Math.sin(2 * Math.PI * frequency * t) * envelope * 12000, true)
  }
  return new Uint8Array(data.buffer)
}

/** A one-page PDF with a line of text; offsets are computed so the xref is valid. */
export function textPdf(text: string) {
  const stream = `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
    return offset
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

/** Must download, never render: proves documents are served as attachments. */
export const HOSTILE_HTML = new TextEncoder().encode(
  '<!doctype html><title>Listing</title><script>document.title="RENDERED"; alert("rendered")</script><h1>Riverside flat</h1>',
)

/**
 * 3 s, 160×90 VP8 WebM of a sliding square. Video cannot reasonably be
 * encoded here, so it was made once with:
 * ffmpeg -f lavfi -i "color=c=0x2f6fdb:s=160x90:r=10:d=3" -vf "drawbox=x='10+t*40':y=30:w=30:h=30:color=white:t=fill" -c:v libvpx -b:v 20k -g 30 -an clip.webm
 */
export const CLIP_WEBM = Uint8Array.from(
  atob(
    [
      'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAUXEU2bdLpNu4tTq4QVSalmU6yBoU27i1Or',
      'hBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggUB7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrX',
      'sYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAp3AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIg+ZKd9fL',
      'U0mcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgaC6gVqagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pz',
      'c59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WIg+ZKd9fLU0lnyKBFo4dFTkNPREVSRIeTTGF2YzYz',
      'LjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDMuMDAwMDAwMDAwAB9DtnVDSueBAKPWgQAAgDAGAJ0BKqAA',
      'WgAARwiFhYiFhIgCAgJ1qgP4A/oCBsqT4Iaqk13EOqpNdxDqqTXcQ6qk13EOqpNdxBgA/va+B/9s/8KQYv/toH/8OPqMKD/w',
      'v4CjmIEAZAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQDIABECAAEQEAAYABhYL/QACICBAAAAo5iBASwAEQIAARAQABgAGFgv',
      '9AAIgIEAAACjmIEBkAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQH0ABECAAEQEAAYABhYL/QACICBAAAAo5iBAlgAEQIAARAQ',
      'ABgAGFgv9AAIgIEAAACjl4ECvADxAQABEBAUYABhYL/QACICBAAAo5iBAyAAEQIAARAQABgAGFgv9AAIgIEAAACjmIEDhAAR',
      'AgABEBAAGAAYWC/0AAiAgQAAAKOYgQPoABECAAEQEAAYABhYL/QACICBAAAAo5iBBEwAEQIAARAQABgAGFgv9AAIgIEAAACj',
      'mIEEsAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQUUABECAAEQEAAYABhYL/QACICBAAAAo5iBBXgAEQIAARAQABgAGFgv9AAI',
      'gIEAAACjmIEF3AARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQZAABECAAEQEAAYABhYL/QACICBAAAAo5iBBqQAEQIAARAQABgA',
      'GFgv9AAIgIEAAACjl4EHCADxAQABEBAUYABhYL/QACICBAAAo5iBB2wAEQIAARAQABgAGFgv9AAIgIEAAACjmIEH0AARAgAB',
      'EBAAGAAYWC/0AAiAgQAAAKOYgQg0ABECAAEQEAAYABhYL/QACICBAAAAo5iBCJgAEQIAARAQABgAGFgv9AAIgIEAAACjmIEI',
      '/AARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQlgABECAAEQEAAYABhYL/QACICBAAAAo5iBCcQAEQIAARAQABgAGFgv9AAIgIEA',
      'AACjmIEKKAARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQqMABECAAEQEAAYABhYL/QACICBAAAAo5iBCvAAEQIAARAQABgAGFgv',
      '9AAIgIEAAACjl4ELVADxAQABEBAUYABhYL/QACICBAAAHFO7a5G7j7OBALeK94EB8YIBsfCBAw==',
    ].join(''),
  ),
  (char) => char.charCodeAt(0),
)

/** Tiny JPEG previews (made with `sips` from 40 px renders), like Telegram's expanded thumbnails. */
export const LANDSCAPE_THUMBNAIL = [
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QCARXhpZgAATU0AKgAAAAgABAEaAAUAAAABAAAAPgEbAAUAAAABAAAARgEoAAMAAAAB',
  'AAIAAIdpAAQAAAABAAAATgAAAAAAAABIAAAAAQAAAEgAAAABAAOgAQADAAAAAQABAACgAgAEAAAAAQAAACigAwAEAAAAAQAA',
  'AB4AAAAA/+0AOFBob3Rvc2hvcCAzLjAAOEJJTQQEAAAAAAAAOEJJTQQlAAAAAAAQ1B2M2Y8AsgTpgAmY7PhCfv/AABEIAB4A',
  'KAMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEF',
  'EiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdo',
  'aWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp',
  '6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQF',
  'ITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZn',
  'aGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo',
  '6ery8/T19vf4+fr/2wBDAAYGBgYGBgoGBgoOCgoKDhIODg4OEhcSEhISEhccFxcXFxcXHBwcHBwcHBwiIiIiIiInJycnJyws',
  'LCwsLCwsLCz/2wBDAQcHBwsKCxMKChMuHxofLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4u',
  'Li4uLi7/3QAEAAP/2gAMAwEAAhEDEQA/APQfNo82s7zaPNrz/qHkfU/WTR82l3nG7sOM/WsRdRtHl8hJozJkjYGBbI6jHXiu',
  'yttU09LFVdsbVCsmOScc8dDn/wDXXNiKEqaTjDm9BfWr7Mx/No82s7zaPNrp+oeQ/rJ//9DlLXxLqdqnllxMO3mZJH4ggn8c',
  '1UvdZ1C/BS4lOwknYvC9c44647ZzWNmjNc7qSatcl87XK3oTbq2LPXtSsgqRyb0Xoj/MOmAM9QB2ANYOaM1Kk1qiYwcXeLN6',
  '817Ur0MkkmxG6onyjpgjPUg9wTWPuqHNGabm3q2OUZSd2z//2Q==',
].join('')
export const CLIP_THUMBNAIL = [
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QCARXhpZgAATU0AKgAAAAgABAEaAAUAAAABAAAAPgEbAAUAAAABAAAARgEoAAMAAAAB',
  'AAIAAIdpAAQAAAABAAAATgAAAAAAAABIAAAAAQAAAEgAAAABAAOgAQADAAAAAQABAACgAgAEAAAAAQAAACigAwAEAAAAAQAA',
  'ABYAAAAA/+0AOFBob3Rvc2hvcCAzLjAAOEJJTQQEAAAAAAAAOEJJTQQlAAAAAAAQ1B2M2Y8AsgTpgAmY7PhCfv/AABEIABYA',
  'KAMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEF',
  'EiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdo',
  'aWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp',
  '6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQF',
  'ITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZn',
  'aGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo',
  '6ery8/T19vf4+fr/2wBDAAYGBgYGBgoGBgoOCgoKDhIODg4OEhcSEhISEhccFxcXFxcXHBwcHBwcHBwiIiIiIiInJycnJyws',
  'LCwsLCwsLCz/2wBDAQcHBwsKCxMKChMuHxofLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4u',
  'Li4uLi7/3QAEAAP/2gAMAwEAAhEDEQA/AMW3tri7mW3tI3mlbO1EUsxwMnAHPStP/hHPEP8A0Dbv/vxJ/wDE1s/D/wD5G6x/',
  '7a/+inr6Xr7DMc0lhqipxjfS/wCZ4OEwUa0HJs+OZI5IZGhmUo6EqysMEEcEEHoRTK2fEf8AyMOpf9fc/wD6MNY1exTlzRUu',
  '5wSVm0FFFFUSf//Q5+iiiv0o+QCiiigAooooA//Z',
].join('')

const SAMPLES = {
  image: () => landscapePng(800, 500),
  sticker: () => stickerPng(256),
  video: () => CLIP_WEBM,
  audio: () => toneWav(6, 440),
  document: () => textPdf('Fetched on demand by the fake collector'),
} satisfies Record<MediaKind, () => Uint8Array>

/** A real file of this kind, padded with zeros to `size` so the upload is as big as declared. */
export function fakeFile(kind: MediaKind, size: number | null) {
  const sample = SAMPLES[kind]()
  if (size === null || size <= sample.length) return sample
  const bytes = new Uint8Array(size)
  bytes.set(sample)
  return bytes
}
