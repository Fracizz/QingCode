import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import { promisify } from 'node:util'
import type { DiskUsage } from '@qn/protocol'
import { encodePowerShell, windowsPowerShell } from './terminal/windowsConptyHost'

/** 只取可写本地盘。同一文件系统的 bind 挂载优先保留根挂载点，容器也保留自己的 /。 */
export function linuxDiskPaths(mountInfo: string): string[] {
  const byDevice = new Map<string, string>()
  for (const line of mountInfo.split('\n')) {
    const [mount, fs] = line.split(' - ')
    if (!mount || !fs) continue
    const [, , device, root, path, options] = mount.split(' ')
    const [type, source] = fs.split(' ')
    if (!device || !path || !options?.split(',').includes('rw')) continue
    if (type === 'squashfs' || type === 'iso9660' || type === 'tmpfs' || type === 'devtmpfs') continue
    if (path !== '/') {
      if (!source?.startsWith('/dev/') && type !== 'zfs') continue
      // 容器的 /etc/hosts 等通常是从宿主机单独绑定的文件，并非独立磁盘。
      if (root !== '/' && type !== 'btrfs') continue
    }
    const decoded = path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
    const current = byDevice.get(device)
    if (!current || decoded.length < current.length) byDevice.set(device, decoded)
  }
  return [...new Set(byDevice.values())].sort()
}

// 只枚举固定盘，避免轮询断开的网络盘或把只读光盘误报为已满。盘符可缓存，容量每次重新读。
const DRIVE_SCRIPT = '[IO.DriveInfo]::GetDrives() | ForEach-Object { if ($_.DriveType -eq [IO.DriveType]::Fixed) { $_.Name } }'
let drives: string[] = []
let nextScan = 0
let scan: Promise<void> | undefined

async function windowsDiskPaths(): Promise<string[]> {
  if (!scan && Date.now() >= nextScan) {
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(DRIVE_SCRIPT)]
    scan = promisify(execFile)(windowsPowerShell(), args, { windowsHide: true, timeout: 10_000 }).then(({ stdout }) => {
      drives = stdout.split(/\r?\n/).filter((path) => /^[A-Z]:\\$/i.test(path))
      nextScan = Date.now() + 300_000
    }).catch(() => { nextScan = Date.now() + 60_000 }).finally(() => { scan = undefined })
  }
  // PowerShell 冷启动较慢，超时后下一轮再取结果，避免拖住 CPU 和内存。
  if (!drives.length && scan) await withinBudget(scan)
  return drives
}

async function withinBudget<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 500) })
    return await Promise.race([read, timeout])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

type Stats = { blocks: number; bsize: number; bfree: number; bavail: number }

export async function sampleDisks(paths: string[], read: (path: string) => Promise<Stats> = fsp.statfs): Promise<DiskUsage[]> {
  const disks = await Promise.all(paths.map(async (path) => {
    const stats = await withinBudget(read(path))
    if (!stats) return null
    const { blocks, bsize, bfree, bavail } = stats
    // 与 df 的 Use% 一致，保留块不计入普通用户可用空间。满盘的 bavail 为 0，仍需上报。
    const used = (blocks - bfree) * bsize
    const total = used + Math.max(0, bavail) * bsize
    if (!Number.isSafeInteger(used) || !Number.isSafeInteger(total) || used < 0 || total <= 0 || used > total) return null
    return { path, used, total }
  }))
  return disks.filter((disk) => disk !== null)
}

export async function readDiskUsage(): Promise<DiskUsage[] | undefined> {
  if (process.platform === 'win32') return sampleDisks(await windowsDiskPaths())
  if (process.platform !== 'linux') return undefined
  const mounts = await fsp.readFile('/proc/self/mountinfo', 'utf8')
  return sampleDisks(linuxDiskPaths(mounts))
}
