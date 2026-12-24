import { useEffect, useState, type MouseEvent } from 'react'
import { t, translateMessage } from '@qn/codex-client'
import { Copy, Link2 } from 'lucide-react'
import type { HubDevice, HubPairingInfo, HubStatus } from '../../../shared/backendApi'
import { SwitchField } from '../features/settings/fields'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { ConnectionQr } from './ConnectionQr'
import { Disclosure } from './DeviceRow'
import { HubWebSettings } from './HubWebSettings'
import { Badge, ErrorNote } from './ui'

const REFRESH_MS = 5000
const STATUS_LABELS: Record<HubStatus['connection'], () => string> = {
  disabled: () => t('共享已关闭'),
  connecting: () => t('连接中'),
  online: () => t('在线'),
  offline: () => t('重连中'),
  revoked: () => t('访问被拒绝'),
}

/** Hub 状态、Hub 上的登记和本机配对的手机。操作进行中暂停刷新，避免旧结果盖掉新状态。 */
export function useHub(busy: boolean, refreshId: number) {
  const [status, setStatus] = useState<HubStatus | null>(null)
  const [devices, setDevices] = useState<HubDevice[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (busy) return
    let disposed = false
    let refreshing = false
    async function refresh() {
      if (refreshing) return
      refreshing = true
      try {
        const next = await call('mobile.hubStatus')
        if (disposed) return
        setStatus(next)
        // 手机只登记在本机，Hub 不可达时也照常显示。
        const paired = await call('mobile.devices')
        if (disposed) return
        useMobile.setState({ devices: paired })
        const list = next.endpoint ? await call('mobile.hubDevices') : []
        if (disposed) return
        setDevices(list)
        setError(null)
      } catch (reason) {
        if (!disposed) setError(reason instanceof Error ? translateMessage(reason.message) : t('Hub 请求失败。'))
      } finally {
        refreshing = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [busy, refreshId])

  return { status, setStatus, devices, setDevices, error }
}

/** 已登录的 Hub：一行地址加共享开关。 */
export function HubBar({ status, devices, busy, onEnabled, onLogout }: {
  status: HubStatus; devices: HubDevice[]; busy: boolean; onEnabled: (enabled: boolean) => void; onLogout: () => void
}) {
  const online = status.enabled && status.address && devices.some((device) => device.id === status.deviceId && device.online)
  const connection = online ? 'online' : status.connection
  return (
    <section className="space-y-2 rounded-lg bg-qn-inset px-3 py-2" aria-label="QingCode Hub">
      <div className="flex flex-wrap items-center gap-2 text-ui">
        <Link2 size={16} className="shrink-0 text-qn-accent" aria-hidden />
        <span>QingCode Hub</span>
        <span className="min-w-0 flex-1 break-all font-mono text-ui-sm text-qn-muted">{status.endpoint}</span>
        <button className="qn-button-subtle qn-button-sm shrink-0" type="button" disabled={busy} onClick={onLogout}>{t('退出登录')}</button>
      </div>
      <SwitchField label={t('通过 Hub 共享这台电脑')} checked={status.enabled} disabled={busy} onChange={onEnabled}
        badge={<Badge tone={connection === 'online' ? 'ok' : connection === 'revoked' ? 'danger' : 'muted'}>{STATUS_LABELS[connection]()}</Badge>} />
      {status.error && <ErrorNote message={translateMessage(status.error)} />}
    </section>
  )
}

/** 添加手机：一枚单次配对码，手机扫码或粘贴。 */
export function PhonePairing({ status, pairing, busy, note, onRegenerate }: {
  status: HubStatus; pairing: HubPairingInfo | null; busy: boolean; note?: string; onRegenerate: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  useEffect(() => {
    setCopied(false)
    setManual(false)
  }, [pairing])
  async function copy(event: MouseEvent<HTMLButtonElement>) {
    if (!pairing) return
    const ok = await copyText(translateMessage(pairing.text), event.currentTarget)
    setCopied(ok)
    setManual(!ok)
  }
  return (
    <>
      {pairing && (
        <>
          {pairing.rows.length > 0 && <ConnectionQr label={t('Hub 手机配对二维码')} rows={pairing.rows} />}
          <p className="text-ui-sm text-qn-text">{t('用手机 QingCode 扫码，或复制后在手机上从剪贴板导入。手机无需登录 Hub。')}</p>
          {note && <p className="text-ui-sm text-qn-text">{note}</p>}
          <p className="text-ui-sm text-qn-muted">{t('5 分钟内有效，只能用一次。连接另一台手机时请重新生成。')}</p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {pairing && <button className="qn-button flex items-center gap-1.5" type="button" onClick={(event) => void copy(event)}>
          <Copy size={14} aria-hidden /> {copied ? t('已复制配对信息') : t('复制配对信息')}
        </button>}
        <button className="qn-button-subtle" type="button" disabled={busy} onClick={onRegenerate}>{pairing ? t('重新生成') : t('生成配对信息')}</button>
      </div>
      {manual && pairing && <textarea aria-label={t('配对信息')} className="qn-input h-28 resize-none font-mono text-ui-sm"
        readOnly value={translateMessage(pairing.text)} onFocus={(event) => event.currentTarget.select()} />}
      {status.enabled && status.web && <Disclosure title={t('iPhone 或浏览器')}><HubWebSettings web={status.web} /></Disclosure>}
    </>
  )
}
