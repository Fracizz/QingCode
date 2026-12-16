import { t } from '@qn/codex-client'
import { lazy, Suspense, useCallback, useEffect } from 'react'
import { useApp } from '../store'
import {
  closeTerminalLaunch, reportTerminalLaunchSending, TerminalLaunchSending, useTerminalLaunch, waitsForBackground,
  type TerminalLaunchRequest,
} from '../terminalLaunch'
import { Dialog, LaunchWait, Loading } from './ui'

const loadTerminalPanel = () => import('./TerminalPanel')
const TerminalPanel = lazy(async () => ({ default: (await loadTerminalPanel()).TerminalPanel }))
/** 连上电脑后稍等再预载终端页代码，避开首屏加载；首次新建或分支时不再现场加载 xterm。 */
const PRELOAD_DELAY_MS = 1500

/** 根部的全屏终端页：只响应当前电脑的请求，切换电脑后自动关闭。 */
export function TerminalLauncher() {
  const request = useTerminalLaunch((s) => s.request)
  const background = useTerminalLaunch((s) => s.background)
  const activeId = useApp((s) => s.activeId)
  const preload = useApp((s) => s.eventsConnected && !!s.agentSettings?.agentTerminals && s.agentSettings.terminalEnabled !== false)
  useEffect(() => {
    if (!preload) return
    // 预载失败时打开页面会重新加载。
    const timer = setTimeout(() => void loadTerminalPanel().catch(() => undefined), PRELOAD_DELAY_MS)
    return () => clearTimeout(timer)
  }, [preload])
  const current = request && request.desktopId === activeId ? request : null
  // 前台页与后台页放在同一个按 id 区分的列表里：转入后台时沿用同一组件实例，发送不被打断。
  const pages = current ? [...background, current] : background
  return pages.map((page) => (
    <LaunchPage key={page.id} request={page} background={page !== current}
      waiting={page === current && waitsForBackground(page, background)} />
  ))
}

function LaunchPage({ request, background, waiting }: { request: TerminalLaunchRequest; background: boolean; waiting: boolean }) {
  const { project, id } = request
  const report = useCallback((token: object, busy: boolean) => reportTerminalLaunchSending(id, token, busy), [id])
  return (
    <Dialog title={t('终端 · {name}', { name: project.name })} placement="full" className="qn-terminal-page" hideHeader
      background={background} onClose={closeTerminalLaunch}>
      <TerminalLaunchSending.Provider value={report}>
        {waiting ? <Loading text={t('正在完成上一条消息的发送…')} /> : (
          <Suspense fallback={request.launch?.newChat
            ? <LaunchWait text={t('新建等待中')} since={request.startedAt ?? Date.now()} onBack={closeTerminalLaunch} />
            : <Loading text={t('正在加载终端…')} />}>
            <TerminalPanel key={`${request.desktopId}:${project.id}:${id}`} project={project} launch={request.launch} focus={request.focus}
              background={background} startedAt={request.startedAt} onClosePage={closeTerminalLaunch} />
          </Suspense>
        )}
      </TerminalLaunchSending.Provider>
    </Dialog>
  )
}
