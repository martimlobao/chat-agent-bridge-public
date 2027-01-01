import { describe, expect, it } from 'vitest'
import { mountPoints } from '../src/volume'

describe('mountPoints', () => {
  it('reads the mount point field and undoes octal escapes', () => {
    const mountinfo = [
      '612 540 0:52 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/a',
      '640 612 259:3 /vol_hpomnw8d15z0krd0 /data rw,relatime - ext4 /dev/nvme1n1 rw',
      '641 612 259:3 /x /my\\040data rw,relatime - ext4 /dev/nvme1n1 rw',
      '',
    ].join('\n')
    expect(mountPoints(mountinfo)).toEqual(new Set(['/', '/data', '/my data']))
  })
})
