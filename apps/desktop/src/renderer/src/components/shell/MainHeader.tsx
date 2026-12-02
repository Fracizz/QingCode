import { AGENT_CAPABILITIES, readConversationMarkdown, readConversationStoragePath, threadDisplayStatus, t } from '@qn/codex-client'
import { ArrowLeftToLine, Check, CircleAlert, Copy, FileText, FolderGit2, Globe, ListTree, MessageCircleMore, MoreHorizontal, PanelRightOpen, Plug, RotateCw, SquarePen } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { useFiles } from '../../features/files'
import { useDock } from '../../store/dock'
import { closeBrowserPreview } from '../../store/browserPreview'
import { sideChatExcerpt } from '../../lib/annotations'
import { agentLabel, sessionKey } from '../../lib/agents'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { threadKey } from '../../lib/threads'
import { currentSideChat, currentThreads, useCodex } from '../../store/codex'
import { isOpeningChat } from '../../store/codexState'
import { useProjects } from '../../store/projects'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi } from '../../store/ui'
import { AgentIcon } from '../AgentIcon'
import { LoadingIcon } from '../LoadingIcon'
import { McpStatusDialog } from '../McpStatusDialog'
import { Menu, MenuContent, MenuGroup, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tip } from '../primitives'
import { IconButton } from '../ui'
import { SessionStatusBadge } from './SessionStatusBadge'
import { DOCK_TOOLS } from './WorkspaceDock'

const CHAT_WIDTH_OPTIONS = [
  { value: 'default', label: t('默认') },
  { value: 'wide', label: t('宽屏') },
] as const

/** 主区顶栏（参考 Codex）：当前会话标题 + 所在项目，右侧会话级操作。 */
export function MainHeader({ subagents, previewOpen = false, onTogglePreview }: {
  subagents?: ReactNode
  previewOpen?: boolean
  onTogglePreview?: () => void
}) {
  const projects = useProjects((s) => s.projects)
  const projectId = useProjects((s) => s.selectedId)
  const targetId = useCodex((s) => s.currentTargetId)
  const cwd = useCodex((s) => s.currentCwd)
  const agent = useCodex((s) => s.currentAgent)
  const threadId = useCodex((s) => s.currentThreadId)
  const mcpRpc = useCodex((s) => {
    if (!targetId || !threadId || isOpeningChat(s, { targetId, agent, threadId })) return null
    const session = s.sessions[sessionKey(targetId, agent)]
    return session?.opened && session.openedConfig?.mcpStatus ? session.rpc : null
  })
  const [mcpOpen, setMcpOpen] = useState<string | null>(null)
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
  const sideStatus = useCodex((s) => {
    if (!side || side.open) return null
    if (side.expired) return t('侧聊已结束')
    if (!side.threadId) return null
    const threads = s.sessions[sessionKey(side.targetId, side.agent)]?.state.threads
    const status = threadDisplayStatus(threads, side.threadId)
    return status === 'input' ? t('侧聊待回答') : status === 'pending' ? t('侧聊待审批')
      : status === 'running' ? t('侧聊运行中') : null
  })
  const threads = useCodex(currentThreads)
  const startDraft = useCodex((s) => s.startDraft)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const dockTool = useDock((s) => s.tool)
  const filesOpen = useFiles((s) => s.open)
  const fileTabs = useFiles((s) => s.tabs.length)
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
        ? await readConversationStoragePath(rpc, threadId)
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

  // 标题与定位按钮共用：展开项目并在侧栏滚动到当前对话。
  const revealInSidebar = () => {
    if (!project) return
    useProjects.getState().setExpanded(project, true)
    useUi.getState().revealThreadList({ targetId: project.targetId, projectId: project.id, threadKey: key })
  }

  return (
    <div className="qn-toolbar relative flex h-11 shrink-0 items-center gap-2 px-4 text-ui-md @max-[28rem]:gap-1 @max-[28rem]:px-2">
      {project ? (
        <Tip label={listLabel} side="bottom" align="start">
          <button
            type="button"
            aria-label={t('{label}：{title}', { label: listLabel, title })}
            className="-ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left font-medium text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
            onClick={revealInSidebar}
          >
            {/* 有对话时定位入口移到状态徽标右侧，标题前只在无对话时提示这是项目对话列表。 */}
            {!threadId && <ListTree size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />}
            <span className="truncate">{title}</span>
          </button>
        </Tip>
      ) : (
        <>
          <MessageCircleMore size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
          <span className="min-w-0 truncate font-medium text-qn-text">{title}</span>
        </>
      )}
      {project && (
        <span className="hidden max-w-[16rem] shrink-0 items-center gap-1 truncate text-ui text-qn-dim @min-[32rem]:flex" data-qn-tip={project.path}>
          <FolderGit2 size={13} /> {project.name}
        </span>
      )}
      {threadId && <span role="status"><SessionStatusBadge status={status} /></span>}
      {project && threadId && (
        <IconButton label={listLabel} tooltipSide="bottom" size="sm" className="-ml-0.5" onClick={revealInSidebar}>
          <ArrowLeftToLine size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      <div className="flex-1" />
      {threadId && <AgentIcon agent={agent} size={13} label className="@max-[28rem]:[&>span]:hidden" />}
      {subagents}
      {threadId && sideStatus && <span role="status" className="shrink-0 whitespace-nowrap text-ui-sm text-qn-muted @max-[28rem]:sr-only">{sideStatus}</span>}
      <div className="qn-toolbar qn-chat-tools flex shrink-0 items-center gap-0.5 rounded-xl bg-qn-panel p-0.5">
        {threadId && (
          <IconButton
            label={t('侧边对话')}
            tooltipSide="bottom"
            aria-expanded={!previewOpen && !!side?.open}
            onClick={() => {
              if (previewOpen) {
                closeBrowserPreview()
                if (side?.open) return
              }
              const state = useCodex.getState()
              const view = targetId ? state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId] : undefined
              state.openSideChat(side ? undefined : sideChatExcerpt(view?.items ?? []))
            }}
          >
            <PanelRightOpen size={15} />
          </IconButton>
        )}
        {fileTabs > 0 && (
          <IconButton
            label={filesOpen && !previewOpen ? t('隐藏已打开的文件') : t('显示已打开的文件')}
            tooltipSide="bottom"
            aria-expanded={filesOpen && !previewOpen}
            onClick={() => {
              if (previewOpen) closeBrowserPreview()
              useFiles.getState().setOpen(previewOpen || !filesOpen)
            }}
          >
            <FileText size={15} />
          </IconButton>
        )}
        {onTogglePreview && (
          <IconButton id="qn-browser-preview-toggle" label={t('网页预览')} tooltipSide="bottom"
            aria-pressed={previewOpen} onClick={onTogglePreview}>
            <Globe size={15} />
          </IconButton>
        )}
        {DOCK_TOOLS.map((tool) => (
          <IconButton
            key={tool.id}
            label={t('{label}（{hint}）', { label: tool.label, hint: tool.hint })}
            tooltipSide="bottom"
            aria-pressed={!previewOpen && dockTool === tool.id}
            onClick={() => useDock.getState().toggleTool(tool.id)}
          >
            {tool.icon}
          </IconButton>
        ))}
        <Menu>
          <Tip label={t('对话操作')} side="bottom" className={feedback ? 'hidden' : undefined}>
            <MenuTrigger asChild>
              <IconButton label={t('对话操作')} tooltip={false} aria-busy={preparingCopy}>
                <MoreHorizontal size={16} />
              </IconButton>
            </MenuTrigger>
          </Tip>
          <MenuContent align="end" className="qn-chat-float">
            <MenuItem icon={<SquarePen size={14} />} hint="Ctrl N" onSelect={() => startDraft()}>
              {t('新对话')}
            </MenuItem>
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
