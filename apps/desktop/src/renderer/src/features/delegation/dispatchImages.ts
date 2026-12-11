// 派发对话框的附图：粘贴、拖入或选取图片，派发前写到各目标项目的 .qingcode/terminal-paste/<批次>/，
// 再把目标机上的绝对路径交给执行方（直接派发）或写进安排消息（交给当前对话安排）。
import { t, uploadTerminalPaste } from '@qn/codex-client'
import { MAX_TERMINAL_ATTACHMENT_BYTES } from '../../../../shared/terminalClipboard'
import { serverCall } from '../workspace/serverCall'

/** 单次派发最多附图数，与 backend 校验一致。 */
export const MAX_DISPATCH_IMAGES = 8
const MAX_MB = MAX_TERMINAL_ATTACHMENT_BYTES / 1024 / 1024

export type DispatchImage = { id: string; name: string; /** base64 */ data: string; /** 预览用 data URL */ url: string }

export class DispatchImageError extends Error {}

function encode(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += 8192) parts.push(String.fromCharCode(...bytes.subarray(start, start + 8192)))
  return btoa(parts.join(''))
}

/** 只收图片文件；超出数量或单张大小时报错，已收下的不丢。 */
export async function readDispatchImages(files: readonly File[], existing: number): Promise<{ images: DispatchImage[]; error?: string }> {
  const images: DispatchImage[] = []
  let error: string | undefined
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue
    if (existing + images.length >= MAX_DISPATCH_IMAGES) {
      error = t('最多附 {count} 张图片', { count: MAX_DISPATCH_IMAGES })
      break
    }
    if (file.size > MAX_TERMINAL_ATTACHMENT_BYTES) {
      error = t('{name} 超过 {size} MB，无法附加', { name: file.name || t('图片'), size: MAX_MB })
      continue
    }
    const data = encode(await file.arrayBuffer())
    // 剪贴板截图没有文件名，按类型补扩展名。
    const name = file.name || `image.${file.type.slice(6).replace(/[^a-z0-9]/gi, '') || 'png'}`
    images.push({ id: crypto.randomUUID(), name, data, url: `data:${file.type};base64,${data}` })
  }
  return { images, ...(error ? { error } : {}) }
}

/** 写到目标项目目录下，返回目标机绝对路径（顺序与输入一致）。 */
export function uploadDispatchImages(targetId: string, cwd: string, images: readonly DispatchImage[]): Promise<string[]> {
  if (!images.length) return Promise.resolve([])
  return uploadTerminalPaste((method, params) => serverCall(targetId, method as never, params as never), cwd,
    images.map(({ name, data }) => ({ name, data })))
}

/** 写进安排消息的附图段：主控可直接打开，跨机器的执行方看不到这些文件，需由主控转述。 */
export function arrangeImagesNote(paths: readonly string[]): string {
  if (!paths.length) return ''
  return ['', t('附图（在你所在的机器上，派发前先打开查看；其他机器上的执行方看不到这些文件，需要时在任务说明里转述要点）：'),
    ...paths.map((path) => `- ${path}`)].join('\n')
}
