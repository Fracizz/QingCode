import { BrowserWindow, session, type utilityProcess } from 'electron'
import { previewAddress, type PreviewInput } from '@qn/protocol'
import type { ViewCommand } from '../backend/mobile/previewView'

const width = 390
const height = 780

/** 网页端既不能建立本机 TCP 监听，也不能让开发页面脚本共享网关 Cookie。仅传画面和有限的输入。 */
export function registerMobilePreview(child: ReturnType<typeof utilityProcess.fork>): void {
  const windows = new Map<string, BrowserWindow>()
  const close = (id: string) => {
    const win = windows.get(id)
    windows.delete(id)
    if (win && !win.isDestroyed()) win.destroy()
  }
  child.once('exit', () => { for (const id of windows.keys()) close(id) })
  const run = async (id: string, command: ViewCommand): Promise<string> => {
    if (command.action === 'close') {
      close(id)
      return ''
    }
    if (command.action === 'open') {
      const url = previewAddress(command.url)
      if (!url || !/^[a-f0-9]{64}$/.test(command.scope)) throw new Error('Invalid preview')
      const partition = session.fromPartition('persist:qn-mobile-preview-' + command.scope)
      partition.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
      partition.setPermissionCheckHandler(() => false)
      const win = new BrowserWindow({ width, height, frame: false, show: false, useContentSize: true, skipTaskbar: true,
        webPreferences: { session: partition, offscreen: true, sandbox: true, nodeIntegration: false,
          contextIsolation: true, disableDialogs: true, backgroundThrottling: false } })
      windows.set(id, win)
      win.setContentSize(width, height)
      const contents = win.webContents
      const rejectDownload = (e: Electron.Event) => e.preventDefault()
      partition.on('will-download', rejectDownload)
      win.once('closed', () => {
        partition.off('will-download', rejectDownload)
        windows.delete(id)
      })
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.setFrameRate(5)
      contents.setAudioMuted(true)
      contents.on('will-frame-navigate', (event) => {
        if (previewAddress(event.url)?.origin !== url.origin) event.preventDefault()
      })
      contents.on('will-redirect', (event) => {
        if (previewAddress(event.url)?.origin !== url.origin) event.preventDefault()
      })
      await contents.loadURL(url.href)
      return ''
    }
    const win = windows.get(id)
    if (!win || win.isDestroyed()) throw new Error('Closed')
    const contents = win.webContents
    if (command.input) await sendInput(contents, command.input)
    const image = await contents.capturePage(undefined, { stayHidden: true })
    return image.resize({ width }).toJPEG(80).toString('base64')
  }
  child.on('message', (message: { type?: string; id: string; key: string; command: ViewCommand }) => {
    if (message?.type !== 'preview.view') return
    const reply = (image?: string) => {
      try { child.postMessage({ type: 'preview.result', key: message.key, image }) } catch { /* 后端已退出 */ }
    }
    void run(message.id, message.command).then(reply, () => reply())
  })
}

async function sendInput(contents: Electron.WebContents, input: PreviewInput): Promise<void> {
  if (input.kind === 'reload') return contents.reload()
  if (input.kind === 'back') return contents.navigationHistory.goBack()
  if (input.kind === 'insert') return contents.insertText(input.text)
  if (input.kind === 'tap') {
    const at = { x: Math.round(input.x * (width - 1)), y: Math.round(input.y * (height - 1)) }
    contents.sendInputEvent({ type: 'mouseMove', ...at })
    contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at })
    contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at })
  } else if (input.kind === 'scroll') {
    contents.sendInputEvent({ type: 'mouseWheel', x: width / 2, y: height / 2, deltaY: input.dy, deltaX: 0 })
  } else {
    const keyCode = input.kind === 'backspace' ? 'Backspace' : 'Enter'
    contents.sendInputEvent({ type: 'keyDown', keyCode })
    contents.sendInputEvent({ type: 'keyUp', keyCode })
  }
}
