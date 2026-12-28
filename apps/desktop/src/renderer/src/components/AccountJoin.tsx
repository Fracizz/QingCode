// 申请加入账户的两端界面：新电脑显示数字并确认，已有电脑弹窗核对后允许。
import { useEffect, useRef, useState } from 'react'
import { formatJoinCode, t, translateMessage } from '@qn/codex-client'
import type { AccountJoinPrompt, AccountJoinTicket, AccountStatus } from '../../../shared/backendApi'
import { BackendCallError, call, on, onBackendRestart } from '../lib/backend'
import { ErrorNote, Modal, Spinner } from './ui'

const describe = (error: unknown): string => error instanceof Error ? translateMessage(error.message) : t('账户操作失败。')

function JoinCode({ name, code }: { name?: string; code: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg bg-qn-inset px-4 py-3">
      {name && <span className="min-w-0 break-words text-ui text-qn-muted">{name}</span>}
      <strong className="font-mono text-2xl font-semibold tracking-wider text-qn-text">{formatJoinCode(code)}</strong>
    </div>
  )
}

/** 登录 Hub 后发现已有账户时显示，自动发出申请。离开页面即撤回。 */
export function JoinAccount({ onJoined }: { onJoined: (status: AccountStatus) => void }) {
  const [ticket, setTicket] = useState<AccountJoinTicket | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)
  const disposed = useRef(false)

  async function request() {
    setError(null)
    setStopped(false)
    try {
      const next = await call('account.requestJoin')
      if (disposed.current) await call('account.cancelJoin')
      else setTicket(next)
    } catch (reason) {
      if (disposed.current) return
      setError(describe(reason))
      setStopped(true)
    }
  }

  async function confirm() {
    setWaiting(true)
    try {
      const status = await call('account.confirmJoin', { autostart: true })
      if (!disposed.current) onJoined(status)
    } catch (reason) {
      if (disposed.current) return
      if (!(reason instanceof BackendCallError && reason.code === 'cancelled')) setError(describe(reason))
      setTicket(null)
      setStopped(true)
    } finally {
      if (!disposed.current) setWaiting(false)
    }
  }

  function cancel() {
    setTicket(null)
    setStopped(true)
    void call('account.cancelJoin').catch(() => undefined)
  }

  useEffect(() => {
    disposed.current = false
    void request()
    return () => {
      disposed.current = true
      void call('account.cancelJoin').catch(() => undefined)
    }
    // 只在出现时自动申请一次，之后由用户重试。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="space-y-3">
      {error && <ErrorNote message={error} />}
      {!ticket && !stopped && <Spinner label={t('正在联系原来的电脑')} />}
      {stopped && <button className="qn-button" type="button" onClick={() => void request()}>{t('重新申请加入')}</button>}
      {ticket && <>
        <p role="status" className="text-ui text-qn-text">
          {waiting ? t('正在等待原来的电脑允许…') : t('原来的电脑上会弹出一组数字，和这里一致才继续。不一致时请取消。')}
        </p>
        {ticket.peers.map((peer) => <JoinCode key={peer.code} name={peer.name} code={peer.code} />)}
        <div className="flex gap-2">
          <button className="qn-button-subtle" type="button" onClick={cancel}>{t('取消')}</button>
          {!waiting && <button className="qn-button" type="button" onClick={() => void confirm()}>{t('数字一致，加入')}</button>}
        </div>
      </>}
    </div>
  )
}

/** 其他设备申请加入时弹出。逐个处理，过期或对方撤回后自动关闭。 */
export function JoinRequestDialog() {
  const [requests, setRequests] = useState<AccountJoinPrompt[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notified = useRef(new Set<string>())
  const request = requests[0]

  useEffect(() => {
    const apply = (status: AccountStatus) => setRequests((status.joinRequests ?? []).filter((item) => item.expiresAt > Date.now()))
    // 网页工作台没有账户接口。
    const load = () => void call('account.status').then(apply).catch(() => undefined)
    load()
    const stop = on('account.changed', apply)
    const stopRestart = onBackendRestart(load)
    return () => {
      stop()
      stopRestart()
    }
  }, [])

  useEffect(() => {
    setError(null)
    if (!request) return
    if (!notified.current.has(request.id)) {
      notified.current.add(request.id)
      if (!document.hasFocus()) window.qn?.showChatNotification(t('打开 QingCode 核对数字后再允许'), t('「{name}」申请加入账户', { name: request.name }))
    }
    const timer = window.setTimeout(() => setRequests((list) => list.filter((item) => item.id !== request.id)), Math.max(0, request.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [request?.id])

  if (!request) return null
  const answer = async (allow: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      setRequests((await call('account.answerJoin', { id: request.id, allow })).joinRequests ?? [])
    } catch (reason) {
      setError(describe(reason))
      // 拒绝一份已失效的申请没有可重试的，直接关掉。
      if (!allow) setRequests((list) => list.filter((item) => item.id !== request.id))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={t('「{name}」申请加入账户', { name: request.name })}
      width="max-w-md"
      onClose={() => void answer(false)}
      footer={
        <div className="flex justify-end gap-2">
          {/* 默认焦点放在「拒绝」，避免误按回车放行。 */}
          <button className="qn-button-subtle" type="button" autoFocus disabled={busy} onClick={() => void answer(false)}>{t('拒绝')}</button>
          <button className="qn-button" type="button" disabled={busy} onClick={() => void answer(true)}>{t('数字一致，允许')}</button>
        </div>
      }
    >
      <div className="space-y-3 text-ui leading-5 text-qn-text">
        {error && <ErrorNote message={error} />}
        <p>{request.kind === 'phone' ? t('核对手机上显示的数字，两边一致再允许。') : t('核对那台电脑上显示的数字，两边一致再允许。')}</p>
        <JoinCode code={request.code} />
        <p className="text-ui-sm text-qn-muted">{request.kind === 'phone'
          ? t('允许后，它可以打开账户里所有设备上的项目。不是你本人在操作时请拒绝。')
          : t('允许后，它可以使用和管理账户里的所有设备。不是你本人在操作时请拒绝。')}</p>
      </div>
    </Modal>
  )
}
