import { useEffect, useId, useMemo, useRef, useState, type Ref } from 'react'
import { Folder, FolderPlus, FolderTree } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Project, Target } from '../../../../shared/backendApi'
import { Segmented } from '../../features/settings/fields'
import { projectGroupDraft, type ProjectGroupDraft } from '../../lib/projectGroups'
import { projectListOf, useProjects } from '../../store/projects'
import { Checkbox, ErrorNote, Modal } from '../ui'
import { ProjectHostPicker, type TargetActions } from './TargetSwitcher'

export type CreateProjectMode = 'folder' | 'group'

export function CreateProjectDialog({
  target,
  path,
  initialMode = 'folder',
  initialMembers,
  saving,
  error,
  actions,
  folderButtonRef,
  onChangeHost,
  onBrowse,
  onCreate,
  onCreateGroup,
  onClose,
  onCloseAutoFocus,
}: {
  target: Target | undefined
  path: string
  /** 从项目菜单「组成项目组」打开时直接进入组合模式，并预选该项目。 */
  initialMode?: CreateProjectMode
  initialMembers?: readonly string[]
  saving: boolean
  error: string | null
  actions: TargetActions
  folderButtonRef: Ref<HTMLButtonElement>
  onChangeHost: (targetId: string) => void
  onBrowse: (targetId: string) => void
  onCreate: (targetId: string, path: string, name?: string) => void
  onCreateGroup: (targetId: string, path: string, memberPaths: string[], name?: string) => void
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const [name, setName] = useState('')
  const [mode, setMode] = useState<CreateProjectMode>(initialMode)
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set(initialMembers))
  const nameInput = useRef<HTMLInputElement>(null)
  const formId = useId()
  const targetId = target?.id
  const projects = useProjects((s) => targetId ? projectListOf(s, targetId).projects : null)
  // 组合模式只列出普通项目；隐藏的项目不参与，项目组本身不能再嵌套。
  const candidates = useMemo(() => (projects ?? [])
    .filter((project) => !project.group && !project.hidden)
    .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)), [projects])
  const memberPaths = candidates.map(({ path }) => path).filter((item) => members.has(item))
  const draft = projectGroupDraft(memberPaths)
  const groupNames = useMemo(() => new Map((projects ?? []).filter((project) => project.group).map((group) => [group.id, group.name])), [projects])

  // 换主机后原来勾选的项目不再适用；项目列表未读取过时（主机还没在侧栏展开）补读一次。
  const firstTarget = useRef(targetId)
  useEffect(() => {
    if (targetId !== firstTarget.current) {
      firstTarget.current = targetId
      setMembers(new Set())
    }
    if (targetId && !useProjects.getState().byTarget[targetId]) void useProjects.getState().load(targetId)
  }, [targetId])

  const canSubmit = !saving && !!target && (mode === 'folder' ? !!path : draft.ok)
  const submit = () => {
    if (!canSubmit || !target) return
    const label = name.trim() || undefined
    if (mode === 'folder') onCreate(target.id, path, label)
    else if (draft.ok) onCreateGroup(target.id, draft.path, memberPaths, label)
  }
  const toggle = (item: string, checked: boolean) => setMembers((current) => {
    const next = new Set(current)
    if (checked) next.add(item)
    else next.delete(item)
    return next
  })

  return (
    <Modal
      title={t('创建项目')}
      className="rounded-2xl"
      onClose={saving ? undefined : onClose}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        nameInput.current?.focus()
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <div className="flex justify-end gap-2">
          <button className="qn-button-subtle" type="button" disabled={saving} onClick={onClose}>{t('取消')}</button>
          <button
            className="qn-button bg-qn-text text-qn-bg hover:bg-qn-text/90"
            type="submit"
            form={formId}
            disabled={!canSubmit}
          >
            {mode === 'folder' ? t('创建项目') : t('创建项目组')}
          </button>
        </div>
      }
    >
      <form
        id={formId}
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <Segmented<CreateProjectMode>
          value={mode}
          onChange={setMode}
          ariaLabel={t('创建方式')}
          className="w-full"
          options={[
            { value: 'folder', label: t('选择文件夹') },
            { value: 'group', label: t('组合已有项目') },
          ]}
        />
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute inset-y-px left-px grid w-9 place-items-center text-qn-muted">
            {mode === 'folder' ? <Folder size={16} /> : <FolderTree size={16} />}
          </span>
          <input
            ref={nameInput}
            className="qn-input pl-9 placeholder:text-qn-dim"
            aria-label={mode === 'folder' ? t('项目名称') : t('项目组名称')}
            placeholder={mode === 'folder' ? t('项目名称') : t('项目组名称（默认用公共目录名）')}
            value={name}
            disabled={saving}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        {mode === 'folder' ? (
          <section aria-labelledby={`${formId}-source`} className="space-y-2">
            <h3 id={`${formId}-source`} className="text-ui-sm font-medium text-qn-muted">{t('源文件夹')}</h3>
            {/* 虚线框表达“待放入文件夹”的落点；选好后路径以标签展示，按钮改为更换。 */}
            <div className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-qn-outline bg-qn-field px-4 py-5">
              <ProjectHostPicker selectedTarget={target} onChange={onChangeHost} actions={actions} disabled={saving} />
              {path && (
                <div className="flex max-w-full items-start gap-1.5 rounded-lg bg-qn-active px-2.5 py-1.5 font-mono text-ui-sm text-qn-text">
                  <Folder size={14} aria-hidden className="mt-0.5 shrink-0 text-qn-muted" />
                  <span className="min-w-0 break-all">{path}</span>
                </div>
              )}
              <button
                ref={folderButtonRef}
                className="qn-button-subtle inline-flex items-center gap-1.5 px-3.5"
                type="button"
                disabled={saving || !target}
                onClick={() => target && onBrowse(target.id)}
              >
                <FolderPlus size={15} aria-hidden />
                {path ? t('更换文件夹') : t('添加')}
              </button>
            </div>
            <p className="text-ui-sm leading-5 text-qn-muted">{t('所选文件夹下有多个 Git 仓库时，可以把它导入为项目组。')}</p>
          </section>
        ) : (
          <section aria-labelledby={`${formId}-members`} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 id={`${formId}-members`} className="text-ui-sm font-medium text-qn-muted">{t('选择项目')}</h3>
              <ProjectHostPicker selectedTarget={target} onChange={onChangeHost} actions={actions} disabled={saving} localLabel={t('此电脑')} />
            </div>
            <GroupCandidates
              candidates={candidates}
              loading={!projects}
              selected={members}
              groupNames={groupNames}
              disabled={saving}
              labelledBy={`${formId}-members`}
              onToggle={toggle}
            />
            <GroupDirectory draft={draft} />
          </section>
        )}
        <ErrorNote message={error} />
      </form>
    </Modal>
  )
}

function GroupCandidates({ candidates, loading, selected, groupNames, disabled, labelledBy, onToggle }: {
  candidates: readonly Project[]
  loading: boolean
  selected: ReadonlySet<string>
  groupNames: ReadonlyMap<string, string>
  disabled: boolean
  labelledBy: string
  onToggle: (path: string, checked: boolean) => void
}) {
  if (!loading && candidates.length < 2) {
    return (
      <p className="rounded-xl border border-dashed border-qn-outline bg-qn-field px-4 py-5 text-center text-ui-sm text-qn-muted">
        {t('这台主机上至少要有两个已添加的项目才能组合。')}
      </p>
    )
  }
  return (
    <div role="group" aria-labelledby={labelledBy} className="qn-scroll max-h-64 space-y-0.5 overflow-y-auto rounded-xl border border-qn-outline bg-qn-field p-1.5">
      {candidates.map((project) => {
        const group = project.groupId ? groupNames.get(project.groupId) : undefined
        return (
          <div key={project.id} className="rounded-lg px-2 py-1.5 hover:bg-qn-hover">
            <Checkbox checked={selected.has(project.path)} disabled={disabled} onChange={(checked) => onToggle(project.path, checked)}>
              <span className="flex min-w-0 flex-col">
                <span className="flex flex-wrap items-center gap-x-2">
                  <span className="break-all">{project.name}</span>
                  {group && <span className="shrink-0 text-ui-sm text-qn-dim">{t('现属「{name}」', { name: group })}</span>}
                </span>
                <span className="break-all font-mono text-ui-sm text-qn-muted">{project.path}</span>
              </span>
            </Checkbox>
          </div>
        )
      })}
    </div>
  )
}

/** 组目录就是项目组对话的工作目录，在提交前展示，范围过大或无法组合时说明原因。 */
function GroupDirectory({ draft }: { draft: ProjectGroupDraft }) {
  if (!draft.ok) {
    if (draft.reason === 'tooFew') return <p className="text-ui-sm leading-5 text-qn-muted">{t('至少选择两个项目。')}</p>
    return (
      <p className="text-ui-sm leading-5 text-qn-warn">
        {draft.reason === 'nested' ? t('所选项目之间有包含关系，请只保留外层或内层其中一个。') : t('所选项目没有公共的上级目录（例如在不同磁盘上），不能组成项目组。可以改用项目菜单中的「附加目录」。')}
      </p>
    )
  }
  return (
    <div className="space-y-1.5">
      <div className="flex max-w-full items-start gap-1.5 rounded-lg bg-qn-active px-2.5 py-1.5 font-mono text-ui-sm text-qn-text">
        <FolderTree size={14} aria-hidden className="mt-0.5 shrink-0 text-qn-muted" />
        <span className="min-w-0 break-all">{draft.path}</span>
      </div>
      <p className="text-ui-sm leading-5 text-qn-muted">{t('项目组以所选项目的公共上级目录为工作目录，在里面开的对话可以同时处理这些项目。项目仍可单独打开，信任状态保持不变。')}</p>
      {draft.broad && <p className="text-ui-sm leading-5 text-qn-warn">{t('这个目录范围较大，项目组对话可以访问其中的所有文件。')}</p>}
    </div>
  )
}
