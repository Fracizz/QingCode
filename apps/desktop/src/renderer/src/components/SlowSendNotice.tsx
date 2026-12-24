import { t } from '@qn/codex-client'
import { useCodex } from '../store/codex'

export function SlowSendNotice({ chatKey }: { chatKey?: string | null }) {
  const stop = useCodex(state => chatKey ? state.slowSends?.[chatKey] : undefined)
  if (!stop) return null
  return <div role="status" className="flex items-center justify-center gap-2 py-1 text-ui-xs text-qn-muted">
    {t('消息确认较慢，仍在等待…')}
    <button type="button" className="qn-button-subtle" onClick={stop}>{t('停止等待')}</button>
  </div>
}
