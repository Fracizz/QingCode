import { useDisplayTargets } from '../devices'
import { t } from '@qn/codex-client'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { pageName } from '../names'
import { useApp } from '../store'
import { filterProjects, orderWorkspaceProjects, placeWorkspaceProject, useWorkspacePreferences } from '../workspace'
import { SearchField } from './SearchField'
import { SortableList } from './SortableList'
import { Button, Empty, Header, Loading } from './ui'
import { WorkspaceProjectRow } from './WorkspaceHome'

export function ProjectsPage() {
  const targets = useDisplayTargets()
  const selectedTargetId = useApp((s) => s.selectedTargetId)
  const projects = useApp((s) => s.projects)
  const loading = useApp((s) => s.projectsLoading)
  const goBack = useApp((s) => s.goBack)
  const selectProject = useApp((s) => s.selectProject)
  const openDirectory = useApp((s) => s.openDirectory)
  const [query, setQuery] = useState('')
  const preferences = useWorkspacePreferences()
  const desktopId = useApp((s) => s.activeId)
  // 搜索结果只是子集，拖动后会丢掉未显示项目的相对顺序。
  const sorting = !query.trim() && desktopId !== null

  const target = targets.find((item) => item.id === selectedTargetId)
  const list = selectedTargetId ? orderWorkspaceProjects(filterProjects(projects, targets, query, selectedTargetId),
    preferences?.projectOrders[selectedTargetId]) : []

  return (
    <>
      <Header title={pageName('projects')} subtitle={target?.name} onBack={goBack} />
      <main className="qn-body qn-scroll">
        {projects.length > 0 && <SearchField label={t('按项目、主机或路径搜索')} query={query} onChange={setQuery} />}
        {loading && <Loading text={t('正在读取项目…')} />}
        {!loading && list.length === 0 && <Empty>{query ? t('没有匹配的项目。') : t('这台电脑上还没有项目。点下面的「添加项目」，选一个文件夹就行。')}</Empty>}
        {list.length > 0 && (
          <div className="mt-3">
            <SortableList items={list} itemKey={(project) => project.id} disabled={sorting === false} label={pageName('projects')}
              onMove={(from, to) => desktopId && placeWorkspaceProject(desktopId, list, from, to)}>
              {(project) => <WorkspaceProjectRow project={project} target={target} sortable={sorting && list.length > 1}
                onOpen={() => void selectProject(project.id)} />}
            </SortableList>
          </div>
        )}
      </main>
      <div className="qn-footer">
        <Button variant="primary" className="w-full" onClick={() => void openDirectory()}><Plus size={17} aria-hidden />{t('添加项目')}</Button>
      </div>
    </>
  )
}
