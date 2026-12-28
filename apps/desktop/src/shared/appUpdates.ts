import type { AppUpdate, UpdateProgress, UpdateSource } from '../../../../packages/protocol/src/appUpdates'

export type AppUpdateDownloadProgress = (UpdateProgress & { stage: 'downloading' }) | { stage: 'verifying' }
export type AppUpdateInstallStage = 'verifying' | 'starting'
export type AppUpdateInstallResult = 'started' | 'unavailable' | 'invalid' | 'launch-failed'

export interface AppUpdatesApi {
  /** 集成版没有 Beta 包。 */
  betaDefault(): Promise<boolean | null>
  check(allowBeta?: boolean): Promise<AppUpdate | null>
  download(version: string, source: UpdateSource, onProgress: (progress: AppUpdateDownloadProgress) => void): Promise<boolean | 'cancelled'>
  cancel(): Promise<void>
  install(version: string, onProgress: (stage: AppUpdateInstallStage) => void): Promise<AppUpdateInstallResult>
}
