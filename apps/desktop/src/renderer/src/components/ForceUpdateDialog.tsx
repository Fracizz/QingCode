import { create } from 'zustand'
import { t } from '@qn/codex-client'
import type { Target } from '../../../shared/backendApi'
import { canShowServerUpdate } from '../lib/targetStatus'
import { useTargets } from '../store/targets'
import { targetDisplayName } from './targetName'
import { Modal } from './ui'

const useForceUpdate = create<{ target: Target | null; trigger?: HTMLElement }>(() => ({ target: null }))

export function openForceUpdate(target: Target, trigger?: HTMLElement) {
  useForceUpdate.setState({ target, trigger })
}

export function ForceUpdateDialog() {
  const { target, trigger } = useForceUpdate()
  const forceUpdate = useTargets((s) => s.forceUpdate)
  const status = useTargets((s) => target ? s.states[target.id] : undefined)
  if (!target) return null
  const close = () => useForceUpdate.setState({ target: null, trigger: undefined })
  const upToDate = status?.serverUpToDate === true
  const canUpdate = !upToDate && canShowServerUpdate(target, status)
  return (
    <Modal
      title={t('强制更新 Server？')}
      description={upToDate ? t('已是当前版本') : t('如果「{name}」仍在运行旧版 Server，更新会重启 Server、中断正在进行的任务并关闭该目标的终端。Claude 会话内的定时唤醒和循环将丢失。', { name: targetDisplayName(target) })}
      onClose={close}
      onCloseAutoFocus={(event) => {
        if (!trigger?.isConnected) return
        event.preventDefault()
        trigger.focus()
      }}
      width="max-w-md"
      bodyClassName="hidden"
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={close}>{t('取消')}</button>
          <button
            type="button"
            className="qn-button qn-button-danger"
            disabled={!canUpdate}
            onClick={() => {
              close()
              void forceUpdate(target.id)
            }}
          >
            {t('强制更新')}
          </button>
        </div>
      )}
    >
      {null}
    </Modal>
  )
}
