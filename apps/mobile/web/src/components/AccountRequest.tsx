import { formatJoinCode, t } from '@qn/codex-client'
import { useEffect, useRef, useState } from 'react'
import { cancelJoin, confirmJoin, requestJoin, type JoinTicket } from '../accountRequest'
import { errorCode, friendlyError } from '../state'
import { useApp } from '../store'
import { Button, Loading, Note } from './ui'

/** 登录 Hub 后申请加入账户。auto 表示刚登录，直接发出申请。 */
export function AccountRequest({ auto, onJoined }: { auto: boolean; onJoined: () => void }) {
  const [ticket, setTicket] = useState<JoinTicket | null>(null)
  const [state, setState] = useState<'idle' | 'requesting' | 'checking' | 'waiting'>('idle')
  const [error, setError] = useState<string | null>(null)
  const disposed = useRef(false)

  async function request() {
    setState('requesting')
    setError(null)
    try {
      const next = await requestJoin()
      if (disposed.current) return void cancelJoin()
      setTicket(next)
      setState('checking')
    } catch (err) {
      if (disposed.current) return
      setError(friendlyError(err, t('加入失败，请重试。')))
      setState('idle')
    }
  }

  async function confirm() {
    setState('waiting')
    try {
      await confirmJoin()
      if (disposed.current) return
      useApp.setState({ page: 'connections' })
      onJoined()
    } catch (err) {
      if (disposed.current) return
      if (errorCode(err) !== 'cancelled') setError(friendlyError(err, t('加入失败，请重试。')))
      setTicket(null)
      setState('idle')
    }
  }

  function cancel() {
    setTicket(null)
    setState('idle')
    void cancelJoin()
  }

  useEffect(() => {
    disposed.current = false
    if (auto) void request()
    return () => {
      disposed.current = true
      void cancelJoin()
    }
    // 只在刚登录后自动申请一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <section className="space-y-3" aria-label={t('加入我的设备')}>
      {error && <div role="alert"><Note message={error} tone="error" onClose={() => setError(null)} /></div>}
      {state === 'requesting' && <Loading text={t('正在联系你的电脑…')} />}
      {state === 'idle' && <>
        <p className="text-sm text-qn-muted">{t('加入后，这台手机可以直接打开账户里所有设备上的项目。需要在一台电脑上点允许。')}</p>
        <Button variant="primary" className="w-full" onClick={() => void request()}>{t('申请加入我的设备')}</Button>
      </>}
      {ticket && (state === 'checking' || state === 'waiting') && <>
        <p className="text-sm">{state === 'checking'
          ? t('看电脑上弹出的数字，和这里一致才继续。不一致时请取消。')
          : t('正在等待电脑允许…')}</p>
        <ul className="space-y-2">
          {ticket.peers.map((peer) => (
            <li key={peer.code} className="qn-join-code">
              <span className="min-w-0 break-words text-sm text-qn-muted">{peer.name}</span>
              <strong className="qn-mono">{formatJoinCode(peer.code)}</strong>
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          <Button className="flex-1" onClick={cancel}>{t('取消')}</Button>
          {state === 'checking' && <Button className="flex-1" variant="primary" onClick={() => void confirm()}>{t('数字一致，加入')}</Button>}
        </div>
      </>}
    </section>
  )
}
