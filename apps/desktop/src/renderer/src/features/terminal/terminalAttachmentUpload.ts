// 终端附件 I/O：本机目标直接用原路径，远程目标把内容写到项目的 .qingcode/terminal-paste/<批次>/ 下。
import type { TermInfo } from '@qn/protocol'
import { createPasteBatchDir, t, writePasteFiles } from '@qn/codex-client'
import { MAX_TERMINAL_ATTACHMENT_BYTES } from '../../../../shared/terminalClipboard'
import { serverCall } from '../workspace/serverCall'
import { TERMINAL_PASTE_DIR, joinTargetPath, pasteBatchName, safeAttachmentName, terminalShell, uniqueNames } from './terminalAttachments'

export type TerminalAttachmentSource =
  /** 剪贴板里复制的本机文件 */
  | { kind: 'path'; path: string }
  /** 拖入或选取的文件。name 为聊天正文里的标签，另存时沿用，模型才能按路径对上。 */
  | { kind: 'file'; file: File; name?: string }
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

async function uploadBatch(targetId: string, info: Pick<TermInfo, 'cwd' | 'backend'>, uploads: Upload[]): Promise<string[]> {
  const shell = terminalShell(info)
  const root = joinTargetPath(shell, info.cwd, TERMINAL_PASTE_DIR)
  const now = new Date()
  const req = (method: string, params: Record<string, unknown>) => serverCall(targetId, method as never, params as never)
  // 远程目标每个请求都是一次网络往返：建批次目录一轮，再并发写 .gitignore 与全部文件一轮。
  const directory = await createPasteBatchDir(req, root, (attempt) => joinTargetPath(shell, root, pasteBatchName(now, attempt)))
  const names = uniqueNames(uploads.map((upload) => safeAttachmentName(upload.name)))
  const entries = uploads.map((upload, index) => ({ path: joinTargetPath(shell, directory, names[index]!), data: upload.data }))
  await writePasteFiles(req, joinTargetPath(shell, root, '.gitignore'), entries)
  return entries.map((entry) => entry.path)
}

/**
 * 把附件转换成目标机上的路径，顺序与输入一致。目录只在本机目标可用，远程时跳过并计入 skipped。
 */
export async function prepareTerminalAttachments(
  targetId: string,
  info: Pick<TermInfo, 'cwd' | 'backend'>,
  sources: TerminalAttachmentSource[],
): Promise<{ paths: string[]; skipped: string[]; pasted: boolean[]; sourceIndices: number[] }> {
  const local = targetId === LOCAL_TARGET
  // pasted 标记剪贴板截图、大段文本等没有原始文件的内容，附件列表据此显示为「粘贴的…」。
  const resolved: Array<{ index: number } & ({ path: string } | { upload: Upload; pasted?: boolean })> = []
  const skipped: string[] = []
  // 远程目标时剪贴板里的本机文件经 IPC 读取，提前并发发起，下面按原顺序取结果。
  const reads = new Map(local ? [] : sources.flatMap((source) => {
    if (source.kind !== 'path') return []
    const read = window.qn.readTerminalLocalFile?.(source.path)
    // 提前中止时后面的读取不再被 await，先挂空处理避免未处理的 rejection。
    read?.catch(() => undefined)
    return [[source, read] as const]
  }))
  for (const [index, source] of sources.entries()) {
    if (source.kind === 'bytes') {
      if (source.data.length * 3 / 4 > MAX_TERMINAL_ATTACHMENT_BYTES) throw tooLarge(source.name)
      resolved.push({ index, upload: { name: source.name, data: source.data }, pasted: true })
    } else if (source.kind === 'path') {
      if (local) {
        resolved.push({ index, path: source.path })
        continue
      }
      const name = source.path.split(/[\\/]/).at(-1) || source.path
      const read = await reads.get(source)
      if (!read || read.kind === 'notFile') skipped.push(name)
      else if (read.kind === 'tooLarge') throw tooLarge(name)
      else resolved.push({ index, upload: { name, data: read.data } })
    } else {
      const path = window.qn.pathForFile?.(source.file) ?? ''
      if (local && path) {
        resolved.push({ index, path })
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
      resolved.push({ index, upload: { name: source.name ?? source.file.name, data: encodeBuffer(data) } })
    }
  }
  const uploads = resolved.flatMap((item) => 'upload' in item ? [item.upload] : [])
  const uploaded = uploads.length ? await uploadBatch(targetId, info, uploads) : []
  let next = 0
  return {
    // 目录可能被跳过，同名文件也要能对应到各自的草稿标签。
    sourceIndices: resolved.map(({ index }) => index),
    paths: resolved.map((item) => 'path' in item ? item.path : uploaded[next++]!),
    skipped,
    pasted: resolved.map((item) => 'upload' in item && item.pasted === true),
  }
}
