import type { StoragePolicy } from '../../../../packages/server/src/storagePolicy'
export type { StoragePolicy }

export type StorageGroup = 'logs' | 'downloads' | 'scratch'
export type StorageSnapshot = {
  policy: StoragePolicy
  groups: Record<StorageGroup, { bytes: number; removable: number }>
  freed: number
  failed: number
}
export type StorageApi = {
  inspect(): Promise<StorageSnapshot>
  save(policy: StoragePolicy): Promise<StorageSnapshot>
  clean(): Promise<StorageSnapshot>
}
