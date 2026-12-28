import type { DiskUsage } from '@qn/protocol'
import { formatMemory } from './resourceModel'

export type DiskReading = DiskUsage & { percent: number; label: string; warning: boolean }

export function diskReadings(disks: DiskUsage[] | undefined): DiskReading[] {
  if (!Array.isArray(disks)) return []
  return disks.filter((disk) =>
    typeof disk?.path === 'string' && disk.path.length > 0 &&
    Number.isSafeInteger(disk.total) && disk.total > 0 &&
    Number.isSafeInteger(disk.used) && disk.used >= 0 && disk.used <= disk.total,
  ).map((disk) => {
    const percent = 100 * disk.used / disk.total
    // 先判断阈值再处理显示精度，避免刚超限时出现黄色的「95%」。
    const warning = percent > 95
    const rounded = percent.toFixed(1).replace(/\.0$/, '')
    const label = warning && rounded === '95' ? '>95%' : `${rounded}%`
    return { ...disk, percent, label, warning }
  })
}

export function diskCapacity(disk: DiskUsage): string {
  return `${formatMemory(disk.used)} / ${formatMemory(disk.total)}`
}
