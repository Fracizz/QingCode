import { t } from '@qn/codex-client'
import { preventFileNavigation } from '@qn/codex-client/browser/fileNavigation'
import type { WorkbenchAccess } from '../../../shared/workbench'
import { MAX_TERMINAL_ATTACHMENT_BYTES, type TerminalClipboardPayload } from '../../../shared/terminalClipboard'
import { WorkbenchLink } from './workbenchLink'

type Session = { id: string; desktopName: string; version: string; workbench?: WorkbenchAccess }

/** 超过这段时间仍未连上才提示，短暂切换网络时不打扰。 */
const OFFLINE_NOTICE_DELAY_MS = 1500

function browserPlatform(): string {
  const value = `${navigator.platform} ${navigator.userAgent}`
  return /Mac|iPhone|iPad/i.test(value) ? 'darwin' : /Win/i.test(value) ? 'win32' : 'linux'
}

export function saveBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  // 浏览器异步读取内容，立即释放会导致下载失败。
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/** 浏览器只提供文本和图片，复制的文件要用 Ctrl+V 触发的粘贴事件或拖放取得。 */
async function readClipboardPayload(): Promise<TerminalClipboardPayload> {
  const items = await navigator.clipboard.read?.().catch((error: unknown) => {
    if (error instanceof DOMException && error.name === 'NotAllowedError') throw error
    return undefined
  })
  if (!items) {
    const text = await navigator.clipboard.readText()
    return text ? { kind: 'text', text } : { kind: 'empty' }
  }
  for (const item of items) {
    if (!item.types.includes('text/plain')) continue
    const text = await (await item.getType('text/plain')).text()
    if (text) return { kind: 'text', text }
  }
  for (const item of items) {
    const type = item.types.find((value) => value.startsWith('image/'))
    if (!type) continue
    const image = await item.getType(type)
    if (image.size > MAX_TERMINAL_ATTACHMENT_BYTES) return { kind: 'tooLarge' }
    return { kind: 'image', name: `clipboard.${type.slice('image/'.length).split('+')[0]}`, data: await readBase64(image) }
  }
  return { kind: 'empty' }
}

function showNotification(body: string, title: string | undefined, link: string | undefined, open: (link: string) => void): void {
  if (typeof Notification === 'undefined') return
  const show = () => {
    try {
      const notification = new Notification(title || 'QingCode', { body, ...(link ? { tag: link } : {}) })
      notification.onclick = () => {
        window.focus()
        if (link) open(link)
        notification.close()
      }
    } catch {
      // 移动浏览器只允许 Service Worker 发通知，这里静默。
    }
  }
  if (Notification.permission === 'granted') show()
  else if (Notification.permission === 'default') {
    void Notification.requestPermission().then((permission) => { if (permission === 'granted') show() }).catch(() => undefined)
  }
}

function connectionNotice(): (connected: boolean, busy?: boolean) => void {
  let notice: HTMLElement | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let text = ''
  return (connected, busy) => {
    text = busy ? t('当前网络不支持 WebSocket，最多同时打开 4 个工作台页面，请先关闭其他页面') : t('与电脑的连接已中断，正在重新连接…')
    if (connected) {
      if (timer) clearTimeout(timer)
      timer = null
      notice?.remove()
      notice = null
    } else if (notice) {
      notice.textContent = text
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null
        notice = document.createElement('div')
        notice.className = 'qn-web-offline'
        notice.setAttribute('role', 'status')
        notice.textContent = text
        document.body.appendChild(notice)
      }, OFFLINE_NOTICE_DELAY_MS)
    }
  }
}

/**
 * 在浏览器里提供 preload 注入的同一组能力。打开系统文件、内置浏览器、更新和防休眠只能由 Electron 提供，
 * 对应方法不注入，界面据此隐藏入口。返回的函数在界面注册好通道监听后调用；未授权时转到手机网页并返回 null。
 */
export async function installWebBridge(): Promise<(() => void) | null> {
  const response = await fetch('/web/session', { credentials: 'same-origin', cache: 'no-store' })
  const hubDeviceId = response.headers.get('X-QingCode-Hub-Device') ?? undefined
  // A denied tab must not automatically reselect its previous computer.
  const leave = () => window.location.replace(hubDeviceId ? '/web/hub/' : '/web/')
  if (response.status === 401) {
    leave()
    return null
  }
  const session = await response.json() as Session
  if (!response.ok || session.workbench !== 'ready') {
    leave()
    return null
  }

  // HTTP pages have getRandomValues but may lack the secure-context UUID API.
  if (typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6]! & 0x0f) | 0x40
      bytes[8] = (bytes[8]! & 0x3f) | 0x80
      const hex = Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    }
  }

  let port: MessagePort | null = null
  let openNotification: (link: string) => void = () => undefined
  const link = new WorkbenchLink({
    deviceId: session.id,
    onSession: () => {
      const channel = new MessageChannel()
      const next = channel.port2
      port?.close()
      port = next
      // 旧通道排队中的请求属于已结束的会话，不能发到新会话。
      next.onmessage = (event) => { if (port === next) link.send(event.data) }
      window.postMessage('qn-backend-port', window.location.origin, [channel.port1])
    },
    onMessage: (message) => port?.postMessage(message),
    onConnected: connectionNotice(),
    onDenied: leave,
  })

  window.qn = {
    web: { desktopName: session.desktopName, hubDeviceId },
    platform: browserPlatform(),
    isSmoke: false,
    smokeDone: () => undefined,
    requestPort: () => undefined,
    version: async () => session.version,
    openFile: async () => null,
    openExternalLink: async (href) => {
      // 带 noopener 时 window.open 固定返回 null，无法据此判断是否成功。
      window.open(href, '_blank', 'noopener,noreferrer')
      return true
    },
    paste: async () => {
      const text = await navigator.clipboard.readText()
      if (text && !document.execCommand('insertText', false, text)) throw new Error('paste')
    },
    readTerminalClipboard: () => navigator.clipboard.readText(),
    readTerminalClipboardPayload: readClipboardPayload,
    saveTerminalText: async (name, text) => {
      saveBlob(name, new Blob([text], { type: 'text/plain;charset=utf-8' }))
      return true
    },
    downloadFile: async (targetId, root, path, _openAfterDownload, onProgress) => {
      const { downloadToBrowser } = await import('./webDownload')
      saveBlob(path.split('/').at(-1) || 'download', await downloadToBrowser(targetId, root, path, onProgress))
      return true
    },
    showChatNotification: (body, title, target) => showNotification(body, title, target, (value) => openNotification(value)),
    onChatNotificationClick: (listener) => { openNotification = listener },
  }
  document.title = `${session.desktopName} · QingCode`
  const icon = document.createElement('link')
  icon.rel = 'icon'
  icon.href = '/web/icon.png'
  document.head.appendChild(icon)

  preventFileNavigation(window)
  window.addEventListener('online', () => link.wake())
  document.addEventListener('visibilitychange', () => { if (!document.hidden) link.wake() })
  window.addEventListener('pagehide', () => link.close())
  // 从浏览器的往返缓存恢复时会话已经关闭，重新加载才能继续。
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload() })
  return () => {
    link.start()
    // Ctrl+W 在浏览器里会直接关闭页面，有未保存的修改时先询问。
    void import('../features/files/filesStore').then(({ useFiles }) => {
      window.addEventListener('beforeunload', (event) => {
        if (useFiles.getState().tabs.some((tab) => tab.dirty)) event.preventDefault()
      })
    })
  }
}
