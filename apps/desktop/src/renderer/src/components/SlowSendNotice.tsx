import { submissionBubbleId, t, type ItemView } from '@qn/codex-client'
import { useCodex } from '../store/codex'
import { LoadingIcon } from './LoadingIcon'

export function useSlowSend(chatKey: string | null | undefined, items: readonly ItemView[]) {
  const slow = useCodex(state => chatKey ? state.slowSends?.[chatKey] : undefined)
  return { waitingId: slow && submissionBubbleId(items, slow.clientId), stopWaiting: slow?.stop }
}

export function SlowSendNotice({ stop }: { stop: () => void }) {
  return <span className="inline-flex items-center gap-1 text-ui-xs text-qn-muted">
    <span role="status" className="inline-flex items-center gap-1.5">
      <LoadingIcon size={12} />{t('等待确认…')}
    </span>
    <button type="button" className="qn-button-subtle qn-button-quiet qn-button-xs" onClick={stop}>{t('停止等待')}</button>
  </span>
}
