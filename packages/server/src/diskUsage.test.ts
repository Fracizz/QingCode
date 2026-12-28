import { expect, it, vi } from 'vitest'
import { linuxDiskPaths, sampleDisks } from './diskUsage'

it('Linux 只保留可写本地盘，解码挂载点并去掉重复的 bind、容器层和只读盘', () => {
  expect(linuxDiskPaths(String.raw`1 0 8:1 / / rw,relatime - ext4 /dev/root rw
2 1 8:1 /home /mnt/home rw - ext4 /dev/root rw
3 1 8:2 / /mnt/My\040Disk rw - xfs /dev/sdb1 rw
4 1 0:1 / /run rw - tmpfs tmpfs rw
5 1 0:2 / /network rw - nfs host:/data rw
6 1 7:0 / /snap/tool ro - squashfs /dev/loop0 ro
7 1 0:3 / /var/lib/docker/merged rw - overlay overlay rw
8 1 0:4 / /pool rw - zfs pool rw
9 1 8:3 / /backup ro - ext4 /dev/sdc1 rw`)).toEqual(['/', '/mnt/My Disk', '/pool'])
  expect(linuxDiskPaths(`1 0 0:1 / / rw - overlay overlay rw
2 1 8:1 /containers/id/hosts /etc/hosts rw - ext4 /dev/root rw
3 1 8:2 /@home /home rw - btrfs /dev/sdb1 rw`)).toEqual(['/', '/home'])
})

it('按已用加可用统计容量，满盘保留，不可读、零容量或超时的盘不影响其他盘', async () => {
  vi.useFakeTimers()
  try {
    const disks = sampleDisks(['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\'], async (path) => {
      if (path === 'E:\\') throw new Error('EACCES')
      if (path === 'F:\\') return { blocks: 0, bfree: 0, bavail: 0, bsize: 4096 }
      if (path === 'G:\\') return new Promise<never>(() => {})
      return { blocks: 105, bfree: path === 'C:\\' ? 10 : 5, bavail: path === 'C:\\' ? 5 : 0, bsize: 4096 }
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(await disks).toEqual([
      { path: 'C:\\', used: 95 * 4096, total: 100 * 4096 },
      { path: 'D:\\', used: 100 * 4096, total: 100 * 4096 },
    ])
  } finally {
    vi.useRealTimers()
  }
})
