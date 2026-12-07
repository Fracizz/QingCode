import type { AppUpdate, UpdateProgress, UpdateSource } from '../../../../packages/protocol/src/appUpdates'

export type AppUpdateDownloadProgress = (UpdateProgress & { stage: 'downloading' }) | { stage: 'verifying' }
export type AppUpdateInstallStage = 'verifying' | 'starting'
export type AppUpdateInstallResult = 'started' | 'unavailable' | 'invalid' | 'launch-failed'

export interface AppUpdatesApi {
  check(refresh?: boolean): Promise<AppUpdate | null>
  download(version: string, source: UpdateSource, onProgress: (progress: AppUpdateDownloadProgress) => void): Promise<boolean>
  install(version: string, onProgress: (stage: AppUpdateInstallStage) => void): Promise<AppUpdateInstallResult>
}
