import { t } from '@qn/codex-client'
import type { ServerResult } from '@qn/protocol'
import { useEffect, useRef, useState } from 'react'
import { BackendCallError, call } from '../lib/backend'
import { sessionKey } from '../lib/agents'
import { useCodex } from '../store/codex'
import { useRateLimits } from '../store/rateLimits'
import { useTargets } from '../store/targets'

function check(targetId: string, confirm?: string) {
  return call('server.req', {
    targetId, method: 'codex.accountSync', params: confirm ? { confirm } : {},
  }) as Promise<ServerResult<'codex.accountSync'>>
}

/** 只在打开用量或设置时检查，旧服务和无法辨认的账号不提示重启。 */
export function CodexAccountChange({ targetId, revision, onRestart }: { targetId: string; revision: number; onRestart?: () => void }) {
  const connection = useTargets((state) => state.states[targetId])
  const kind = useTargets((state) => state.targets.find((target) => target.id === targetId)?.kind)
  const allowed = connection?.state === 'ready' && (kind === 'local' || kind === 'ssh')
  const [confirmation, setConfirmation] = useState<string>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const restarting = useRef(false)
  useEffect(() => {
    if (!allowed) return
    let active = true
    let pending = false
    const refresh = async () => {
      if (pending || restarting.current) return
      pending = true
      try {
        const result = await check(targetId)
        if (active && !restarting.current) {
          setConfirmation(result.state === 'changed' ? result.confirmation : undefined)
          setMessage('')
        }
      } catch {
        if (active) setConfirmation(undefined)
      } finally { pending = false }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [allowed, connection, targetId, revision])

  async function restart() {
    if (!confirmation || restarting.current) return
    restarting.current = true
    setBusy(true)
    const codex = useCodex.getState()
    const opened = codex.sessions[sessionKey(targetId, 'codex')]?.opened
    try {
      const result = await check(targetId, confirmation)
      setConfirmation(result.state === 'changed' ? result.confirmation : undefined)
      if (result.state !== 'restarted') {
        setMessage(result.state === 'changed' ? t('账号再次变化，请重新确认。') : t('未确认账号变化，已取消重启。'))
        return
      }
      setMessage(t('Codex 已重启'))
      onRestart?.()
      if (opened && await codex.ensureOpen(targetId, 'codex')) {
        await useRateLimits.getState().refresh(targetId, 'codex', 'manual')
      }
    } catch (error) {
      setMessage(error instanceof BackendCallError && error.code === 'agent_busy'
        ? t('Codex 正在运行，请在任务结束后重试') : t('重启 Agent 失败'))
    } finally {
      restarting.current = false
      setBusy(false)
    }
  }

  if (!allowed || (!confirmation && !message)) return null
  return <div role="status" className="space-y-2 rounded-lg bg-qn-accent/10 px-3 py-2 text-ui-sm">
    {confirmation && <>
      <p className="font-medium">{t('检测到 Codex 账号已切换')}</p>
      <p>{t('重启后使用新账号并保留已保存的对话。临时侧聊会关闭，发送队列会暂停，额度恢复后的自动续发会取消。')}</p>
      <button type="button" className="qn-button qn-button-sm" disabled={busy} onClick={() => void restart()}>
        {busy ? t('正在重启…') : t('重启 Codex')}
      </button>
    </>}
    {message && <p>{message}</p>}
  </div>
}
