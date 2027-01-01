import { t } from '@qn/codex-client'
import { useApp } from '../store'
import { MachineSwitcher } from './AccountMachines'
import { HubPortalMenu } from './HubPortalMenu'
import { Note } from './ui'

/** Top of the chats, projects and usage lists: which computer is shown, and how to sign in to it again. */
export function WorkspaceHeader() {
  const desktopId = useApp((s) => s.activeId)
  const repairReason = useApp((s) => s.activeId ? s.needsRepair[s.activeId] : undefined)
  const beginRepair = useApp((s) => s.beginRepair)
  const accountNode = useApp((s) => Boolean(s.connections.find((item) => item.id === s.activeId)?.accountNode))
  return <>
    <MachineSwitcher />
    <HubPortalMenu />
    {repairReason && desktopId && (
      <Note message={accountNode ? t('账户登录失败，设备可能已移出账户') : repairReason === 'fingerprint' ? t('电脑证书已变化，请核对后重新配对。') : t('电脑已撤销此设备的授权。')}
        tone="error" actionLabel={accountNode ? t('重新登录') : t('重新配对')} onAction={() => beginRepair(desktopId)} />
    )}
  </>
}
