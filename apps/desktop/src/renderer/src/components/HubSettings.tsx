import { useEffect, useState, type MouseEvent } from 'react'
import { t, translateMessage } from '@qn/codex-client'
import { Copy, Link2, Monitor, RotateCw, Smartphone } from 'lucide-react'
import type { HubDevice, HubPairingInfo, HubStatus } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { deviceSource, formatDeviceTime } from '../lib/mobileSettings'
import { useMobile } from '../store/mobile'
import { ConnectionQr } from './ConnectionQr'
import { FormField } from './FormField'
import { HubWebSettings } from './HubWebSettings'
import { Badge, Checkbox, EmptyState, ErrorNote, IconButton, Spinner } from './ui'

const PAIRING_LIFETIME_MS = 5 * 60 * 1000
const DEVICE_REFRESH_MS = 5000
const STATUS_LABELS: Record<HubStatus['connection'], () => string> = {
  disabled: () => t('共享已关闭'),
  connecting: () => t('连接中'),
  online: () => t('在线'),
  offline: () => t('重连中'),
  revoked: () => t('访问被拒绝'),
}

function describe(error: unknown): string {
  return error instanceof Error ? translateMessage(error.message) : t('Hub 请求失败。')
}

function traffic(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length)
  return `${(bytes / 1024 ** exponent).toFixed(1)} ${units[exponent - 1]}`
}

export function HubSettings() {
  const phones = useMobile((state) => state.devices)
  const [status, setStatus] = useState<HubStatus | null>(null)
  const [devices, setDevices] = useState<HubDevice[]>([])
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const [pairing, setPairing] = useState<HubPairingInfo | null>(null)
  const [copied, setCopied] = useState(false)
  const [showManualCopy, setShowManualCopy] = useState(false)
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null)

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
        if (next.endpoint) {
          // 手机只登记在本机，Hub 不可达时也照常显示。
          const paired = await call('mobile.devices')
          if (disposed) return
          useMobile.setState({ devices: paired })
        }
        const list = next.endpoint ? await call('mobile.hubDevices') : []
        if (disposed) return
        setDevices(list)
        setRefreshError(null)
      } catch (error) {
        if (!disposed) setRefreshError(describe(error))
      } finally {
        refreshing = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), DEVICE_REFRESH_MS)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [busy, refreshId])

  useEffect(() => {
    setPairing(null)
  }, [status?.address])

  useEffect(() => {
    setCopied(false)
    setShowManualCopy(false)
    if (!pairing) return
    const timer = window.setTimeout(() => setPairing(null), PAIRING_LIFETIME_MS)
    return () => window.clearTimeout(timer)
  }, [pairing])

  async function perform(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (error) {
      setError(describe(error))
    } finally {
      setBusy(false)
    }
  }

  function login() {
    void perform(async () => {
      setStatus(await call('mobile.hubLogin', { code }))
      setCode('')
    })
  }

  async function copyPairing(event: MouseEvent<HTMLButtonElement>) {
    if (!pairing) return
    const ok = await copyText(translateMessage(pairing.text), event.currentTarget)
    setCopied(ok)
    setShowManualCopy(!ok)
  }

  const currentOnline = status?.enabled && status.address && devices.some((device) => device.id === status.deviceId && device.online)
  const connection = currentOnline ? 'online' : status?.connection ?? 'disabled'
  return (
    <div className="space-y-4">
      {error && <ErrorNote message={error} onClose={() => setError(null)} />}
      {refreshError && <ErrorNote message={refreshError} onRetry={() => setRefreshId((value) => value + 1)} />}
      {!status && !refreshError && <Spinner label={t('正在加载 QingCode Hub')} />}
      {!status?.endpoint && status?.error && <ErrorNote message={translateMessage(status.error)} />}
      {status && !status.endpoint && (
        <div className="space-y-3">
          <FormField label={t('Hub 登录码')} hint={t('粘贴自托管 QingCode Hub 提供的登录码。')}>
            {(control) => <input {...control} type="password" autoComplete="off" className="qn-input"
              placeholder="qnhub://login?…" maxLength={2048} value={code} disabled={busy}
              onChange={(event) => setCode(event.target.value)} onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                if (code.trim()) login()
              }} />}
          </FormField>
          <button className="qn-button" type="button" disabled={busy || !code.trim()} onClick={login}>{t('登录')}</button>
        </div>
      )}
      {status?.endpoint && (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-qn-inset px-3 py-2 text-ui">
            <Link2 size={16} className="shrink-0 text-qn-accent" aria-hidden />
            <span className="min-w-0 flex-1 break-all font-mono">{status.endpoint}</span>
            <button className="qn-button-subtle" type="button" disabled={busy} onClick={() => void perform(async () => {
              setStatus(await call('mobile.hubLogout'))
              setDevices([])
              setConfirmRevoke(null)
            })}>{t('退出登录')}</button>
          </div>

          <section className="space-y-2" aria-label={t('公网访问')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Checkbox checked={status.enabled} disabled={busy} onChange={(enabled) => void perform(async () => {
                setStatus(await call('mobile.hubSetEnabled', { enabled }))
              })}>{t('通过 Hub 共享这台电脑')}</Checkbox>
              <Badge tone={connection === 'online' ? 'ok' : connection === 'revoked' ? 'danger' : 'muted'}>
                {STATUS_LABELS[connection]()}
              </Badge>
            </div>
            {status.error && <ErrorNote message={translateMessage(status.error)} />}
            {status.address && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all font-mono text-ui-sm text-qn-muted" aria-label={t('公网地址')}>{status.address}</span>
                <button className="qn-button" type="button" disabled={busy || connection === 'offline'}
                  onClick={() => void perform(async () => setPairing(await call('mobile.hubPairingInfo')))}>
                  {pairing ? t('重新生成配对信息') : t('生成配对信息')}
                </button>
              </div>
            )}
            {pairing && (
              <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                {pairing.rows.length > 0 && <ConnectionQr label={t('Hub 手机配对二维码')} rows={pairing.rows} />}
                <p className="text-ui-sm text-qn-muted">{t('此配对信息 5 分钟内有效，仅可使用一次。')}</p>
                <button className="qn-button flex items-center gap-1.5" type="button" onClick={(event) => void copyPairing(event)}>
                  <Copy size={14} aria-hidden /> {copied ? t('已复制配对信息') : t('复制配对信息')}
                </button>
                {showManualCopy && <textarea aria-label={t('配对信息')} className="qn-input h-28 resize-none font-mono text-ui-sm"
                  readOnly value={translateMessage(pairing.text)} onFocus={(event) => event.currentTarget.select()} />}
              </div>
            )}
          </section>

          {status.enabled && <HubWebSettings web={status.web} />}

          <section className="space-y-2" aria-label={t('Hub 设备')}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ui font-medium text-qn-text">{t('Hub 设备')}</h3>
              <IconButton label={t('刷新 Hub 设备')} className="h-7 w-7" disabled={busy}
                onClick={() => setRefreshId((value) => value + 1)}><RotateCw size={14} /></IconButton>
            </div>
            <p className="text-ui-sm text-qn-muted">{t('包含此 Hub 账号的电脑，以及与本机配对的手机。撤销手机会同时取消 Hub 和直连访问。')}</p>
            {devices.length === 0 && <EmptyState>{t('此 Hub 账号还没有注册电脑。')}</EmptyState>}
            {(devices.length > 0 || phones.length > 0) && (
              <ul className="space-y-1.5">
                {devices.map((device) => (
                  <li key={device.id} className="flex flex-wrap items-center gap-3 rounded-lg bg-qn-inset px-3 py-2">
                    <Monitor size={16} className="shrink-0 text-qn-muted" aria-hidden />
                    <div className="min-w-0 flex-1 break-words">
                      <div className="text-ui">{device.user && <span className="text-qn-muted">@{device.user} </span>}{device.id === status.deviceId ? t('{name}（本机）', { name: device.name }) : device.name}</div>
                      <div className="text-ui-sm text-qn-muted">{t('已传输 {size}', { size: traffic(device.bytes) })}</div>
                    </div>
                    <Badge tone={device.online ? 'ok' : 'muted'}>{device.online ? t('在线') : t('离线')}</Badge>
                    {confirmRevoke === device.id ? (
                      <div className="flex items-center gap-1.5">
                        <button className="qn-button-subtle" type="button" onClick={() => setConfirmRevoke(null)}>{t('取消')}</button>
                        <button className="qn-button-subtle text-qn-danger" type="button" disabled={busy} onClick={() => void perform(async () => {
                          setStatus(await call('mobile.hubRevoke', { id: device.id }))
                          setDevices((items) => items.filter((item) => item.id !== device.id))
                          setConfirmRevoke(null)
                        })}>{t('确认撤销')}</button>
                      </div>
                    ) : <button className="qn-button-subtle text-qn-danger" type="button" disabled={busy}
                      onClick={() => setConfirmRevoke(device.id)}>{t('撤销')}</button>}
                  </li>
                ))}
                {[...phones].sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt).map((phone) => (
                  <li key={phone.id} className="flex flex-wrap items-center gap-3 rounded-lg bg-qn-inset px-3 py-2">
                    <Smartphone size={16} className="shrink-0 text-qn-muted" aria-hidden />
                    <div className="min-w-0 flex-1 break-words">
                      <div className="text-ui">{translateMessage(phone.name)}</div>
                      <div className="text-ui-sm text-qn-muted">
                        {t('最近在线 {seen} · {source}', { seen: formatDeviceTime(phone.lastSeenAt), source: deviceSource(phone.lastIp) })}
                      </div>
                    </div>
                    <Badge tone={phone.online ? 'ok' : 'muted'}>{phone.online ? t('在线') : t('离线')}</Badge>
                    {confirmRevoke === phone.id ? (
                      <div className="flex items-center gap-1.5">
                        <button className="qn-button-subtle" type="button" onClick={() => setConfirmRevoke(null)}>{t('取消')}</button>
                        <button className="qn-button-subtle text-qn-danger" type="button" disabled={busy} onClick={() => void perform(async () => {
                          await call('mobile.revokeDevice', { id: phone.id })
                          useMobile.setState((state) => ({ devices: state.devices.filter((item) => item.id !== phone.id) }))
                          setConfirmRevoke(null)
                        })}>{t('确认撤销')}</button>
                      </div>
                    ) : <button className="qn-button-subtle text-qn-danger" type="button" disabled={busy}
                      onClick={() => setConfirmRevoke(phone.id)}>{t('撤销')}</button>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      {busy && <Spinner label={t('正在更新 QingCode Hub')} />}
    </div>
  )
}
