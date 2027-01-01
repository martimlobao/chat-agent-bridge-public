import { useMemo } from 'react'
import { encode } from 'uqr'
import { PLATFORM } from '../platform'

/** Renders the platform's raw pairing payload. Always dark-on-white: scanners expect it. */
export function QrCode({ value }: { value: string }) {
  const { size, path } = useMemo(() => {
    const { data } = encode(value, { ecc: 'L', border: 2 })
    const modules = data.flatMap((row, y) =>
      row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])),
    )
    return { size: data.length, path: modules.join('') }
  }, [value])
  return (
    <svg
      role="img"
      aria-label={`QR code to scan with ${PLATFORM.name}`}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="aspect-square w-full max-w-64 rounded-lg"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}
