import { t } from '@qn/codex-client'
import { ChevronRight, Monitor } from 'lucide-react'
import type { Connection } from '../types'

/** 从手机界面进入桌面界面。只在电脑宽度的窗口显示，手机继续用当前界面。 */
export function WorkbenchEntry({ access }: { access: Connection['workbench'] }) {
  if (!access) return null
  if (access !== 'ready') return <p className="mt-4 hidden text-xs text-qn-muted lg:block">
    {access === 'insecure'
      ? t('当前地址没有加密。请改用 HTTPS 地址打开本页，再进入完整工作台。')
      : t('要在这里使用桌面界面，请在电脑上打开「设置 → 移动端访问 → 已配对设备」，允许这台设备使用完整工作台，然后刷新本页。')}
  </p>
  return (
    <div className="qn-list-group qn-connection-actions hidden lg:block">
      <button type="button" className="qn-row-trigger" onClick={() => window.location.assign('/web/workbench/')}>
        <span className="qn-connection-icon" aria-hidden><Monitor size={20} strokeWidth={1.75} /></span>
        <span className="qn-row-copy qn-connection-details">
          <span className="qn-list-primary">{t('完整工作台')}</span>
          <span className="qn-subtitle qn-connection-address">{t('在浏览器中使用桌面界面，适合电脑屏幕')}</span>
        </span>
        <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
      </button>
    </div>
  )
}
