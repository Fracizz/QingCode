import { isWebLink, t } from '@qn/codex-client'
import { closeSettings } from '../features/settings/dialogState'
import { terminalScope, useTerminalDock } from '../features/terminal/dockState'
import { openBrowserPreview, type BrowserPreviewContext } from '../store/browserPreview'
import { useCodex } from '../store/codex'
import { call, on, onBackendRestart } from './backend'

const loopback: Readonly<Record<string, 'localhost' | '127.0.0.1' | '::1'>> = {
  localhost: 'localhost',
  '127.0.0.1': '127.0.0.1',
  '[::1]': '::1',
}

export function openBrowserPreviewLink(href: string, source?: BrowserPreviewContext | null): boolean {
  if (!window.qn?.browserPreview || !isWebLink(href)) return false
  const { currentTargetId, currentCwd } = useCodex.getState()
  const terminal = useTerminalDock.getState()
  const scope = terminalScope(currentTargetId, currentCwd)
  if (terminal.open && terminal.preferences[scope]?.expanded) terminal.remember(scope, { expanded: false })
  closeSettings()
  openBrowserPreview(currentTargetId, currentCwd, href, source)
  return true
}

export async function resolveSshPreviewUrl(targetId: string, address: string) {
  const url = new URL(address)
  const host = loopback[url.hostname]
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return { url: address }

  const forward = await call('browserPreview.forward', {
    targetId, host, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
  }).catch(() => {
    throw new Error(t('无法建立 SSH 网页转发，请检查目标连接及开发服务端口。'))
  })
  url.hostname = '127.0.0.1'
  url.port = String(forward.port)
  return {
    url: url.href,
    restrictOrigin: true,
    release: () => call('browserPreview.release', { id: forward.id }),
    onClosed: (listener: () => void) => {
      const stopClose = on('browserPreview.closed', ({ id }) => {
        if (id === forward.id) listener()
      })
      const stopRestart = onBackendRestart(listener)
      return () => {
        stopClose()
        stopRestart()
      }
    },
  }
}
