import { parseAccountInvite, t } from '@qn/codex-client'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { TerminalLauncher } from './components/TerminalLauncher'
import { startAccount } from './account'
import { offerAccountInvite } from './accountState'
import { startBrowserBack } from './browserBack'
import { browserBuild } from './browserGateway'
import { useConnectionWarning } from './calmWarning'
import { callDevice } from './client'
import { AccountInviteDialog } from './components/AccountMachines'
import { AndroidShareTarget } from './components/AndroidShareTarget'
import { AppUpdateDialog } from './components/AppUpdateDialog'
import { ConnectionFormPage, ConnectionsPage } from './components/ConnectionPages'
import { InkBloom } from './components/InkBloom'
import { CredentialDialog, DirectoryDialog } from './components/Dialogs'
import { Toaster } from './components/Toaster'
import { WorkspaceHome, WorkspaceNav } from './components/WorkspaceHome'
import { Loading, Note } from './components/ui'
import { takeHubTab } from './hubComputers'
import { parsePairingLink } from './link'
import { useMobileAppearance } from './mobilePreferences'
import { startNotificationNavigation } from './notificationNavigation'
import { getWindowNativePort, inLaunchSafeMode } from './native'
import { pendingConversation, useApp } from './store'
import { OpeningConversation } from './components/OpeningConversation'
import { closeTopSheet, startWorkspaceObserver, useWorkspace } from './workspace'

const loadChatPage = () => import('./components/ChatPage').then(({ ChatPage }) => ({ default: ChatPage }))
const ChatPage = lazy(loadChatPage)
const FileViewer = lazy(() => import('./components/FileViewer').then(({ FileViewer }) => ({ default: FileViewer })))
const ProjectsPage = lazy(() => import('./components/ProjectsPage').then(({ ProjectsPage }) => ({ default: ProjectsPage })))
const TargetsPage = lazy(() => import('./components/TargetsPage').then(({ TargetsPage }) => ({ default: TargetsPage })))
const loadThreadsPage = () => import('./components/ThreadsPage').then(({ ThreadsPage }) => ({ default: ThreadsPage }))
const ThreadsPage = lazy(loadThreadsPage)
const UsageHome = lazy(() => import('./components/UsagePage').then(({ UsageHome }) => ({ default: UsageHome })))

const PAGE_DEPTH: Record<string, number> = { workspace: 0, connections: 0, form: 1, targets: 1, projects: 2, threads: 3, chat: 4 }
type PageMotion = 'none' | 'forward' | 'back' | 'tab'

function pageMotion(from: string, to: string): PageMotion {
  const [fromPage] = from.split(':')
  const [toPage] = to.split(':')
  if (fromPage === 'workspace' && toPage === 'workspace') return 'tab'
  return (PAGE_DEPTH[toPage!] ?? 0) >= (PAGE_DEPTH[fromPage!] ?? 0) ? 'forward' : 'back'
}

declare global {
  interface Window {
    __qnPairLink?: (value: string) => boolean
  }
}

export function App() {
  const currentPage = useApp((s) => s.page)
  const unanimatedNavigation = useApp((s) => s.unanimatedNavigation)
  const booting = useApp((s) => s.booting)
  const savingPair = useApp((s) => s.form?.saving)
  const paired = useApp((s) => s.connections.length > 0)
  const activeId = useApp((s) => s.activeId)
  const needsRepair = useApp((s) => s.activeId ? Boolean(s.needsRepair[s.activeId]) : false)
  const init = useApp((s) => s.init)
  const tab = useWorkspace((s) => s.tab)
  const pageRef = useRef<HTMLDivElement>(null)
  const [pairLink, setPairLink] = useState<string | null>(null)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const fileViewerOpen = useApp((s) => s.viewer !== null)
  const versionWarning = useApp((s) => s.activeId ? s.connectionVersionErrors[s.activeId] : undefined)
  useEffect(() => {
    // 网页打开工作台后即加载对话页面，避免离线点开缓存时还要下载代码。
    if (browserBuild && eventsConnected && activeId) void Promise.allSettled([loadChatPage(), loadThreadsPage()])
  }, [eventsConnected, activeId])
  const offlineWarning = useConnectionWarning()
  const connectionWarning = versionWarning ?? offlineWarning

  useEffect(() => {
    const stopObserving = startWorkspaceObserver()
    const dispose = init()
    const stopAccount = browserBuild ? undefined : startAccount()
    const goBack = () => closeTopSheet() || useApp.getState().goBack()
    window.__qnBack = goBack
    const stopBrowserBack = browserBuild ? startBrowserBack(goBack) : undefined
    return () => {
      stopBrowserBack?.()
      stopAccount?.()
      stopObserving()
      dispose()
      if (window.__qnBack === goBack) delete window.__qnBack
    }
  }, [init])

  useEffect(startNotificationNavigation, [])

  useEffect(() => {
    if (!getWindowNativePort()) return
    let disposed = false
    const receive = (link: string) => {
      if (disposed) return false
      if (parseAccountInvite(link)) {
        closeTopSheet()
        offerAccountInvite(link)
        return true
      }
      if (!parsePairingLink(link)) return false
      setPairLink(link)
      return true
    }
    window.__qnPairLink = receive
    void callDevice<string | null>('pair.pending', {}).then((link) => {
      if (link) receive(link)
    }).catch(() => undefined)
    return () => {
      disposed = true
      if (window.__qnPairLink === receive) delete window.__qnPairLink
    }
  }, [])

  useEffect(() => {
    if (booting || !pairLink) return
    if (savingPair) return
    closeTopSheet()
    const state = useApp.getState()
    if (state.form?.mode !== 'repair') state.openAddForm()
    useApp.getState().setFormPaste(pairLink)
    useApp.getState().parsePaste()
    setPairLink(null)
  }, [booting, pairLink, savingPair])

  useEffect(() => {
    // 从顶部切换设备时保留当前列表，从连接页进入仍默认显示会话。
    if (useWorkspace.getState().deviceRefresh?.desktopId === activeId) return
    // Switching computers on the Hub website reloads the page, so the list comes from before the reload.
    const tab = browserBuild && activeId ? takeHubTab() : null
    useWorkspace.setState({ tab: tab === 'projects' || tab === 'usage' ? tab : 'sessions' })
  }, [activeId])

  const browserLogin = browserBuild && (!paired || needsRepair)
  const selection = useApp(pendingConversation)
  const page = browserLogin ? 'connections' : selection ? 'chat' : currentPage
  useMobileAppearance(page !== 'chat')
  const workspace = paired && page === 'workspace'
  const showConnections = page === 'connections' || (workspace && tab === 'connections')
  const showWorkspaceNav = !browserLogin && (workspace || (page === 'connections' && paired && activeId !== null))
  const pageKey = showWorkspaceNav ? `workspace:${workspace ? tab : 'connections'}` : page
  // 冷启动恢复工作台或会话时由进场页完成转场，手动导航才播放页面动画。
  const [nav, setNav] = useState<{ key: string; motion: PageMotion; unanimatedNavigation: number }>(
    { key: pageKey, motion: 'none', unanimatedNavigation },
  )
  if (nav.key !== pageKey || nav.unanimatedNavigation !== unanimatedNavigation) {
    const motion = nav.key !== pageKey && nav.unanimatedNavigation === unanimatedNavigation ? pageMotion(nav.key, pageKey) : 'none'
    setNav({ key: pageKey, motion, unanimatedNavigation })
  }

  // Banners push the page down, so floating toasts start from the page's own top edge.
  useLayoutEffect(() => {
    const element = pageRef.current
    const app = element?.parentElement
    if (!element || !app) return
    const update = () => app.style.setProperty('--qn-page-top', `${element.offsetTop}px`)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [pageKey])

  return (
    <div className="qn-app" data-grouped={page !== 'chat' || undefined}>
      {/* 背景挂在页面外层，页面切换动画不会带着它一起滑动。 */}
      {showConnections && <InkBloom />}
      {!booting && inLaunchSafeMode() && page !== 'chat' && (
        <div className="qn-app-banner shrink-0 px-3" role="status">
          <Note message={t('连续两次启动未完成，已在安全模式下打开工作台。')} tone="warn" actionLabel={t('照常打开')}
            onAction={() => void callDevice('launch.openNormally').catch(() => undefined)} />
        </div>
      )}
      {connectionWarning && page !== 'form' && (
        <div className="qn-app-banner shrink-0 px-3" role="status">
          <Note message={connectionWarning} tone={versionWarning ? 'error' : 'warn'} actionLabel={t('立即重连')}
            onAction={() => void useApp.getState().retryRecovery()} />
        </div>
      )}
      <div key={pageKey} ref={pageRef} className={page === 'chat' ? 'qn-page' : 'qn-page qn-grouped'} data-motion={nav.key === pageKey ? nav.motion : 'none'}>
        <Suspense fallback={selection && !browserLogin ? <OpeningConversation selection={selection} /> : <div className="qn-body"><Loading /></div>}>
          {showConnections && <ConnectionsPage />}
          {workspace && !showConnections && (tab === 'usage' ? <UsageHome /> : <WorkspaceHome />)}
          {page === 'form' && <ConnectionFormPage />}
          {page === 'targets' && <TargetsPage />}
          {page === 'projects' && <ProjectsPage />}
          {page === 'threads' && <ThreadsPage />}
          {page === 'chat' && <ChatPage />}
        </Suspense>
      </div>
      {showWorkspaceNav && <WorkspaceNav onScrollTop={() => pageRef.current?.querySelector('main.qn-scroll')?.scrollTo({ top: 0 })} />}
      {!browserLogin && <>
        <CredentialDialog />
        <DirectoryDialog />
        {fileViewerOpen && <Suspense fallback={null}><FileViewer /></Suspense>}
      </>}
      <TerminalLauncher />
      <AndroidShareTarget />
      <Toaster />
      {!booting && <AccountInviteDialog />}
      <AppUpdateDialog ready={!booting} />
    </div>
  )
}
