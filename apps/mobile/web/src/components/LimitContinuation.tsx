import { Clock3 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { continuationConfirmation, continuationStatus, t } from '@qn/codex-client'
import type { LimitContinuation as Continuation, LimitContinuationChangedEvent } from '@qn/protocol'
import { serverRpc } from '../client'
import { friendlyError } from '../state'
import { onServerEvt } from '../store'
import type { Connection } from '../types'
import { Button, Dialog, Note } from './ui'

export function LimitContinuation({ connection, targetId, agent, threadId, cwd }: {
  connection: Connection
  targetId: string
  agent: 'codex' | 'claude'
  threadId: string
  cwd?: string
}) {
  const [record, setRecord] = useState<Continuation | null>(null)
  const [confirm, setConfirm] = useState<Continuation>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const refreshContinuation = useRef<() => void>(() => undefined)

  useEffect(() => {
    let disposed = false
    let revision = 0
    const load = () => {
      const request = ++revision
      void serverRpc<Continuation | null>(connection, {
        targetId, method: 'schedule.continuation.get', params: { agent, threadId },
      }).then((value) => {
        if (!disposed && revision === request) setRecord(value)
      }, () => undefined)
    }
    const off = onServerEvt((desktop, target, name, payload) => {
      if (desktop !== connection.id || target !== targetId || name !== 'schedule.continuation.changed') return
      const event = payload as LimitContinuationChangedEvent | undefined
      if (event?.agent === agent && event.threadId === threadId) load()
    })
    refreshContinuation.current = load
    load()
    return () => { disposed = true; off(); refreshContinuation.current = () => undefined }
  }, [connection, targetId, agent, threadId])

  useEffect(() => {
    if (record?.status !== 'scheduled') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [record?.status])

  async function change(enable?: Continuation): Promise<void> {
    setPending(true)
    setError('')
    try {
      if (enable && cwd && enable.resetsAt !== null) {
        await serverRpc<Continuation>(connection, { targetId, method: 'schedule.continuation.enable',
          params: { agent, threadId, cwd, turnId: enable.turnId, resetsAt: enable.resetsAt } })
        setConfirm(undefined)
      } else if (record) {
        await serverRpc<Continuation | null>(connection, { targetId, method: 'schedule.continuation.cancel',
          params: { agent, threadId, turnId: record.turnId } })
      }
    } catch (err) {
      setError(friendlyError(err, t('定时任务请求失败')))
    } finally {
      setPending(false)
      refreshContinuation.current()
    }
  }

  if (!record) return null
  return <div className="border-t border-qn-divider bg-qn-panel px-3 py-2">
    <div className="flex items-center gap-2 text-sm text-qn-muted">
      <Clock3 size={15} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{continuationStatus(record, now)}</span>
      {record.status === 'available' && record.sendAt !== null && cwd && <Button variant="ghost"
        onClick={() => { setError(''); setConfirm(record) }}>{t('重置后继续')}</Button>}
      {record.status === 'scheduled' && <Button variant="ghost" disabled={pending}
        onClick={() => void change()}>{t('取消')}</Button>}
    </div>
    {error && !confirm && <Note tone="error" message={error} />}
    {confirm?.sendAt != null && <Dialog title={t('重置后继续')} onClose={() => { if (!pending) setConfirm(undefined) }}>
      <div className="space-y-3">
        <p>{continuationConfirmation(confirm.sendAt)}</p>
        <p className="text-qn-muted">{t('对话空闲后最多发送一次，可以提前取消。')}</p>
        {error && <Note tone="error" message={error} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={pending} onClick={() => setConfirm(undefined)}>{t('取消')}</Button>
          <Button variant="primary" disabled={pending || record.turnId !== confirm.turnId || record.status !== 'available'}
            onClick={() => void change(confirm)}>{t('开启本次继续')}</Button>
        </div>
      </div>
    </Dialog>}
  </div>
}
