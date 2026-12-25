import { useDisplayTargets } from '../devices'
import { t, translateMessage } from '@qn/codex-client'
import { useEffect, useId, useRef, useState } from 'react'
import { useProjectTerminalSync, useVisibleWorkspaceThreads } from '../agentTerminals'
import { agentLabel, threadKey } from '../agents'
import { pageName } from '../names'
import { targetAgents, useApp } from '../store'
import { Button, Empty, Header, Loading, Note } from './ui'
import { ProjectTools } from './ProjectTools'
import { PullToRefresh, waitForListRefresh } from './PullToRefresh'
import { NewSessionButton } from './NewSessionButton'
import { SearchField } from './SearchField'
import { WorkspaceIcon, WorkspaceThreadRow } from './WorkspaceHome'
import { SortableList } from './SortableList'
import { ThreadListToggle } from './ThreadListToggle'
import { groupWorkspaceThreads, openWorkspaceThread, placeWorkspaceThread, useWorkspacePreferences } from '../workspace'

export function ThreadsPage() {
  const projects = useApp((s) => s.projects)
  const selectedProjectId = useApp((s) => s.selectedProjectId)
  const selectedTargetId = useApp((s) => s.selectedTargetId)
  const threads = useApp((s) => s.threads)
  const loading = useApp((s) => s.threadsLoading)
  const threadsError = useApp((s) => s.threadsError)
  const agentErrors = useApp((s) => s.agentErrors)
  const agentSettings = useApp((s) => s.agentSettings)
  const targets = useDisplayTargets()
  const goBack = useApp((s) => s.goBack)
  const refreshThreads = useApp((s) => s.refreshThreads)
  const preferences = useWorkspacePreferences()
  const desktopId = useApp((s) => s.activeId)
  const connected = useApp((s) => s.eventsConnected)
  const needsRepair = useApp((s) => desktopId ? s.needsRepair[desktopId] : undefined)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(true)
  const listId = useId()
  // 从对话页返回时用最近会话占位，避免等待完整列表期间显示空状态。
  const [settled, setSettled] = useState(threads.length > 0)
  const sawLoading = useRef(false)
  useEffect(() => {
    if (!loading) void refreshThreads({ skipFailed: threads.length > 0 })
    // 只在进入页面时补拉一次
  }, [])
  useEffect(() => {
    if (loading) sawLoading.current = true
    else if (sawLoading.current || threads.length > 0 || threadsError) setSettled(true)
  }, [loading, threads.length, threadsError])

  const project = projects.find((item) => item.id === selectedProjectId)
  useProjectTerminalSync(project)
  const agents = targetAgents({ agentSettings }, selectedTargetId)
  const visible = useVisibleWorkspaceThreads(
    project ? threads.map((thread) => ({ ...thread, targetId: project.targetId, projectId: project.id })) : [],
    project ? [project] : [],
  )
  const shown = project ? groupWorkspaceThreads(visible, [project], query, preferences)[0]?.threads ?? [] : []

  return (
    <>
      <Header
        className="qn-threads-header"
        title={project?.name || pageName('sessions')}
        subtitle={project && (targets.find((target) => target.id === project.targetId)?.name ?? pageName('sessions'))}
        onBack={goBack}
        right={
          <>
            {project && <ProjectTools key={`${desktopId}:${project.id}`} project={project} compact terminalShortcut className="qn-header-icon" />}
            <Button variant="ghost" className="qn-header-icon" onClick={() => void refreshThreads()} disabled={loading} aria-label={t('刷新对话')}>
              <WorkspaceIcon name="refresh" />
            </Button>
          </>
        }
      />
      <PullToRefresh className="qn-body qn-scroll" label={t('项目对话')}
        disabled={!desktopId || !!needsRepair || (connected && loading)} connection="reuse"
        onRefresh={() => waitForListRefresh(refreshThreads({ untilFirstPage: true }))}>
        {threadsError ? (
          <Note message={threadsError} tone="error" actionLabel={t('重试')} onAction={() => void refreshThreads()} />
        ) : (
          agents
            .filter((agent) => agentErrors[agent])
            .map((agent) => (
              <Note
                key={agent}
                message={t('{name}：{message}', { name: agentLabel(agent), message: translateMessage(agentErrors[agent] ?? '') })}
                tone="warn"
                actionLabel={t('重试')}
                onAction={() => void refreshThreads()}
              />
            ))
        )}
        {project && <div className="mb-2 flex">
          <ThreadListToggle label={t('项目对话')} count={shown.length} expanded={expanded} controls={listId}
            onToggle={() => setExpanded((value) => !value)} />
        </div>}
        <div id={listId} hidden={!expanded}>
          {visible.length > 0 && <SearchField label={t('搜索对话标题')} query={query} onChange={setQuery} />}
          {(loading || !settled) && visible.length === 0 && !threadsError && <Loading text={t('正在读取对话…')} />}
          {(settled || visible.length > 0) && !loading && shown.length === 0 && !threadsError && (
            <Empty>{query ? t('没有匹配的对话。') : t('还没有对话。点「新建对话」开始。')}</Empty>
          )}
          {shown.length > 0 && (
            // 与首页分组共用一份会话顺序；搜索时不排序，避免只按筛选结果保存。
            <SortableList items={shown} itemKey={(thread) => threadKey(thread.agent, thread.id)} handle=".qn-thread-content"
              disabled={Boolean(query.trim()) || !desktopId || !project} className="qn-list-group qn-list-plain mt-3"
              label={t('{name} 的对话', { name: project?.name ?? '' })}
              onMove={(from, to) => { if (desktopId && project) placeWorkspaceThread(desktopId, project, shown, from, to) }}>
              {(thread) => <WorkspaceThreadRow thread={thread} project={project} onOpen={() => { if (project) void openWorkspaceThread(thread, project) }} />}
            </SortableList>
          )}
        </div>
      </PullToRefresh>
      {project && <div className="qn-footer flex gap-2">
        <NewSessionButton project={project} className="flex-1" primary />
      </div>}
    </>
  )
}
