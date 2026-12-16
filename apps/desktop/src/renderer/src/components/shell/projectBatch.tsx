import { Fragment, useRef, useState, type MouseEvent } from 'react'
import { Eye, EyeOff, Trash2 } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { useProjects } from '../../store/projects'
import { Checkbox, ErrorNote } from '../ui'

type Action = 'hide' | 'show' | 'remove'
export type ProjectBatch = ReturnType<typeof useProjectBatch>

/**
 * 项目管理里的多选状态。rows 是当前筛选后按显示顺序排列的项目：
 * 勾选在切换筛选时保留，但只对当前可见的项目生效，避免误删看不到的项目。
 */
export function useProjectBatch(rows: readonly Project[]) {
  const removeMany = useProjects((s) => s.removeMany)
  const setHiddenMany = useProjects((s) => s.setHiddenMany)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map())
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const anchor = useRef<string | null>(null)

  const selection = rows.filter(({ id }) => selected.has(id))
  // 确认只对点击「删除」时的那批项目有效，勾选或筛选变化后需要重新确认。
  const selectionKey = JSON.stringify(selection.map(({ id }) => id))

  const setChecked = (ids: readonly string[], checked: boolean) => setSelected((previous) => {
    const next = new Set(previous)
    for (const id of ids) {
      if (checked) next.add(id)
      else next.delete(id)
    }
    return next
  })

  /** 用户改动勾选后，上一次的结果提示不再适用。 */
  const pick = (ids: readonly string[], checked: boolean) => {
    setNotice(null)
    setChecked(ids, checked)
  }

  const run = async (action: Action) => {
    const hidden = action === 'hide'
    const items = action === 'remove' ? selection : selection.filter((project) => (project.hidden === true) !== hidden)
    if (busy || !items.length) return
    const ids = items.map(({ id }) => id)
    setBusy(true)
    setConfirmKey(null)
    setNotice(null)
    setFailures(new Map())
    try {
      const errors = action === 'remove' ? await removeMany(ids) : await setHiddenMany(items, hidden)
      const count = ids.length - errors.size
      setFailures(errors)
      setChecked(ids.filter((id) => !errors.has(id)), false)
      anchor.current = null
      if (count) {
        setNotice(action === 'remove' ? t('已删除 {count} 个项目。', { count })
          : hidden ? t('已隐藏 {count} 个项目。', { count }) : t('已恢复显示 {count} 个项目。', { count }))
      }
    } finally {
      setBusy(false)
    }
  }

  return {
    rows,
    selection,
    busy,
    notice,
    failures,
    confirming: selection.length > 0 && confirmKey === selectionKey,
    isSelected: (id: string) => selected.has(id),
    toggle: (id: string, checked: boolean) => {
      anchor.current = id
      pick([id], checked)
    },
    toggleAll: (checked: boolean) => {
      anchor.current = null
      pick(rows.map(({ id }) => id), checked)
    },
    /** 按住 Shift 点击时，勾选上次点击的项目到当前项目之间的所有项目。 */
    selectRange: (event: MouseEvent, id: string) => {
      if (!event.shiftKey || busy || !(event.target instanceof Element) || !event.target.closest('label')) return
      const start = rows.findIndex((row) => row.id === anchor.current)
      const end = rows.findIndex((row) => row.id === id)
      if (start < 0 || end < 0) return
      // 在标签将点击转发给复选框前处理范围选择。
      event.preventDefault()
      pick(rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.id), true)
    },
    askRemove: () => setConfirmKey(selectionKey),
    cancelRemove: () => setConfirmKey(null),
    run,
    reset: () => {
      setSelected(new Set())
      setFailures(new Map())
      setNotice(null)
      setConfirmKey(null)
      anchor.current = null
    },
  }
}

const buttonClass = 'qn-button-subtle inline-flex items-center gap-1.5 disabled:opacity-55'

export function ProjectBatchFooter({ batch }: { batch: ProjectBatch }) {
  const { rows, selection, busy, notice, failures, confirming } = batch
  const count = selection.length
  const hiddenCount = selection.filter(({ hidden }) => hidden).length
  return (
    <div className="space-y-2">
      <ErrorNote message={failures.size ? t('{count} 个项目处理失败，请查看原因后重试。', { count: failures.size }) : null} />
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Checkbox checked={rows.length > 0 && count === rows.length} disabled={busy || !rows.length} onChange={batch.toggleAll}>
            {t('全选')}
          </Checkbox>
          <span role="status" className="text-ui-sm text-qn-muted">
            {busy ? t('正在处理…') : notice ?? t('已选择 {count} 个项目', { count })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {confirming ? (
            // 独立的 key 让「取消」重新挂载并获得焦点；它占据原「删除」的位置，双击不会误确认。
            <Fragment key="confirm">
              <button
                type="button"
                className="qn-button bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active"
                onClick={() => void batch.run('remove')}
              >
                {t('确认删除 {count} 个项目', { count })}
              </button>
              <button type="button" autoFocus className="qn-button-subtle" onClick={batch.cancelRemove}>{t('取消')}</button>
            </Fragment>
          ) : (
            <Fragment key="actions">
              <button type="button" className={buttonClass} disabled={busy || count === hiddenCount} onClick={() => void batch.run('hide')}>
                <EyeOff size={14} aria-hidden /> {t('隐藏')}
              </button>
              <button type="button" className={buttonClass} disabled={busy || !hiddenCount} onClick={() => void batch.run('show')}>
                <Eye size={14} aria-hidden /> {t('取消隐藏')}
              </button>
              <button type="button" className={`${buttonClass} text-qn-danger`} disabled={busy || !count} onClick={batch.askRemove}>
                <Trash2 size={14} aria-hidden /> {t('删除')}
              </button>
            </Fragment>
          )}
        </div>
      </div>
    </div>
  )
}
