import { useId, useRef, useState, type Ref } from 'react'
import { Folder, FolderPlus } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Target } from '../../../../shared/backendApi'
import { ErrorNote, Modal } from '../ui'
import { ProjectHostPicker, type TargetActions } from './TargetSwitcher'

export function CreateProjectDialog({
  target,
  path,
  saving,
  error,
  actions,
  folderButtonRef,
  onChangeHost,
  onBrowse,
  onCreate,
  onClose,
  onCloseAutoFocus,
}: {
  target: Target | undefined
  path: string
  saving: boolean
  error: string | null
  actions: TargetActions
  folderButtonRef: Ref<HTMLButtonElement>
  onChangeHost: (targetId: string) => void
  onBrowse: (targetId: string) => void
  onCreate: (targetId: string, path: string, name?: string) => void
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const [name, setName] = useState('')
  const nameInput = useRef<HTMLInputElement>(null)
  const formId = useId()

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
            disabled={saving || !target || !path}
          >
            {t('创建项目')}
          </button>
        </div>
      }
    >
      <form
        id={formId}
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          if (!saving && target && path) onCreate(target.id, path, name.trim() || undefined)
        }}
      >
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute inset-y-px left-px grid w-9 place-items-center text-qn-muted">
            <Folder size={16} />
          </span>
          <input
            ref={nameInput}
            className="qn-input pl-9 placeholder:text-qn-dim"
            aria-label={t('项目名称')}
            placeholder={t('项目名称')}
            value={name}
            disabled={saving}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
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
        </section>
        <ErrorNote message={error} />
      </form>
    </Modal>
  )
}
