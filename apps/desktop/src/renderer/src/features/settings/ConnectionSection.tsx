import { useEffect } from 'react'
import { Download, Pencil, Trash2 } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { SshTarget, Target } from '../../../../shared/backendApi'
import { openForceUpdate } from '../../components/ForceUpdateDialog'
import { targetDisplayName } from '../../components/targetName'
import { EmptyState } from '../../components/ui'
import { canShowServerUpdate, isServerUpdatePending } from '../../lib/targetStatus'
import { useTargets } from '../../store/targets'

function kindLabel(target: Target): string {
  if (target.kind === 'local') return t('本机')
  if (target.kind === 'ssh') return 'SSH'
  return t('直连')
}

function addressOf(target: Target): string {
  if (target.kind === 'local') return t('本机进程')
  return `${target.host}:${target.port}`
}

/** 编辑和删除交回宿主，复用连接表单。 */
export function ConnectionSection({
  onEditTarget,
  onRemoveTarget,
}: {
  onEditTarget?: (target: SshTarget) => void
  onRemoveTarget?: (id: string) => void
}) {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const loaded = useTargets((state) => state.loaded)
  const load = useTargets((state) => state.load)

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  if (targets.length === 0) {
    return <EmptyState>{t('正在读取已保存的连接…')}</EmptyState>
  }

  return (
    <ul className="space-y-1.5">
      {targets.map((target) => {
        const status = states[target.id]
        return (
          <li key={target.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-qn-inset px-3 py-2">
            <div className="min-w-0 flex-1 basis-32">
              <div className="flex items-center gap-2">
                <span className="truncate text-ui text-qn-text">{targetDisplayName(target)}</span>
                <span className="rounded-md bg-qn-fg/[0.06] px-1.5 text-ui-xs leading-5 text-qn-muted">
                  {kindLabel(target)}
                </span>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="truncate font-mono text-ui-sm text-qn-dim">{addressOf(target)}</span>
                {isServerUpdatePending(status) && <span className="text-ui-xs text-qn-muted">{t('Server 待更新')}</span>}
              </div>
            </div>
            {canShowServerUpdate(target, status) && (
              <button
                type="button"
                className="qn-button-subtle flex shrink-0 items-center gap-1 px-2.5 py-1 text-ui-sm disabled:opacity-40"
                disabled={status?.serverUpToDate === true}
                onClick={(event) => openForceUpdate(target, event.currentTarget)}
              >
                <Download size={13} aria-hidden /> {t('强制更新 Server')}
              </button>
            )}
            {target.kind === 'ssh' && onEditTarget && (
              <button
                type="button"
                className="qn-button-subtle flex shrink-0 items-center gap-1 px-2.5 py-1 text-ui-sm"
                onClick={() => onEditTarget(target)}
              >
                <Pencil size={13} /> {t('编辑')}
              </button>
            )}
            {target.kind !== 'local' && onRemoveTarget && (
              <button
                type="button"
                className="qn-button-subtle flex shrink-0 items-center gap-1 px-2.5 py-1 text-ui-sm text-qn-danger"
                onClick={() => onRemoveTarget(target.id)}
              >
                <Trash2 size={13} /> {t('删除')}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
