// 终端粘贴附件：读取剪贴板里的文件列表、文本或图片，供渲染端把路径或上传后的路径填入终端。
// 解析逻辑不碰 Electron，便于单测；IPC 注册见 registerTerminalClipboard。
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, clipboard, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { t } from '@qn/protocol'
import { MAX_TERMINAL_ATTACHMENT_BYTES, type TerminalClipboardPayload, type TerminalLocalFile } from '../shared/terminalClipboard'

const FILE_LIST_MAX_BYTES = 256 * 1024
const MAX_EXPORT_TEXT_CHARS = 64 * 1024 * 1024

/** text/uri-list：每行一个 URL，# 开头是注释；只认 file:// 且能转成本机绝对路径的项。 */
export function filePathsFromUriList(text: string, platform: NodeJS.Platform = process.platform): string[] {
  const paths: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (!/^file:/i.test(line)) return []
    try {
      paths.push(fileURLToPath(line, { windows: platform === 'win32' }))
    } catch {
      return []
    }
  }
  return paths
}

/** Explorer 的 FileNameW：UTF-16LE、以 NUL 结尾的单个路径。 */
export function decodeFileNameW(buffer: Buffer): string | null {
  if (!buffer.byteLength || buffer.byteLength > FILE_LIST_MAX_BYTES) return null
  const text = buffer.toString('utf16le').replace(/\0[\s\S]*$/, '')
  return /^(?:[A-Za-z]:\\|\\\\[^\\]+\\)/.test(text) ? text : null
}

const XML_ENTITIES: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' }

/** Finder 的 NSFilenamesPboardType plist 列出全部复制的文件。 */
export function pathsFromFilenamesPlist(xml: string): string[] {
  return Array.from(xml.matchAll(/<string>([^<]*)<\/string>/g), (match) => match[1]!.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|apos|gt|lt|quot));/g,
    (_entity, decimal?: string, hex?: string, name?: string) => decimal
      ? String.fromCodePoint(Number(decimal))
      : hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : XML_ENTITIES[name ?? '']!,
  )).filter((path) => path.startsWith('/'))
}

type ClipboardReader = { readBuffer(format: string): Buffer }

export function readCopiedFilePaths(reader: ClipboardReader, platform: NodeJS.Platform = process.platform): string[] {
  const bounded = (format: string) => {
    try {
      const buffer = reader.readBuffer(format)
      return buffer.byteLength <= FILE_LIST_MAX_BYTES ? buffer : Buffer.alloc(0)
    } catch {
      return Buffer.alloc(0)
    }
  }
  const uriList = bounded('text/uri-list')
  if (uriList.byteLength) return filePathsFromUriList(uriList.toString('utf8'), platform)
  if (platform === 'darwin') {
    const listed = pathsFromFilenamesPlist(bounded('NSFilenamesPboardType').toString('utf8'))
    if (listed.length) return listed
    const url = bounded('public.file-url').toString('utf8').trim()
    return url ? filePathsFromUriList(url, platform) : []
  }
  if (platform === 'win32') {
    const path = decodeFileNameW(bounded('FileNameW'))
    return path ? [path] : []
  }
  return []
}

/** 剪贴板截图的文件名：本地时间到毫秒，避免同批次重名。 */
export function clipboardImageName(now: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `clipboard-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}.png`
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

  ipcMain.handle('terminal:readClipboardPayload', (event): TerminalClipboardPayload => {
    trusted(event, true)
    const paths = readCopiedFilePaths(clipboard)
    granted = new Set(paths)
    if (paths.length) return { kind: 'files', paths }
    const text = clipboard.readText()
    if (text) return { kind: 'text', text }
    const image = clipboard.readImage()
    if (image.isEmpty()) return { kind: 'empty' }
    const png = image.toPNG()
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
