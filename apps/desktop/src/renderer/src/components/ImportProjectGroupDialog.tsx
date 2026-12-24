import { useState } from 'react'
import { ShieldQuestionMark } from 'lucide-react'
import type { FsRepoScan } from '@qn/protocol'
import { projectPathKey, t } from '@qn/codex-client'
import type { Project } from '../../../shared/backendApi'
import { Segmented } from '../features/settings/fields'
import { isBroadGroupPath } from '../lib/projectGroups'
import { Badge, Checkbox, Modal } from './ui'

export type ProjectImportMode = 'group' | 'separate' | 'folder'

export type ProjectImportChoice = {
  mode: ProjectImportMode
  trusted: boolean
  /** group、separate 时为所选仓库路径；folder 时为空 */
  memberPaths: string[]
}

/** 仓库在父目录内的相对路径，界面上比完整路径更好辨认。 */
export function relativeRepoPath(parent: string, child: string): string {
  const base = parent.replace(/[\\/]+$/, '')
  return child.startsWith(base) ? child.slice(base.length).replace(/^[\\/]+/, '') || child : child
}

/**
 * 所选目录下有多个 Git 仓库时询问导入方式，信任选择与普通添加项目相同：
 * 只作用于新加入的项目，已保存的项目沿用原状态。
 * 已添加的项目默认不勾选：选到主目录、盘符根等上级目录时，直接确认不能把它们都改成组成员。
 */
export function ImportProjectGroupDialog({
  scan,
  projects = [],
  regroup = false,
  onChoose,
  onClose,
}: {
  scan: FsRepoScan
  /** 目标上已保存的项目，用于标出其中已添加的仓库 */
  projects?: readonly Project[]
  /** 所选目录已经是项目组：只用于加入新仓库，不再提供其他导入方式 */
  regroup?: boolean
  onChoose: (choice: ProjectImportChoice) => void
  onClose: () => void
}) {
  // 同一目录在 SSH 项目和扫描结果里可能是不同的 Windows 写法，按统一的键比较。
  const saved = new Map(projects.map((project) => [projectPathKey(project.path), project]))
  const groupId = regroup ? saved.get(projectPathKey(scan.path))?.id : undefined
  /** 已添加、但不在当前项目组里的项目；勾选后才会改变它的归属。 */
  const outsideProject = (path: string) => {
    const project = saved.get(projectPathKey(path))
    return project && (groupId === undefined || project.groupId !== groupId) ? project : undefined
  }
  const [mode, setMode] = useState<ProjectImportMode>(() =>
    !regroup && scan.repos.some(({ path }) => outsideProject(path)) ? 'separate' : 'group')
  const [selected, setSelected] = useState<ReadonlySet<string>>(() =>
    new Set(scan.repos.map(({ path }) => path).filter((path) => !outsideProject(path))))
  const usesRepos = mode !== 'folder'
  const memberPaths = scan.repos.map(({ path }) => path).filter((path) => selected.has(path))
  const disabled = usesRepos && memberPaths.length === 0
  const choose = (trusted: boolean) => onChoose({
    mode, trusted,
    // 已保存的项目沿用原来的路径写法，避免同一目录存成两个项目。
    memberPaths: usesRepos ? memberPaths.map((path) => saved.get(projectPathKey(path))?.path ?? path) : [],
  })
  const toggle = (path: string, checked: boolean) => setSelected((current) => {
    const next = new Set(current)
    if (checked) next.add(path)
    else next.delete(path)
    return next
  })
  const modeHint = mode === 'group'
    ? t('父目录作为项目组，在这里开的对话可以同时处理各个仓库。所选仓库显示在项目组下面，也可以单独打开。')
    : mode === 'separate'
      ? t('所选仓库分别添加为独立项目，不添加父目录。')
      : t('只把这个目录添加为普通项目，不添加其中的仓库。')

  return (
    <Modal
      title={regroup ? t('更新项目组') : t('添加项目组？')}
      description={t('在这个目录下找到 {count} 个 Git 仓库。', { count: scan.repos.length })}
      width="max-w-lg"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          {/* 默认焦点放在「不信任」，避免误按回车直接授予信任。 */}
          <button className="qn-button-subtle" type="button" autoFocus disabled={disabled} onClick={() => choose(false)}>
            {t('暂不信任')}
          </button>
          <button className="qn-button" type="button" disabled={disabled} onClick={() => choose(true)}>
            {t('信任')}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="break-all rounded-md bg-qn-code px-3 py-2 font-mono text-ui-sm text-qn-muted">{scan.path}</div>
        {!regroup && (
          <Segmented<ProjectImportMode>
            value={mode}
            onChange={setMode}
            ariaLabel={t('导入方式')}
            className="w-full"
            options={[
              { value: 'group', label: t('作为项目组') },
              { value: 'separate', label: t('分别添加') },
              { value: 'folder', label: t('只添加此目录') },
            ]}
          />
        )}
        <p className="text-ui-sm leading-5 text-qn-muted">{regroup ? t('勾选的仓库会加入项目组，已在组内的仓库保持不变。') : modeHint}</p>
        {usesRepos && (
          <div className="qn-scroll max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-qn-border px-3 py-2" role="group" aria-label={t('要添加的仓库')}>
            {scan.repos.map((repo) => {
              const project = outsideProject(repo.path)
              const group = project?.groupId ? projects.find(({ id }) => id === project.groupId) : undefined
              return (
                <Checkbox key={repo.path} checked={selected.has(repo.path)} onChange={(checked) => toggle(repo.path, checked)}>
                  <span className="flex flex-wrap items-center gap-x-2">
                    <span className="font-mono text-ui-sm" data-qn-tip={repo.path}>{relativeRepoPath(scan.path, repo.path)}</span>
                    {project && <Badge>{group ? t('现属「{name}」', { name: group.name }) : t('已添加')}</Badge>}
                  </span>
                </Checkbox>
              )
            })}
          </div>
        )}
        {mode === 'group' && scan.repos.some(({ path }) => outsideProject(path)) && (
          <p className="text-ui-sm leading-5 text-qn-muted">{t('已添加的项目默认不勾选，勾选后会移到这个项目组下面。')}</p>
        )}
        {mode === 'group' && isBroadGroupPath(scan.path) && (
          <p className="text-ui-sm leading-5 text-qn-warn">{t('这个目录范围较大，项目组对话可以访问其中的所有文件。')}</p>
        )}
        {usesRepos && scan.truncated && (
          <p className="text-ui-sm text-qn-warn">{t('仓库较多，只列出了前 {count} 个。', { count: scan.repos.length })}</p>
        )}
        <div className="flex items-start gap-2 text-ui-sm leading-5 text-qn-text">
          <ShieldQuestionMark size={16} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
          <span>{t('信任选择只用于新加入的项目，已添加的项目保持原来的信任状态。未信任的项目不能启动运行配置，Agent 只能以「请求批准」模式工作。')}</span>
        </div>
      </div>
    </Modal>
  )
}
