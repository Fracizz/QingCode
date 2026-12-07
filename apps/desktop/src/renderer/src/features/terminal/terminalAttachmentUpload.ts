// 终端附件 I/O：本机目标直接用原路径，远程目标把内容写到项目的 .qingcode/terminal-paste/<批次>/ 下。
import type { TermInfo } from '@qn/protocol'
import { t } from '@qn/codex-client'
import { MAX_TERMINAL_ATTACHMENT_BYTES } from '../../../../shared/terminalClipboard'
import { serverCall } from '../workspace/serverCall'
import { TERMINAL_PASTE_DIR, joinTargetPath, pasteBatchName, safeAttachmentName, terminalShell, uniqueNames } from './terminalAttachments'

export type TerminalAttachmentSource =
  /** 剪贴板里复制的本机文件 */
  | { kind: 'path'; path: string }
  /** 拖入或选取的文件 */
  | { kind: 'file'; file: File }
  /** 剪贴板截图等无本机路径的内容（base64） */
  | { kind: 'bytes'; name: string; data: string }

type Upload = { name: string; data: string }

export class TerminalAttachmentError extends Error {}

const LOCAL_TARGET = 'local'
const MAX_MB = MAX_TERMINAL_ATTACHMENT_BYTES / 1024 / 1024

function encodeBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(start, start + 8192)))
  }
  return btoa(parts.join(''))
}

function tooLarge(name: string): TerminalAttachmentError {
  return new TerminalAttachmentError(t('{name} 超过 {size} MB，无法作为终端附件', { name, size: MAX_MB }))
}

let lastBatch = ''
let batchSequence = 0

function nextBatchName(now: Date): string {
  const base = pasteBatchName(now)
  batchSequence = base === lastBatch ? batchSequence + 1 : 0
  lastBatch = base
  return pasteBatchName(now, batchSequence)
}

async function uploadBatch(targetId: string, info: Pick<TermInfo, 'cwd' | 'backend'>, uploads: Upload[]): Promise<string[]> {
  const shell = terminalShell(info)
  const root = joinTargetPath(shell, info.cwd, TERMINAL_PASTE_DIR)
  const directory = joinTargetPath(shell, root, nextBatchName(new Date()))
  await serverCall(targetId, 'fs.mkdir', { path: directory, recursive: true })
  // 粘贴目录只存临时附件，首次创建时让 Git 忽略整个目录。
  const ignore = joinTargetPath(shell, root, '.gitignore')
  try {
    await serverCall(targetId, 'fs.stat', { path: ignore })
  } catch {
    await serverCall(targetId, 'fs.write', { path: ignore, content: '*\n', create: true }).catch(() => {})
  }
  const names = uniqueNames(uploads.map((upload) => safeAttachmentName(upload.name)))
  const paths: string[] = []
  for (const [index, upload] of uploads.entries()) {
    const path = joinTargetPath(shell, directory, names[index]!)
    await serverCall(targetId, 'fs.write', { path, content: upload.data, encoding: 'base64', create: true })
    paths.push(path)
  }
  return paths
}

/**
 * 把附件转换成目标机上的路径，顺序与输入一致。目录只在本机目标可用，远程时跳过并计入 skipped。
 */
export async function prepareTerminalAttachments(
  targetId: string,
  info: Pick<TermInfo, 'cwd' | 'backend'>,
  sources: TerminalAttachmentSource[],
): Promise<{ paths: string[]; skipped: string[] }> {
  const local = targetId === LOCAL_TARGET
  const resolved: Array<{ path: string } | { upload: Upload }> = []
  const skipped: string[] = []
  for (const source of sources) {
    if (source.kind === 'bytes') {
      if (source.data.length * 3 / 4 > MAX_TERMINAL_ATTACHMENT_BYTES) throw tooLarge(source.name)
      resolved.push({ upload: { name: source.name, data: source.data } })
    } else if (source.kind === 'path') {
      if (local) {
        resolved.push({ path: source.path })
        continue
      }
      const name = source.path.split(/[\\/]/).at(-1) || source.path
      const read = await window.qn.readTerminalLocalFile?.(source.path)
      if (!read || read.kind === 'notFile') skipped.push(name)
      else if (read.kind === 'tooLarge') throw tooLarge(name)
      else resolved.push({ upload: { name, data: read.data } })
    } else {
      const path = window.qn.pathForFile?.(source.file) ?? ''
      if (local && path) {
        resolved.push({ path })
        continue
      }
      if (source.file.size > MAX_TERMINAL_ATTACHMENT_BYTES) throw tooLarge(source.file.name)
      let data: ArrayBuffer
      try {
        data = await source.file.arrayBuffer()
      } catch {
        // 拖入的目录读不到内容。
        skipped.push(source.file.name)
        continue
      }
      resolved.push({ upload: { name: source.file.name, data: encodeBuffer(data) } })
    }
  }
  const uploads = resolved.flatMap((item) => 'upload' in item ? [item.upload] : [])
  const uploaded = uploads.length ? await uploadBatch(targetId, info, uploads) : []
  let next = 0
  return { paths: resolved.map((item) => 'path' in item ? item.path : uploaded[next++]!), skipped }
}
