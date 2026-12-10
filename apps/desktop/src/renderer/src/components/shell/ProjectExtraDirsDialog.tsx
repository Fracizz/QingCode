import { useState } from 'react'
import { FolderPlus, FolderTree, ShieldAlert, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { MAX_PROJECT_EXTRA_DIRS, targetPathKey } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { useProjects } from '../../store/projects'
import { DirectoryPicker } from '../DirectoryPicker'
import { FeedbackRow } from '../FeedbackRow'
import { EmptyState, ErrorNote, IconButton, Modal } from '../ui'

/** 项目所在的上一级目录，作为挑选附加目录的起点；已是根目录时返回 undefined。 */
export function parentDirectory(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (index <= 0) return index === 0 && trimmed.length > 1 ? '/' : undefined
  const parent = trimmed.slice(0, index)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent
}

/** 加入一个目录：主项目本身和重复目录不加入，返回说明原因的文案。 */
export function addExtraDir(projectPath: string, dirs: readonly string[], dir: string): { dirs: string[]; error?: string } {
  const key = targetPathKey(dir)
  if (key === targetPathKey(projectPath)) return { dirs: [...dirs], error: t('这是项目本身的目录，无需添加') }
  if (dirs.some((item) => targetPathKey(item) === key)) return { dirs: [...dirs], error: t('该目录已在列表中') }
  if (dirs.length >= MAX_PROJECT_EXTRA_DIRS) return { dirs: [...dirs], error: t('最多添加 {count} 个附加目录', { count: MAX_PROJECT_EXTRA_DIRS }) }
  return { dirs: [...dirs, dir] }
}

export function ProjectExtraDirsDialog({ project, targetName, onClose, restoreFocus }: {
  project: Project
  targetName: string
  onClose: () => void
  restoreFocus: () => void
}) {
  const setExtraDirs = useProjects((state) => state.setExtraDirs)
  const [dirs, setDirs] = useState<string[]>(project.extraDirs ?? [])
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const changed = JSON.stringify(dirs) !== JSON.stringify(project.extraDirs ?? [])

  const save = async () => {
    setSaving(true)
    const ok = await setExtraDirs(project, dirs)
    setSaving(false)
    if (ok) onClose()
    else setError(t('更新附加目录失败'))
  }

  return (
    <>
      <Modal
        title={t('附加目录')}
        description={<span className="break-all">{targetName} · {project.name}</span>}
        onClose={saving ? undefined : onClose}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
        footer={(
          <div className="flex items-center justify-between gap-3">
            <button type="button" className="qn-button-subtle" disabled={saving || picking} onClick={() => setPicking(true)}>
              <FolderPlus size={14} />
              {t('添加目录')}
            </button>
            <div className="flex gap-2">
              <button type="button" className="qn-button-subtle" disabled={saving} onClick={onClose}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button bg-qn-text text-qn-bg hover:bg-qn-text/90"
                disabled={saving || !changed}
                onClick={() => void save()}
              >
                {t('保存')}
              </button>
            </div>
          </div>
        )}
      >
        <div className="space-y-3">
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('对话仍在项目目录中进行。附加目录里的文件可由 Agent 读写，其中的技能也会加载，适合前后端分仓等需要一起修改的目录。设置在之后开始或恢复的对话中生效。')}
          </p>
          {!project.trusted && (
            <FeedbackRow
              className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm leading-5"
              icon={<ShieldAlert size={14} className="text-qn-muted" />}
              message={t('项目未受信任，附加目录暂不生效。信任项目后即可使用。')}
            />
          )}
          {error && <ErrorNote message={error} />}
          {dirs.length === 0 ? (
            <EmptyState className="rounded-lg border border-dashed border-qn-border">{t('还没有附加目录')}</EmptyState>
          ) : (
            <ul className="divide-y divide-qn-border rounded-lg border border-qn-border">
              {dirs.map((dir) => (
                <li key={dir} className="flex min-h-9 items-center gap-2 py-1 pr-1 pl-3">
                  <FolderTree size={14} className="shrink-0 text-qn-muted" />
                  <span className="min-w-0 flex-1 truncate text-ui-sm" data-qn-tip={dir}>{dir}</span>
                  <IconButton
                    label={t('移除')}
                    className="h-7 w-7"
                    disabled={saving}
                    onClick={() => {
                      setError(null)
                      setDirs((current) => current.filter((item) => item !== dir))
                    }}
                  >
                    <X size={14} />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>
      {picking && (
        <DirectoryPicker
          targetId={project.targetId}
          title={t('选择附加目录')}
          initialPath={parentDirectory(project.path)}
          onClose={() => setPicking(false)}
          onConfirm={(path) => {
            setPicking(false)
            const next = addExtraDir(project.path, dirs, path)
            setDirs(next.dirs)
            setError(next.error ?? null)
          }}
        />
      )}
    </>
  )
}
