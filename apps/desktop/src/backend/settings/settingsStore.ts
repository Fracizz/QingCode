import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppSettings } from '../../shared/backendApi'
import { defaultAppSettings, sanitizeAppSettings } from './appSettings'

const SETTINGS_FILE = 'settings.json'

let latest: AppSettings | undefined

/** 最近读写过的设置，供不能等待磁盘的消息发送流程使用。首次读取完成前为 undefined。 */
export function latestAppSettings(): AppSettings | undefined {
  return latest
}

/** 文件缺失、JSON 损坏或形状异常时回退默认值，不让设置挡住启动。 */
export async function readAppSettings(userData: string): Promise<AppSettings> {
  try {
    const text = await readFile(join(userData, SETTINGS_FILE), 'utf8')
    const settings = sanitizeAppSettings(JSON.parse(text) as unknown)
    // 写入总会更新缓存，较慢的读取不能覆盖它。
    latest ??= settings
    return settings
  } catch {
    const settings = defaultAppSettings()
    latest ??= settings
    return settings
  }
}

const writeListeners = new Set<(userData: string) => void>()

/** 账户节点需要跟着电脑的设置走，写入后通知订阅者。 */
export function onAppSettingsWritten(listener: (userData: string) => void): () => void {
  writeListeners.add(listener)
  return () => { writeListeners.delete(listener) }
}

/** 先写同目录 .tmp 再 rename，避免写到一半留下损坏文件。 */
export async function writeAppSettings(userData: string, settings: AppSettings): Promise<void> {
  const normalized = sanitizeAppSettings(settings)
  const file = join(userData, SETTINGS_FILE)
  const tmp = `${file}.tmp`
  await mkdir(userData, { recursive: true })
  await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  await rename(tmp, file)
  latest = normalized
  for (const listener of writeListeners) listener(userData)
}
