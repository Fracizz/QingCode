import { t } from '@qn/codex-client'
import { useMemo, useRef, useState } from 'react'
import { isAgentKind } from '../agents'
import { useApp, type AppState } from '../store'
import type { Project } from '../types'
import { groupWorkspaceThreads, openWorkspaceThread, useWorkspace, useWorkspacePreferences, visibleWorkspaceThreads, workspaceProjectKey, workspaceThreadKey, type WorkspaceThread } from '../workspace'
import { SearchField } from './SearchField'
import { ProjectOrigin } from './WorkspaceHome'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'
import { NewSessionButton } from './NewSessionButton'
import { Button, Dialog } from './ui'

const emptyThreads: WorkspaceThread[] = []

export function SessionSwitcher({ sidebar, onClose }: { sidebar: boolean; onClose: () => void }) {
  const activeId = useApp((s) => s.activeId)
  const archived = useApp((s) => s.archivedThreads)
  const targetId = useApp((s) => s.selectedTargetId)
  const projectId = useApp((s) => s.selectedProjectId)
  const threadId = useApp((s) => s.selectedThreadId)
  const agent = useApp((s) => s.selectedAgent)
  const currentThreads = useApp((s) => s.threads)
  const currentProjects = useApp((s) => s.projects)
  const targets = useApp((s) => s.targets)
  const draftKeys = useApp((s) => s.draftKeys)
  const fingerprint = useApp((s) => s.connections.find((connection) => connection.id === s.activeId)?.fp)
  const recentThreads = useWorkspace((s) => activeId ? s.threads[activeId] : undefined) ?? emptyThreads
  const allProjects = useWorkspace((s) => activeId ? s.projects[activeId]?.items : undefined)
  const preferences = useWorkspacePreferences()
  const [scope, setScope] = useState<'project' | 'all'>('all')
  const [query, setQuery] = useState('')
  const pendingOpen = useRef<{ task: Promise<boolean>; address: AppState['openingThread'] } | null>(null)
  const currentProject = currentProjects.find((project) => project.id === projectId && project.targetId === targetId)
  const projectsByKey = useMemo(() => new Map([...(allProjects ?? []), ...currentProjects]
    .map((project) => [workspaceProjectKey(project), project])), [allProjects, currentProjects])
  const groups = useMemo(() => {
    const cached = new Map(recentThreads.map((thread) => [workspaceThreadKey(thread), thread]))
    if (targetId && projectId) {
      for (const thread of currentThreads) {
        const item = { ...thread, targetId, projectId }
        const key = workspaceThreadKey(item)
        cached.set(key, { ...cached.get(key), ...item })
      }
    }
    // 新建对话填写草稿后才能从这里切回，工作台仍沿用发送后收录会话的规则。
    if (activeId && fingerprint) {
      for (const key of draftKeys) {
        if (!key.startsWith(`[${JSON.stringify(activeId)},`)) continue
        let address: unknown
        try { address = JSON.parse(key) } catch { continue }
        if (!Array.isArray(address)) continue
        const [, draftTarget, draftProject, draftAgent, id, fp] = address
        if (fp !== fingerprint || typeof draftTarget !== 'string' || typeof draftProject !== 'string'
          || !isAgentKind(draftAgent) || typeof id !== 'string' || !id) continue
        const project = projectsByKey.get(workspaceProjectKey({ targetId: draftTarget, id: draftProject }))
        if (!project) continue
        const thread = { id, targetId: draftTarget, projectId: draftProject, agent: draftAgent,
          title: t('草稿'), preview: '', cwd: project.path, updatedAt: 0 }
        const threadKey = workspaceThreadKey(thread)
        if (!cached.has(threadKey)) cached.set(threadKey, thread)
      }
    }
    const candidates = [...cached.values()].filter((thread) => scope === 'all'
      || (thread.targetId === targetId && thread.projectId === projectId))
    return groupWorkspaceThreads(visibleWorkspaceThreads(candidates, activeId, archived), [...projectsByKey.values()], query, preferences)
  }, [scope, recentThreads, currentThreads, targetId, projectId, projectsByKey, activeId, archived, draftKeys, fingerprint, query, preferences])

  function close() {
    const state = useApp.getState()
    if (state.openingThread && state.openingThread === pendingOpen.current?.address) state.cancelPendingNavigation()
    pendingOpen.current = null
    if (!sidebar) onClose()
  }

  async function selectThread(thread: WorkspaceThread, project: Project) {
    const task = openWorkspaceThread(thread, project)
    pendingOpen.current = { task, address: useApp.getState().openingThread }
    const opened = await task
    if (pendingOpen.current?.task !== task) return
    pendingOpen.current = null
    // 打开失败的原因由全局悬浮提示展示。
    if (opened && !sidebar) onClose()
  }

  const newSession = (iconOnly: boolean) => (
    <NewSessionButton project={scope === 'project' ? currentProject : undefined}
      projects={[...projectsByKey.values()]} iconOnly={iconOnly}
      className={iconOnly ? 'qn-header-icon' : 'w-full shrink-0'} onCreated={onClose} />
  )
  const sessions = (
    <>
      <SearchField label={t('搜索对话或项目')} query={query} onChange={setQuery} />
      <div className="qn-segment qn-switcher-scope" role="group" aria-label={t('对话范围')}>
        <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>{t('全部')}</button>
        <button type="button" aria-pressed={scope === 'project'} disabled={!currentProject} onClick={() => setScope('project')}>{t('本项目')}</button>
      </div>
      <div className="qn-switcher-list qn-scroll">
        {groups.length ? groups.map(({ project, threads }) => (
          <section key={workspaceProjectKey(project)} className="qn-workspace-group">
            <div className="qn-group-heading">
              <h3 className="truncate" title={project.name}>{project.name}</h3>
              <ProjectOrigin target={targets.find((target) => target.id === project.targetId)} />
            </div>
            <div className="qn-list-group">
              {threads.map((thread) => {
                const selected = thread.id === threadId && thread.agent === agent
                  && thread.targetId === targetId && thread.projectId === projectId
                return (
                  <WorkspaceThreadRow key={workspaceThreadKey(thread)} thread={thread} selected={selected}
                    onOpen={() => { if (selected) close(); else void selectThread(thread, project) }} />
                )
              })}
            </div>
          </section>
        )) : <p className="my-6 text-center text-sm text-qn-muted">{query.trim() ? t('没有匹配的对话。') : t('还没有对话。')}</p>}
      </div>
      <Button variant="ghost" className="qn-switcher-back" onClick={() => {
        close()
        useWorkspace.getState().setTab('sessions')
        useApp.setState({ page: 'workspace' })
      }}>{t('返回工作台')}</Button>
    </>
  )

  return sidebar ? (
    <aside className="qn-session-sidebar" aria-label={t('对话列表')}>
      <div className="qn-switcher-heading">
        <h2 className="qn-title">{t('对话列表')}</h2>
        {newSession(true)}
      </div>
      {sessions}
    </aside>
  ) : (
    <Dialog title={t('切换对话')} onClose={close} placement="full" className="qn-session-drawer">
      {newSession(false)}
      {sessions}
    </Dialog>
  )
}
