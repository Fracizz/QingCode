// 终端粘贴附件：读取剪贴板里的文件列表、文本或图片，供渲染端把路径或上传后的路径填入终端。
// 解析逻辑全在 terminalClipboardParse.ts（不 import electron），这里只做 Electron IPC 与剪贴板 I/O。
//
// Electron 45.5.0 的 clipboard 改成异步 W3C 风格：readBuffer()/readImage()/同步 readText() 已移除，
// 改为 read(): Promise<ClipboardItem[]>、readText(): Promise<string> 和 ClipboardItem.getType(mime)。
// 复制文件的路径仍可经官方入口取得：Electron 把原生剪贴板格式暴露成
// 「electron application/osclipboard;format="<原生格式名>"」伪 MIME（Windows FileNameW、
// macOS NSFilenamesPboardType / public.file-url、Linux text/uri-list / x-special/gnome-copied-files），
// 标准文件名格式为 text/uri-list。若平台/版本不再把这些格式放进 ClipboardItem.types，
// getType 取不到数据，就自然退化为文本或图片，不引入第三方库或 shell 命令。
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { app, clipboard, dialog, ipcMain, nativeImage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { t } from '@qn/protocol'
import { MAX_TERMINAL_ATTACHMENT_BYTES, type TerminalClipboardPayload, type TerminalLocalFile } from '../shared/terminalClipboard'
import {
  clipboardImageName, clipboardImageType, clipboardTypeFor, copiedFileFormats, filePathsFromFormats,
  osClipboardType, type ClipboardFormats,
} from './terminalClipboardParse'

const MAX_EXPORT_TEXT_CHARS = 64 * 1024 * 1024

type ReadItem = { readonly types: string[]; getType(type: string): Promise<unknown> }

async function readItems(): Promise<ReadItem[]> {
  try {
    // ClipboardItem 的泛型 getType 在结构类型下统一按 unknown 处理，再在 blobToBuffer 里鸭子判断。
    return (await clipboard.read()) as ReadItem[]
  } catch {
    return []
  }
}

async function blobToBuffer(value: unknown): Promise<Buffer | null> {
  if (!value || typeof value !== 'object') return null
  const arrayBuffer = (value as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer
  if (typeof arrayBuffer !== 'function') return null
  return Buffer.from(await arrayBuffer.call(value))
}

/** 依次尝试若干类型字符串，取第一个能读出 Blob 的数据；某个类型不存在时 getType 会 reject。 */
async function typeBytes(items: readonly ReadItem[], types: readonly string[]): Promise<Buffer | null> {
  for (const item of items) {
    for (const type of types) {
      try {
        const buffer = await blobToBuffer(await item.getType(type))
        if (buffer?.byteLength) return buffer
      } catch {
        // 该 ClipboardItem 没有这个类型，继续尝试下一个。
      }
    }
  }
  return null
}

async function readFileFormats(items: readonly ReadItem[], available: readonly string[]): Promise<ClipboardFormats> {
  const formats: Record<string, Buffer> = {}
  for (const format of copiedFileFormats(process.platform)) {
    const known = clipboardTypeFor(available, format)
    // 标准 MIME 与 osclipboard 伪 MIME 都试一遍：types 里枚举不到时仍有机会读到原生格式，
    // 且某个 text/uri-list 不是文件列表时纯解析会继续看下一个逻辑格式。
    const candidates = [...new Set([...(known ? [known] : []), format, osClipboardType(format)])]
    const buffer = await typeBytes(items, candidates)
    if (buffer) formats[format] = buffer
  }
  return formats
}

async function readPng(items: readonly ReadItem[], available: readonly string[]): Promise<Buffer | null> {
  const type = clipboardImageType(available)
  if (!type) return null
  const buffer = await typeBytes(items, [type])
  if (!buffer) return null
  if (type === 'image/png') return buffer
  // 其它 image/* 用 Electron 官方 NativeImage 解码后转 PNG。
  const image = nativeImage.createFromBuffer(buffer)
  return image.isEmpty() ? null : image.toPNG()
}

export function registerTerminalClipboard(window: () => BrowserWindow | null): void {
  // 只有刚从剪贴板读出的本机文件可以再读内容上传，渲染端不能借此读取任意路径。
  let granted = new Set<string>()
  const trusted = (event: IpcMainInvokeEvent, requireFocus: boolean) => {
    const win = window()
    const frame = event.senderFrame
    if (!win || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame || (requireFocus && !win.isFocused())) {
      throw new Error('Invalid terminal clipboard request')
    }
    return win
  }

  ipcMain.handle('terminal:readClipboardPayload', async (event): Promise<TerminalClipboardPayload> => {
    trusted(event, true)
    const items = await readItems()
    const available = items.flatMap((item) => item.types)
    // 复制的文件路径优先；每次读取都重置授权，避免上一次的路径被复用。
    const formats = await readFileFormats(items, available)
    const paths = filePathsFromFormats(formats, process.platform)
    granted = new Set(paths)
    if (paths.length) return { kind: 'files', paths }
    const text = await clipboard.readText().catch(() => '')
    if (text) return { kind: 'text', text }
    const png = await readPng(items, available)
    if (!png) return { kind: 'empty' }
    if (png.byteLength > MAX_TERMINAL_ATTACHMENT_BYTES) return { kind: 'tooLarge' }
    return { kind: 'image', name: clipboardImageName(new Date()), data: png.toString('base64') }
  })

  ipcMain.handle('terminal:readLocalFile', async (event, path: unknown): Promise<TerminalLocalFile> => {
    trusted(event, false)
    if (typeof path !== 'string' || !granted.has(path)) throw new Error('Invalid terminal attachment request')
    const stat = await fsp.stat(path)
    if (!stat.isFile()) return { kind: 'notFile' }
    if (stat.size > MAX_TERMINAL_ATTACHMENT_BYTES) return { kind: 'tooLarge' }
    return { kind: 'file', data: (await fsp.readFile(path)).toString('base64') }
  })

  ipcMain.handle('terminal:saveText', async (event, name: unknown, text: unknown) => {
    const win = trusted(event, false)
    if (typeof name !== 'string' || typeof text !== 'string' || text.length > MAX_EXPORT_TEXT_CHARS ||
      !/^[^\\/:*?"<>|\x00-\x1f]{1,120}$/.test(name)) throw new Error('Invalid terminal export request')
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: t('导出终端内容'),
      defaultPath: join(app.getPath('downloads'), name),
      filters: [{ name: t('文本文件'), extensions: ['txt'] }],
    })
    if (canceled || !filePath) return false
    await fsp.writeFile(filePath, text, 'utf8')
    return true
  })
}
