import { useState } from 'react'
import { ShieldQuestionMark } from 'lucide-react'
import { t } from '@qn/codex-client'
import { LOCAL_TARGET, type Project, type ProjectSource, type ProjectSourceCandidate } from '../../../shared/backendApi'
import { cn } from '../lib/cn'
import { formatRelative } from '../lib/time'
import { projectListOf, useProjects } from '../store/projects'
import { useProjectSources } from '../store/projectSources'
import { Badge, Checkbox, EmptyState, ErrorNote, Modal, Spinner } from './ui'

const SOURCE_LABEL: Record<ProjectSource, string> = { codex: 'Codex', cursor: 'Cursor' }

/** 默认勾选 Git 仓库；一个仓库都没有时全部勾选。 */
function defaultSelection(candidates: readonly ProjectSourceCandidate[]): string[] {
  const repos = candidates.filter(({ isRepo }) => isRepo)
  return (repos.length ? repos : candidates).map(({ path }) => path)
}

/** 批量导入本机 Codex 与 Cursor 用过的项目目录；只添加目录，不复制对话。 */
export function ImportProjectSourcesDialog({ onImported }: { onImported: (project: Project) => void }) {
  const { scan, loading, error, load, close } = useProjectSources()
  // 用户改动前跟随扫描结果的默认勾选。
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const candidates = scan?.projects.filter(({ added }) => !added) ?? []
  const selected = chosen ?? new Set(defaultSelection(candidates))
  const picked = candidates.filter(({ path }) => selected.has(path))
  const allPicked = picked.length === candidates.length
  const disabled = saving || picked.length === 0

  const toggle = (path: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(path)
    else next.delete(path)
    setChosen(next)
  }
  const submit = async (trusted: boolean) => {
    setSaving(true)
    setSaveError(null)
    const project = await useProjects.getState().addLocal(
      picked.map(({ path, name, lastUsedAt }) => ({ path, name, lastUsedAt })), trusted,
    )
    setSaving(false)
    if (!project) {
      setSaveError(projectListOf(useProjects.getState(), LOCAL_TARGET.id).error ?? t('添加项目失败'))
      return
    }
    close()
    onImported(project)
  }

  return (
    <Modal
      title={t('导入 Codex 和 Cursor 项目')}
      description={t('选择要添加的本机目录。只添加项目，不会改动原程序的数据。')}
      width="max-w-xl"
      onClose={saving ? undefined : close}
      footer={candidates.length > 0 ? (
        <div className="flex justify-end gap-2">
          {/* 默认焦点放在「不信任」，避免误按回车直接授予信任。 */}
          <button className="qn-button-subtle" type="button" autoFocus disabled={disabled} onClick={() => void submit(false)}>
            {t('导入，暂不信任')}
          </button>
          <button className="qn-button" type="button" disabled={disabled} onClick={() => void submit(true)}>
            {t('导入并信任')}
          </button>
        </div>
      ) : undefined}
    >
      <div className="space-y-3">
        {loading && <Spinner label={t('正在查找项目…')} />}
        <ErrorNote message={error} onRetry={() => void load()} />
        {scan && scan.projects.length === 0 && (
          <EmptyState>{t('没有找到 Codex 或 Cursor 用过的本机项目。')}</EmptyState>
        )}
        {scan && scan.projects.length > 0 && (
          <>
            <div className="flex items-center justify-between gap-3">
              <span role="status" className="text-ui-sm text-qn-muted tabular-nums">
                {candidates.length ? t('已选 {count} 项', { count: picked.length }) : t('找到的项目都已添加。')}
              </span>
              {candidates.length > 1 && (
                <button
                  type="button"
                  className="qn-button-subtle py-1 text-ui-sm"
                  disabled={saving}
                  onClick={() => setChosen(new Set(allPicked ? [] : candidates.map(({ path }) => path)))}
                >
                  {allPicked ? t('全不选') : t('全选')}
                </button>
              )}
            </div>
            <div className="overflow-hidden rounded-xl bg-qn-field p-1">
              <div role="group" aria-label={t('要导入的项目')} className="qn-scroll max-h-72 space-y-0.5 overflow-y-auto rounded-lg p-0.5">
                {scan.projects.map((project) => {
                  const checked = project.added || selected.has(project.path)
                  return (
                    <Checkbox
                      key={project.path}
                      checked={checked}
                      disabled={saving || project.added}
                      className={cn('rounded-lg px-2 py-1.5 [&>span]:min-w-0 [&>span]:flex-1', !saving && !project.added && 'hover:bg-qn-hover')}
                      onChange={(value) => toggle(project.path, value)}
                    >
                      <span className="flex flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span className="wrap-anywhere">{project.name}</span>
                          {project.sources.map((source) => <Badge key={source}>{SOURCE_LABEL[source]}</Badge>)}
                          {project.added && <Badge tone="ok">{t('已添加')}</Badge>}
                          {project.lastUsedAt > 0 && (
                            <span className="ml-auto text-ui-sm text-qn-muted tabular-nums">{formatRelative(project.lastUsedAt)}</span>
                          )}
                        </span>
                        <span className="wrap-anywhere font-mono text-ui-sm text-qn-muted">{project.path}</span>
                      </span>
                    </Checkbox>
                  )
                })}
              </div>
            </div>
          </>
        )}
        {scan && scan.missing > 0 && (
          <p className="text-ui-sm leading-5 text-qn-muted">{t('未列出已不存在的目录：{count} 个。', { count: scan.missing })}</p>
        )}
        {scan && scan.remote > 0 && (
          <p className="text-ui-sm leading-5 text-qn-muted">{t('未列出远程或网络目录：{count} 个。可连接对应主机后再添加。', { count: scan.remote })}</p>
        )}
        {candidates.length > 0 && (
          <div className="flex items-start gap-2 text-ui-sm leading-5 text-qn-text">
            <ShieldQuestionMark size={16} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
            <span>{t('信任选择只用于新加入的项目，已添加的项目保持原来的信任状态。未信任的项目不能启动运行配置，Agent 只能以「请求批准」模式工作。')}</span>
          </div>
        )}
        <ErrorNote message={saveError} />
      </div>
    </Modal>
  )
}
