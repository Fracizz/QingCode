import { AGENT_CAPABILITIES, readConversationMarkdown, readConversationStoragePath, threadDisplayStatus, t } from '@qn/codex-client'
import { agentChatEnabled } from '@qn/protocol'
import { Check, CircleAlert, Copy, FileText, FolderGit2, GitBranch, ListTree, MessageCircleMore, MessageSquarePlus, MoreHorizontal, PanelRightOpen, Plug, RotateCw, SquarePen, SquareTerminal } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { closeBrowserPreview } from '../../store/browserPreview'
import { agentLabel, sessionKey } from '../../lib/agents'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { threadKey } from '../../lib/threads'
import { currentSideChat, currentThreads, useCodex } from '../../store/codex'
import { isOpeningChat } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi } from '../../store/ui'
import { ChatFindButton } from '../ChatFindButton'
import { LoadingIcon } from '../LoadingIcon'
import { McpStatusDialog } from '../McpStatusDialog'
import { Menu, MenuContent, MenuGroup, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tip } from '../primitives'
import { IconButton } from '../ui'
import { SessionStatusBadge } from './SessionStatusBadge'
import { useSetting } from '../../features/settings/settingsStore'
import { openAgentTerminal, startConversation } from '../../features/terminal/agentConversation'
import { useAgentTerminalLink } from '../../features/terminal/agentTerminals'
import { useTerminalDock } from '../../features/terminal/dockState'

const CHAT_WIDTH_OPTIONS = [
  { value: 'default', label: t('默认') },
  { value: 'wide', label: t('宽屏') },
] as const
const TITLE_WIDTH_CLASS = 'min-w-0 max-w-[min(50%,40rem)]'

/** 主区顶栏：所在项目、当前对话及状态，右侧提供对话操作。 */
export function MainHeader({ subagents, previewOpen = false }: {
  subagents?: ReactNode
  previewOpen?: boolean
}) {
  const projects = useProjects((s) => s.projects)
  const projectId = useProjects((s) => s.selectedId)
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const agent = useCodex((s) => s.currentAgent)
  const threadId = useCodex((s) => s.currentThreadId)
  const chatEnabled = useSetting((settings) => !!targetId && agentChatEnabled(agent, settings.agents[targetId]?.[agent]))
  const opening = useCodex((s) => !!s.openingThread)
  const mcpRpc = useCodex((s) => {
    if (!targetId || !threadId || isOpeningChat(s, { targetId, agent, threadId })) return null
    const session = s.sessions[sessionKey(targetId, agent)]
    return session?.opened && session.openedConfig?.mcpStatus ? session.rpc : null
  })
  const [mcpOpen, setMcpOpen] = useState<string | null>(null)
  const restoringMenuFocus = useRef(false)
  const actionKey = targetId && threadId ? JSON.stringify([targetId, agent, threadId]) : null
  const [copying, setCopying] = useState<string | null>(null)
  const [copyResult, setCopyResult] = useState<{ key: string; message: string; tone: 'ok' | 'warn' | 'error' } | null>(null)
  const preparingCopy = copying !== null && copying === actionKey
  const feedback = preparingCopy ? { message: t('正在准备复制…'), tone: 'progress' }
    : copyResult?.key === actionKey ? copyResult : null
  useEffect(() => {
    if (!copyResult) return
    const timer = window.setTimeout(() => setCopyResult(null), copyResult.tone === 'ok' ? 3000 : 5000)
    return () => window.clearTimeout(timer)
  }, [copyResult])
  const side = useCodex(currentSideChat)
  const sideVisible = !previewOpen && !!side?.open
  // 重启后侧聊还没接回时，本机记录的持久分支也显示展开入口。
  const savedSideBranch = useThreadPrefs((s) => !!targetId && !!threadId && AGENT_CAPABILITIES[agent].sideChatFork === 'persistent'
    && !!s.byTarget[targetId]?.sideBranches?.[threadKey(agent, threadId)])
  const sideStatus = useCodex((s) => {
    if (!side || sideVisible || side.restoring) return null
    if (side.expired) return t('侧聊已结束')
    if (!side.threadId) return null
    const threads = s.sessions[sessionKey(side.targetId, side.agent)]?.state.threads
    const status = threadDisplayStatus(threads, side.threadId)
    return status === 'input' ? t('侧聊待回答') : status === 'pending' ? t('侧聊待审批')
      : status === 'running' ? t('侧聊运行中') : null
  })
  const threads = useCodex(currentThreads)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const chatWidth = useUi((s) => s.chatWidth)
  const setChatWidth = useUi((s) => s.setChatWidth)
  const key = threadId ? threadKey(agent, threadId) : null
  const localName = useThreadPrefs((s) => targetId && key ? s.byTarget[targetId]?.names[key] : undefined)
  const project = projects.find((item) => item.id === projectId && item.targetId === targetId && item.path === cwd)
  const thread = threads.find((item) => item.id === threadId && item.agent === agent)
  const status = useCodex((s) => targetId && threadId
    ? threadDisplayStatus(s.sessions[sessionKey(targetId, agent)]?.state.threads, threadId, thread?.activity)
    : 'idle')
  const title = localName ?? thread?.title ?? (threadId ? t('未命名对话') : t('新对话'))
  const terminalLink = useAgentTerminalLink(targetId ?? '', agent, threadId ?? '')
  // 来自终端、CLI 已退出的会话没有进程占用，续接原会话即可，不必分支。
  const terminalExited = useThreadPrefs((s) => !terminalLink && targetId && key ? s.byTarget[targetId]?.terminal?.[key] === true : false)
  const listLabel = threadId ? t('在侧栏定位当前对话') : t('打开项目对话列表')

  async function copyConversation(format: 'markdown' | 'storagePath') {
    if (!targetId || !threadId || !actionKey || copying) return
    const sessionId = sessionKey(targetId, agent)
    const session = useCodex.getState().sessions[sessionId]
    const rpc = session?.opened ? session.rpc : undefined
    const view = session?.state.threads[threadId]
    const isCurrent = () => {
      const state = useCodex.getState()
      return state.currentTargetId === targetId && state.currentAgent === agent && state.currentThreadId === threadId &&
        state.sessions[sessionId]?.rpc === session?.rpc
    }
    setCopyResult(null)
    setCopying(actionKey)
    try {
      const content = format === 'storagePath'
        ? await readConversationStoragePath(rpc, threadId, agent)
        : await readConversationMarkdown({ rpc, threadId, view, title, agent: agentLabel(agent), isCurrent })
      if (!isCurrent()) return
      if (!content) {
        setCopyResult({ key: actionKey, tone: 'warn',
          message: format === 'storagePath' ? t('当前对话没有可用的存储路径') : t('当前对话没有可复制的消息') })
        return
      }
      const copied = await copyText(content)
      const success = format === 'storagePath' ? t('已复制对话存储路径') : t('已复制完整对话 Markdown')
      if (isCurrent()) setCopyResult({ key: actionKey, tone: copied ? 'ok' : 'error', message: copied ? success : t('复制失败') })
    } catch (error) {
      if (isCurrent()) setCopyResult({ key: actionKey, tone: 'error', message: friendlyError(error, t('复制失败')) })
    } finally {
      setCopying(null)
    }
  }

  // 浏览器面板占着右侧时先关掉它，已打开的侧聊随之露出。
  const showSideChat = () => {
    if (previewOpen) closeBrowserPreview()
    if (!side?.open) useCodex.getState().toggleSideChat()
  }

  // 与侧栏右键菜单一致：会话已在终端运行时转过去，否则分出新会话在终端里继续，不与对话进程同写一个会话。
  const continueInTerminal = () => {
    if (!targetId || !cwd || !threadId) return
    if (terminalLink) useTerminalDock.getState().focus({ targetId, cwd, termId: terminalLink.termId })
    else openAgentTerminal(targetId, cwd, terminalExited ? { kind: agent, from: threadId } : { kind: agent, from: threadId, fork: true }, title)
  }

  // 标题与定位按钮共用：展开项目并在侧栏滚动到当前对话。
  const revealInSidebar = () => {
    if (!project) return
    useProjects.getState().setExpanded(project, true)
    useUi.getState().revealThreadList({ targetId: project.targetId, projectId: project.id, threadKey: key })
  }

  return (
    <div className="qn-toolbar relative flex h-11 shrink-0 items-center gap-2 px-4 text-ui-md @max-[28rem]:gap-1 @max-[28rem]:px-2">
      {project && (
        <span className="flex max-w-[min(25%,16rem)] shrink-0 items-center gap-1 text-ui text-qn-muted" data-qn-tip={`${project.name}\n${project.path}`}>
          <FolderGit2 size={13} className="shrink-0" aria-hidden />
          <span className="truncate @max-[32rem]:sr-only">{project.name}</span>
        </span>
      )}
      {project ? (
        <button
          type="button"
          aria-label={t('{label}：{title}', { label: listLabel, title })}
          data-qn-tip={threadId ? `${title}\n${listLabel}` : listLabel}
          data-qn-tip-align="start"
          className={`flex ${TITLE_WIDTH_CLASS} items-center gap-2 rounded-md px-1.5 py-1 text-left font-medium text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover`}
          onClick={revealInSidebar}
        >
          {/* 草稿还没有会话可定位，标题按钮打开项目对话列表。 */}
          {!threadId && <ListTree size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />}
          <span className="truncate">{title}</span>
        </button>
      ) : (
        <>
          <MessageCircleMore size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
          <span className={`${TITLE_WIDTH_CLASS} truncate font-medium text-qn-text`} data-qn-tip={threadId ? title : undefined} data-qn-tip-align="start">
            {title}
          </span>
        </>
      )}
      {/* 空闲是常态不必标出；定位由标题按钮承担，Agent 已在输入框标明，顶栏不再重复。 */}
      {threadId && status !== 'idle' && <span role="status" className="shrink-0"><SessionStatusBadge status={status} /></span>}
      <div className="flex-1" />
      {subagents}
      {threadId && sideStatus && <span role="status" className="shrink-0 whitespace-nowrap text-ui-sm text-qn-muted @max-[28rem]:sr-only">{sideStatus}</span>}
      <div className="qn-toolbar qn-chat-tools flex shrink-0 items-center gap-0.5 rounded-xl bg-qn-panel p-0.5">
        {/* 侧聊可见时，从侧聊自己的顶栏收起。 */}
        {threadId && (side || savedSideBranch) && !sideVisible && (
          <IconButton
            label={t('展开侧边对话')}
            tooltipSide="bottom"
            aria-expanded={false}
            data-qn-disclosure
            onClick={showSideChat}
          >
            <PanelRightOpen size={15} aria-hidden />
          </IconButton>
        )}
        {/* 常驻在顶栏，与终端标签栏的「在对话中继续」对应，方便来回切换。 */}
        {threadId && AGENT_CAPABILITIES[agent].terminalMode && (
          <IconButton label={terminalLink ? t('转到终端') : t('在终端中继续')} tooltipSide="bottom" onClick={continueInTerminal}>
            <SquareTerminal size={15} aria-hidden />
          </IconButton>
        )}
        <ChatFindButton />
        <Menu>
          <Tip label={t('对话操作')} side="bottom" className={feedback ? 'hidden' : undefined}>
            <MenuTrigger asChild>
              <IconButton label={t('对话操作')} tooltip={false} aria-busy={preparingCopy}
                onFocus={(event) => { if (restoringMenuFocus.current) event.preventDefault() }}>
                <MoreHorizontal size={16} />
              </IconButton>
            </MenuTrigger>
          </Tip>
          <MenuContent align="end" className="qn-chat-float" onCloseAutoFocus={() => {
            // Radix 紧接着把焦点还给按钮，只跳过这次聚焦触发的提示。
            restoringMenuFocus.current = true
            queueMicrotask(() => { restoringMenuFocus.current = false })
          }}>
            <MenuItem icon={<SquarePen size={14} />} hint="Ctrl N" onSelect={() => startConversation()}>
              {t('新对话')}
            </MenuItem>
            {threadId && chatEnabled && AGENT_CAPABILITIES[agent].fork && !terminalLink && (
              <MenuItem icon={<GitBranch size={14} />} disabled={opening}
                onSelect={() => void useCodex.getState().forkThread(threadId, agent)}>
                {t('创建分支对话')}
              </MenuItem>
            )}
            {threadId && !side && <MenuItem icon={<MessageSquarePlus size={14} />} onSelect={showSideChat}>
              {t('开启侧边对话')}
            </MenuItem>}
            <MenuSeparator />
            <MenuItem icon={<RotateCw size={14} />} onSelect={() => void refreshThreads()}>
              {t('刷新对话列表')}
            </MenuItem>
            {actionKey && <MenuItem icon={<Copy size={14} />} disabled={copying !== null} onSelect={() => void copyConversation('markdown')}>
              {t('复制完整对话为 Markdown')}
            </MenuItem>}
            {actionKey && AGENT_CAPABILITIES[agent].sessionStoragePath && <MenuItem icon={<FileText size={14} />} disabled={copying !== null} onSelect={() => void copyConversation('storagePath')}>
              {t('复制对话存储路径')}
            </MenuItem>}
            {mcpRpc && actionKey && <MenuItem icon={<Plug size={14} />} onSelect={() => setMcpOpen(actionKey)}>
              {t('MCP 服务状态')}
            </MenuItem>}
            <MenuSeparator />
            <MenuGroup aria-label={t('聊天宽度')}>
              <MenuLabel>{t('聊天宽度')}</MenuLabel>
              {CHAT_WIDTH_OPTIONS.map(({ value, label }) => (
                <MenuItem
                  key={value}
                  role="menuitemradio"
                  aria-checked={chatWidth === value}
                  hint={chatWidth === value ? <Check size={14} aria-hidden /> : undefined}
                  onSelect={() => setChatWidth(value)}
                >
                  {label}
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuContent>
        </Menu>
      </div>
      {feedback && (
        <div role={feedback.tone === 'error' ? 'alert' : 'status'}
          className="qn-no-drag qn-surface-float qn-chat-float pointer-events-none absolute right-4 top-full z-20 mt-1.5 flex max-w-72 items-start gap-2 px-3 py-2 text-ui-md @max-[28rem]:right-2">
          {feedback.tone === 'progress' ? <LoadingIcon size={15} className="mt-0.5" />
            : feedback.tone === 'ok' ? <Check size={15} className="mt-0.5 shrink-0 text-qn-ok" aria-hidden />
              : <CircleAlert size={15} className={feedback.tone === 'warn' ? 'mt-0.5 shrink-0 text-qn-warn' : 'mt-0.5 shrink-0 text-qn-danger'} aria-hidden />}
          <span className="min-w-0 break-words">{feedback.message}</span>
        </div>
      )}
      {mcpRpc && targetId && threadId && actionKey === mcpOpen && <McpStatusDialog key={actionKey} targetId={targetId}
        threadId={threadId} agent={agent} rpc={mcpRpc} onClose={() => setMcpOpen(null)} />}
    </div>
  )
}
