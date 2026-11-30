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
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!saving && target && path) onCreate(target.id, path, name.trim() || undefined)
        }}
      >
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute inset-y-px left-px grid w-9 place-items-center border-r border-qn-border text-qn-muted">
            <Folder size={16} />
          </span>
          <input
            ref={nameInput}
            className="qn-input pl-11 placeholder:text-qn-dim focus:border-qn-accent"
            aria-label={t('项目名称')}
            placeholder={t('项目名称')}
            value={name}
            disabled={saving}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <section aria-labelledby={`${formId}-source`} className="space-y-2">
          <h3 id={`${formId}-source`} className="font-semibold">{t('源文件夹')}</h3>
          <div className="flex min-h-27 flex-col items-center justify-center gap-1.5 rounded-xl border border-qn-border bg-qn-card px-3 py-4">
            <ProjectHostPicker selectedTarget={target} onChange={onChangeHost} actions={actions} disabled={saving} />
            {path && <div className="max-w-full break-all text-center font-mono text-ui-sm text-qn-muted">{path}</div>}
            <button
              ref={folderButtonRef}
              className="qn-button-subtle inline-flex items-center gap-1.5 rounded-full"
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
