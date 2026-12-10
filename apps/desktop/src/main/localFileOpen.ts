import { promises as fsp } from 'node:fs'
import { isAbsolute } from 'node:path'
import { ipcMain, shell, type BrowserWindow } from 'electron'
import { isExecutableLocalPath, type LocalFileOpenResult } from '../shared/localFileOpen'

const MAX_PATH_LENGTH = 4096

/**
 * 终端文件链接的「用默认程序打开」与「在文件管理器中显示」，只用于本机目标。
 * 只接受主窗口主框架、窗口处于前台时（用户刚点击）的请求，且路径须是已存在的本机绝对路径。
 */
export function registerLocalFileOpen(window: () => BrowserWindow | null): void {
  ipcMain.handle('file:openLocal', async (event, path: unknown, mode: unknown): Promise<LocalFileOpenResult> => {
    const win = window()
    const frame = event.senderFrame
    if (!win || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame || !win.isFocused() ||
      typeof path !== 'string' || !path || path.length > MAX_PATH_LENGTH || path.includes('\0') || !isAbsolute(path) ||
      (mode !== 'open' && mode !== 'reveal')) return 'failed'
    const stat = await fsp.stat(path).catch(() => null)
    if (!stat) return 'failed'
    if (mode === 'reveal') {
      shell.showItemInFolder(path)
      return 'revealed'
    }
    // 可执行文件（含 POSIX 上带执行位的文件）不直接运行，改为在文件管理器中选中。
    if (!stat.isFile() || isExecutableLocalPath(path) || (process.platform !== 'win32' && (stat.mode & 0o111) !== 0)) {
      shell.showItemInFolder(path)
      return 'revealed'
    }
    const error = await shell.openPath(path).catch(() => 'failed')
    return error ? 'failed' : 'opened'
  })
}
