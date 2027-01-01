import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** Mount points listed in a Linux `/proc/self/mountinfo` (the fifth field, octal escapes undone). */
export function mountPoints(mountinfo: string): Set<string> {
  const points = new Set<string>()
  for (const line of mountinfo.split('\n')) {
    const point = line.split(' ')[4]
    if (point) {
      points.add(
        point.replace(/\\([0-7]{3})/g, (_, octal: string) =>
          String.fromCharCode(parseInt(octal, 8)),
        ),
      )
    }
  }
  return points
}

/**
 * Refuses to run when `dataDir` is not its own mount. Without a volume, sessions land on the
 * container's disk and the next deploy silently unlinks every account; Railway can even start a
 * deploy before a newly added volume is attached. Failing makes the deploy fail instead.
 */
export async function assertDataVolume(dataDir: string) {
  const mountinfo = await readFile('/proc/self/mountinfo', 'utf8')
  if (!mountPoints(mountinfo).has(path.resolve(dataDir))) {
    throw new Error(
      `DATA_DIR (${dataDir}) is not a mounted volume: sessions saved there would be lost on the next deploy`,
    )
  }
}
