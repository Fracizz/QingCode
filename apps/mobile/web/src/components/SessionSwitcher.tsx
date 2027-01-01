import { HubPortalMenu } from './HubPortalMenu'
import { sortProjectsByRecency, t } from '@qn/codex-client'
import { X } from 'lucide-react'
import { useId, useMemo, useRef, useState } from 'react'
import { useVisibleWorkspaceThreads } from '../agentTerminals'
import { isAgentKind } from '../agents'
import { useDisplayTargets } from '../devices'
import { useThreadFilterChoice, useThreadFilters, type ThreadFilter } from '../threadFilter'
import { draftKey } from '../state'
import { pendingConversation, useApp, type AppState } from '../store'
import { sendKey } from '../store/chatState'
import type { Project, Target } from '../types'
import {
  applyGroupOrder, excludeDisabledTargets, filterWorkspaceTargets, groupWorkspaceThreads, localDraftThread, openWorkspaceThread, pinnedFirst, stickyGroupOrder, toggleProjectCollapse,
  useWorkspace, useWorkspacePreferences, workspaceGroupKey, workspaceProjectKey, workspaceThreadKey,
  type WorkspaceThread,
} from '../workspace'
import { ThreadContentResults, ThreadFilterButton, threadFilterEmpty, threadFilterLabel, useSearchTargets } from './ThreadSearch'
import { SearchField } from './SearchField'
import { MachineSwitcher } from './AccountMachines'
import { ProjectSourceTag } from './WorkspaceHome'
import { ProjectThreadCount, useProjectRunning, WorkspaceThreadList } from './WorkspaceThreadList'
import { NewSessionButton } from './NewSessionButton'
import { Button, Dialog, DialogHost } from './ui'

const emptyThreads: WorkspaceThread[] = []

export function SessionSwitcher({ sidebar, onClose }: { sidebar: boolean; onClose: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  const activeId = useApp((s) => s.activeId)
  const targetId = useApp((s) => s.selectedTargetId)
  const projectId = useApp((s) => s.selectedProjectId)
  const threadId = useApp((s) => s.selectedThreadId)
  const localDraftId = useApp((s) => s.selectedLocalDraftId)
  const localDrafts = useApp((s) => s.localDrafts)
  const agent = useApp((s) => s.selectedAgent)
  const currentThreads = useApp((s) => s.threads)
  const currentProjects = useApp((s) => s.projects)
  const targets = useDisplayTargets()
  const searchTargets = useSearchTargets()
  const draftKeys = useApp((s) => s.draftKeys)
  const fingerprint = useApp((s) => s.connections.find((connection) => connection.id === s.activeId)?.fp)
  const recentThreads = useWorkspace((s) => activeId ? s.threads[activeId] : undefined) ?? emptyThreads
  const allProjects = useWorkspace((s) => activeId ? s.projects[activeId]?.items : undefined)
  const preferences = useWorkspacePreferences()
  const appliedRecency = useWorkspace((s) => activeId && s.sortByRecentUpdate[activeId] ? s.recentProjectRecency[activeId] : undefined)
  const [scope, setScope] = useState<'project' | 'all'>('all')
  const [query, setQuery] = useState('')
  const [content, setContent] = useState(false)
  const contentEnabled = searchTargets.some((target) => target.supported)
  const searchingContent = contentEnabled && content
  const searching = query.trim().length > 0
  const showResults = searchingContent && searching && !!activeId
  const filter = useThreadFilterChoice((s) => s.desktopId === activeId ? s.filter : null)
  const selectFilter = (value: ThreadFilter | null) => useThreadFilterChoice.setState({ desktopId: activeId, filter: value })
  const narrowed = searching || !!filter
  const selectedId = localDraftId ? `draft:${localDraftId}` : threadId
  const selectedKey = selectedId && targetId && projectId ? workspaceThreadKey({ id: selectedId, targetId, projectId, agent }) : undefined
  const selection = useApp(pendingConversation)
  const pendingOpen = useRef<{ task: Promise<boolean>; address: AppState['openingThread'] } | null>(null)
  const desktopDrafts = useMemo(() => Object.values(localDrafts)
    .filter((draft) => draft.desktopId === activeId && draft.fp === fingerprint), [localDrafts, activeId, fingerprint])
  const projectsByKey = useMemo(() => new Map(excludeDisabledTargets(filterWorkspaceTargets([...(allProjects ?? []), ...currentProjects], targets), targets)
    .map((project) => [workspaceProjectKey(project), project])), [allProjects, currentProjects, targets])
  const currentProject = excludeDisabledTargets(filterWorkspaceTargets(currentProjects, targets), targets)
    .find((project) => project.id === projectId && project.targetId === targetId)
  const { threads, projects } = useMemo(() => {
    const cached = new Map(recentThreads.map((thread) => [workspaceThreadKey(thread), thread]))
    if (targetId && projectId) {
      for (const thread of currentThreads) {
        const item = { ...thread, targetId, projectId }
        const key = workspaceThreadKey(item)
        cached.set(key, { ...cached.get(key), ...item })
      }
    }
    const editedDrafts = new Set(draftKeys)
    const groupProjects = new Map(projectsByKey)
    for (const key of editedDrafts) {
      if (!activeId || !fingerprint || !key.startsWith(`[${JSON.stringify(activeId)},`)) continue
      let address: unknown
      try { address = JSON.parse(key) } catch { continue }
      if (!Array.isArray(address)) continue
      const [, draftTarget, draftProject, draftAgent, id, fp] = address
      if (fp !== fingerprint || typeof draftTarget !== 'string' || typeof draftProject !== 'string' || !isAgentKind(draftAgent) ||
        typeof id !== 'string' || !id || id.startsWith('draft:')) continue
      const project = projectsByKey.get(workspaceProjectKey({ targetId: draftTarget, id: draftProject }))
      if (!project) continue
      const thread = { id, targetId: draftTarget, projectId: draftProject, agent: draftAgent,
        title: t('草稿'), preview: '', cwd: project.path, updatedAt: 0 }
      const threadKey = workspaceThreadKey(thread)
      if (!cached.has(threadKey)) cached.set(threadKey, thread)
    }
    // 发送后输入框会清空，待发正文仍通过本机草稿记录找回。
    for (const draft of desktopDrafts) {
      const { desktopId, fp, agent, project, pending } = draft
      const id = `draft:${draft.id}`
      if (!pending && !editedDrafts.has(draftKey(desktopId, project.targetId, project.id, agent, id, fp))) continue
      const thread = localDraftThread(draft)
      cached.set(workspaceThreadKey(thread), thread)
      const projectKey = workspaceProjectKey(project)
      if (!groupProjects.has(projectKey)) groupProjects.set(projectKey, project)
    }
    return { threads: [...cached.values()], projects: excludeDisabledTargets(filterWorkspaceTargets([...groupProjects.values()], targets), targets) }
  }, [recentThreads, currentThreads, targetId, projectId, projectsByKey, activeId, draftKeys, fingerprint, desktopDrafts, targets])
  const visible = useVisibleWorkspaceThreads(threads, projects, true)
  const candidates = useMemo(() => {
    const keys = new Set(projects.map(workspaceProjectKey))
    return visible.filter((thread) => (scope === 'all' || (thread.targetId === targetId && thread.projectId === projectId))
      && keys.has(workspaceProjectKey({ targetId: thread.targetId, id: thread.projectId })))
  }, [scope, visible, projects, targetId, projectId])
  const { filterOf } = useThreadFilters(filter && !showResults ? activeId : null, candidates)
  const groups = useMemo(() => {
    if (showResults) return []
    const grouped = groupWorkspaceThreads(filter ? candidates.filter((thread) => filterOf(thread) === filter) : candidates,
      projects, query, preferences)
    const order = stickyGroupOrder(grouped.map(workspaceGroupKey), preferences?.groupOrder ?? [])
    const manual = applyGroupOrder(grouped, pinnedFirst(order, preferences?.pinnedProjects, (key) => key))
    return appliedRecency ? sortProjectsByRecency(manual, appliedRecency, preferences?.pinnedProjects ?? [], workspaceGroupKey) : manual
  }, [showResults, candidates, filter, filterOf, projects, query, preferences, appliedRecency])

  function close() {
    const state = useApp.getState()
    const pending = pendingOpen.current?.address
    // 等待电脑设置后会换成新的地址对象，按对话比较。
    if (pendingConversation(state) || (state.openingThread && pending && sendKey(state.openingThread) === sendKey(pending))) {
      state.cancelPendingNavigation()
    }
    pendingOpen.current = null
    if (!sidebar) onClose()
  }

  async function selectThread(thread: WorkspaceThread, project: Project) {
    // 同一对话的正文命中由阅读区直接定位，避免重开当前会话。
    if (workspaceThreadKey(thread) === selectedKey) {
      close()
      return true
    }
    const task = openWorkspaceThread(thread, project)
    pendingOpen.current = { task, address: useApp.getState().openingThread }
    const opened = await task
    if (pendingOpen.current?.task !== task) return false
    pendingOpen.current = null
    // 打开失败的原因由全局悬浮提示展示。
    if (opened && !sidebar) onClose()
    return opened
  }

  const newSession = (iconOnly: boolean) => (
    <NewSessionButton project={scope === 'project' ? currentProject : undefined}
      projects={[...projectsByKey.values()]} iconOnly={iconOnly}
      className={iconOnly ? 'qn-header-icon qn-header-island' : 'qn-switcher-new'} onCreated={onClose} />
  )
  const sessions = (
    <>
      <SearchField label={searchingContent ? t('搜索对话正文') : t('搜索对话标题')}
        placeholder={contentEnabled ? t('搜索对话') : undefined} query={query} onChange={setQuery}
        scope={contentEnabled ? { content, onChange: setContent } : undefined} />
      {!showResults && <div className="qn-switcher-tools">
        <div className="qn-segment qn-switcher-scope" role="group" aria-label={t('对话范围')}>
          <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>{t('全部')}</button>
          <button type="button" aria-pressed={scope === 'project'} disabled={!currentProject} onClick={() => setScope('project')}>{t('本项目')}</button>
        </div>
        <ThreadFilterButton threads={candidates} selected={filter} onSelect={selectFilter} />
      </div>}
      <div className="qn-switcher-list qn-scroll">
        {showResults ? <ThreadContentResults key={activeId} desktopId={activeId} query={query.trim()}
          targets={searchTargets} projects={[...projectsByKey.values()]} threads={visible} onOpen={selectThread} /> : <>
          {filter && <button type="button" className="qn-switcher-filter qn-pressable" onClick={() => selectFilter(null)}
            aria-label={t('显示全部对话')}>
            {threadFilterLabel(filter)} · {groups.reduce((sum, group) => sum + group.threads.length, 0)}
            <X size={15} aria-hidden />
          </button>}
          {groups.length ? groups.map(({ project, threads }) => {
            const projectKey = workspaceProjectKey(project)
            const expanded = narrowed || !preferences?.collapsedProjects?.includes(projectKey)
            return <SwitcherProjectGroup key={JSON.stringify([activeId, fingerprint, projectKey])} project={project}
              target={targets.find((target) => target.id === project.targetId)} threads={threads} searching={narrowed}
              expanded={expanded} selectedKey={selection ? workspaceThreadKey(selection) : selectedKey}
              onToggle={!narrowed && activeId ? () => toggleProjectCollapse(activeId, project) : undefined}
              onOpen={(thread) => void selectThread(thread, project)} />
          }) : <p className="my-6 text-center text-sm text-qn-muted">{searching ? t('没有匹配的对话。') : filter ? threadFilterEmpty[filter] : t('还没有对话。')}</p>}
        </>}
      </div>
      <Button variant="ghost" className="qn-switcher-back" onClick={() => {
        close()
        useWorkspace.getState().setTab('sessions')
        useApp.setState({ page: 'workspace' })
      }}>{t('返回工作台')}</Button>
      <MachineSwitcher notice={false} />
      <HubPortalMenu />
    </>
  )

  return sidebar ? (
    <aside ref={setHost} id="qn-chat-session-sidebar" className="qn-session-sidebar" aria-label={t('对话列表')}>
      <div className="qn-switcher-heading">
        <h2 className="qn-title">{t('对话列表')}</h2>
        {newSession(true)}
      </div>
      <DialogHost value={host}>{sessions}</DialogHost>
    </aside>
  ) : (
    <Dialog title={t('切换对话')} onClose={close} placement="full" className="qn-session-drawer">
      {newSession(false)}
      {sessions}
    </Dialog>
  )
}

function SwitcherProjectGroup({ project, target, threads, searching, expanded, selectedKey, onToggle, onOpen }: {
  project: Project
  target?: Target
  threads: WorkspaceThread[]
  searching: boolean
  expanded: boolean
  selectedKey?: string
  onToggle?: () => void
  onOpen: (thread: WorkspaceThread) => void
}) {
  const listId = useId()
  const running = useProjectRunning(project.targetId, threads)
  return (
    <section className="qn-workspace-group">
      <div className="qn-group-heading">
        <div className="qn-group-title-text flex-1">
          <h3 className="truncate" title={project.name}>{project.name}</h3>
          <div className="qn-group-title-details"><ProjectSourceTag target={target} /></div>
        </div>
        <ProjectThreadCount name={project.name} count={threads.length} expanded={expanded} controls={listId}
          onToggle={onToggle} running={running} />
      </div>
      <div id={listId} hidden={!expanded}>
        {expanded && <WorkspaceThreadList project={project} threads={threads} searching={searching}
          selectedKey={selectedKey} onOpen={onOpen} />}
      </div>
    </section>
  )
}
