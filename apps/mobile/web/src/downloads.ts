// 网页把原文件交给浏览器下载。Android 的原生前台服务另有应用内进度和完成提示。
import { t, translateMessage } from '@qn/codex-client'
import { callDevice, getGateway } from './client'
import { projectConnection, type DeviceDownload, type ProjectFile } from './projectApi'
import { toast, type ToastTone } from './toast'
import type { Project } from './types'

export async function prepareBrowserDownload(desktopId: string | null, project: Pick<Project, 'id' | 'targetId'>, path: string): Promise<{ path: string; expiresInMs: number }> {
  const connection = projectConnection(desktopId)
  if (!connection) throw new Error(t('请先连接电脑'))
  const browser = getGateway().browser
  if (!browser) throw new Error(t('下载失败'))
  const result = await browser.downloadTicket(connection, { projectId: project.id, targetId: project.targetId, path })
  if (!result || typeof result !== 'object' || !('path' in result) || typeof result.path !== 'string' ||
      !/^\/web\/download\/[a-f0-9]{48}$/.test(result.path) ||
      !('expiresInMs' in result) || typeof result.expiresInMs !== 'number' || !Number.isSafeInteger(result.expiresInMs) || result.expiresInMs <= 0) {
    throw new Error(t('下载失败'))
  }
  return { path: result.path, expiresInMs: result.expiresInMs }
}

export async function startProjectDownload(
  desktopId: string | null,
  project: Project,
  file: Pick<ProjectFile, 'path' | 'name' | 'size'>,
): Promise<DeviceDownload | null> {
  const connection = projectConnection(desktopId)
  if (!connection) throw new Error(t('请先连接电脑'))
  // 原生前台服务经网关逐块读取完整原文件，退出预览或切到后台时继续。
  const started = await callDevice<DeviceDownload | null>('download.start', {
    host: connection.host, port: connection.port, fp: connection.fp, token: connection.token,
    projectId: project.id, targetId: project.targetId, path: file.path, name: file.name, size: file.size,
  }, 300_000)
  if (started) {
    watchDownload(started.id)
    toast(t('已开始后台下载，完成后会提醒你'))
  }
  return started
}

/** 下载结束时给用户的提示；进行中与用户主动取消不提示。 */
export function downloadOutcome(job: DeviceDownload): { message: string; tone: ToastTone } | null {
  if (job.state === 'done') {
    const name = job.savedName ?? job.name
    return { message: job.auto ? t('已下载 {name}，保存在 下载/QingCode', { name }) : t('已下载 {name}', { name }), tone: 'ok' }
  }
  if (job.state === 'failed') {
    return { message: job.error ? t('{name} 下载失败：{reason}', { name: job.name, reason: translateMessage(job.error) }) : t('{name} 下载失败', { name: job.name }), tone: 'error' }
  }
  return null
}

const POLL_MS = 1000
// 连续读不到状态（原生端重启、桥断开）时放弃，系统通知栏仍会显示结果。
const MAX_MISSES = 10
type DownloadListener = (job: DeviceDownload) => void
type DownloadWatch = { latest?: DeviceDownload; listeners: Set<DownloadListener> }
const watching = new Map<string, DownloadWatch>()
// 页面挂载可能晚于完成通知，只保留最近一次终态供同一下载回显。
let lastFinished: DeviceDownload | undefined

export function subscribeDownload(id: string, listener: DownloadListener): () => void {
  if (lastFinished?.id === id) {
    listener(lastFinished)
    return () => {}
  }
  watchDownload(id)
  const watch = watching.get(id)!
  watch.listeners.add(listener)
  if (watch.latest) listener(watch.latest)
  return () => { watch.listeners.delete(listener) }
}

type Poll = (id: string) => Promise<DeviceDownload | null>
const devicePoll: Poll = (id) => callDevice<DeviceDownload | null>('download.status', { id })

/** 盯住一个下载直到结束，结束时弹一次提示；同一个下载重复调用只盯一次。 */
export function watchDownload(id: string, poll: Poll = devicePoll, notify = (job: DeviceDownload) => {
  const outcome = downloadOutcome(job)
  if (outcome) toast(outcome.message, { tone: outcome.tone })
}): void {
  if (watching.has(id) || lastFinished?.id === id) return
  const watch: DownloadWatch = { listeners: new Set() }
  watching.set(id, watch)
  let misses = 0
  const tick = async () => {
    const job = await poll(id).catch(() => null)
    if (job?.id === id) {
      watch.latest = job
      for (const listener of watch.listeners) listener(job)
      if (job.state !== 'running') {
        lastFinished = job
        watching.delete(id)
        notify(job)
        return
      }
      misses = 0
    } else {
      misses += 1
    }
    if (misses >= MAX_MISSES && !watch.listeners.size) watching.delete(id)
    else setTimeout(tick, watch.listeners.size ? 500 : POLL_MS)
  }
  setTimeout(tick, POLL_MS)
}
