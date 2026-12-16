import { promises as fsp } from 'node:fs'
import { basename, join } from 'node:path'
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { t } from '@qn/protocol'
import { MAX_CONFIG_FILE_BYTES, type PickedConfigFile } from '../shared/configTransfer'

/** 「设置 → 导入与导出」的文件读写。路径只来自系统对话框，渲染进程不能指定任意路径。 */
export function registerConfigFile(window: () => BrowserWindow | null): void {
  const trusted = (event: IpcMainInvokeEvent): BrowserWindow => {
    const win = window()
    const frame = event.senderFrame
    if (!win || !frame || event.sender !== win.webContents || frame !== win.webContents.mainFrame) {
      throw new Error('Invalid config file request')
    }
    return win
  }
  const filters = () => [{ name: t('QingCode 配置文件'), extensions: ['json'] }]

  ipcMain.handle('config:saveFile', async (event, name: unknown, text: unknown): Promise<boolean> => {
    const win = trusted(event)
    if (typeof name !== 'string' || !/^[\w.-]{1,120}\.json$/.test(name) ||
      typeof text !== 'string' || Buffer.byteLength(text) > MAX_CONFIG_FILE_BYTES) throw new Error('Invalid config file request')
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: t('导出配置'),
      defaultPath: join(app.getPath('documents'), name),
      filters: filters(),
    })
    if (canceled || !filePath) return false
    // 文件列出主机地址与项目路径，POSIX 上只允许当前用户读取。
    await fsp.writeFile(filePath, text, { encoding: 'utf8', mode: 0o600 })
    return true
  })

  ipcMain.handle('config:openFile', async (event): Promise<PickedConfigFile | null> => {
    const { canceled, filePaths: [path] } = await dialog.showOpenDialog(trusted(event), {
      title: t('选择配置文件'),
      properties: ['openFile'],
      filters: filters(),
    })
    if (canceled || !path) return null
    const { size } = await fsp.stat(path)
    if (size > MAX_CONFIG_FILE_BYTES) return { name: basename(path), tooLarge: true }
    return { name: basename(path), text: await fsp.readFile(path, 'utf8') }
  })
}
