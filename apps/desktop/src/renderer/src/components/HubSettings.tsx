import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { t, translateMessage } from '@qn/codex-client'
import { Copy, ExternalLink, Link2, Monitor, RotateCw, Smartphone, type LucideIcon } from 'lucide-react'
import { githubRepositoryUrl } from '../../../../../../packages/protocol/src/appUpdates'
import type { AccountAutoCreateResult, HubDevice, HubPairingInfo, HubStatus } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { deviceSource, formatDeviceTime } from '../lib/mobileSettings'
import { useMobile } from '../store/mobile'
import { ConnectionQr } from './ConnectionQr'
import { FormField } from './FormField'
import { HubWebSettings } from './HubWebSettings'
import { PhoneGuide } from './PhoneGuide'
import { SwitchField } from '../features/settings/fields'
import { Badge, EmptyState, ErrorNote, IconButton, Spinner } from './ui'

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

/** 在线状态跟随名称，右侧只留操作，电脑与手机行的按钮因此始终对齐。 */
function HubDeviceRow({ icon: Icon, name, detail, online, busy, confirming, onConfirming, onRevoke }: {
  icon: LucideIcon
  name: ReactNode
  detail: string
  online: boolean
  busy: boolean
  confirming: boolean
  onConfirming: (confirming: boolean) => void
  onRevoke: () => void
}) {
  const action = 'qn-button-subtle qn-button-sm shrink-0'
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg bg-qn-inset px-3 py-2">
      <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 break-words text-ui">{name}</span>
          <Badge tone={online ? 'ok' : 'muted'}>{online ? t('在线') : t('离线')}</Badge>
        </div>
        <div className="break-words text-ui-sm text-qn-muted">{detail}</div>
      </div>
      {confirming ? (
        <div className="flex items-center gap-1.5">
          <button className={action} type="button" onClick={() => onConfirming(false)}>{t('取消')}</button>
          <button className={`${action} text-qn-danger`} type="button" disabled={busy} onClick={onRevoke}>{t('确认撤销')}</button>
        </div>
      ) : <button className={`${action} text-qn-danger`} type="button" disabled={busy} onClick={() => onConfirming(true)}>{t('撤销')}</button>}
    </li>
  )
}

export function HubSettings({ onOpenAccount }: { onOpenAccount: () => void }) {
  const phones = useMobile((state) => state.devices)
  const [status, setStatus] = useState<HubStatus | null>(null)
  const [devices, setDevices] = useState<HubDevice[]>([])
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const [pairing, setPairing] = useState<HubPairingInfo | null>(null)
  const [knownPhones, setKnownPhones] = useState<string[]>([])
  const [pairNotice, setPairNotice] = useState<'paired' | 'expired' | null>(null)
  // 首次配对完成后保留引导显示结果，下次进入页面不再出现。
  const [guiding, setGuiding] = useState(false)
  const [copied, setCopied] = useState(false)
  const [showManualCopy, setShowManualCopy] = useState(false)
  const [accountNotice, setAccountNotice] = useState<AccountAutoCreateResult | { error: string } | null>(null)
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
    const timer = window.setTimeout(() => {
      setPairing(null)
      setPairNotice('expired')
    }, PAIRING_LIFETIME_MS)
    return () => window.clearTimeout(timer)
  }, [pairing])

  useEffect(() => {
    // 配对码用过即失效，出现新手机后收起二维码并告知结果。
    if (!pairing || phones.every((phone) => knownPhones.includes(phone.id))) return
    setPairing(null)
    setPairNotice('paired')
  }, [pairing, phones, knownPhones])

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
      setGuiding(true)
      // Hub 已经登录成功，自动创建账户失败时只提示，可在「我的设备」手动创建。
      try {
        setAccountNotice((await call('account.autoCreate', { autostart: true })).result)
      } catch (error) {
        setAccountNotice({ error: describe(error) })
      }
    })
  }

  function generatePairing() {
    void perform(async () => {
      // 先取最新名单作基准，避免把早已配对的手机当成刚连上的。
      const paired = await call('mobile.devices')
      const info = await call('mobile.hubPairingInfo')
      setKnownPhones(paired.map((phone) => phone.id))
      useMobile.setState({ devices: paired })
      if (!paired.length) setGuiding(true)
      setPairNotice(null)
      setPairing(info)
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
  const showGuide = status && (!status.endpoint || guiding || phones.length === 0)
  const guideSteps = [
    { text: t('在这台电脑上粘贴登录码，登录 Hub。'), done: !!status?.endpoint },
    { text: t('打开「通过 Hub 共享这台电脑」，再点「生成配对信息」。'), done: !!pairing },
    { text: t('在手机上打开 QingCode，点「扫码连接」，5 分钟内对准二维码。手机无需登录 Hub。'), done: false },
  ]
  return (
    <div className="space-y-4">
      {error && <ErrorNote message={error} onClose={() => setError(null)} />}
      {refreshError && <ErrorNote message={refreshError} onRetry={() => setRefreshId((value) => value + 1)} />}
      {!status && !refreshError && <Spinner label={t('正在加载 QingCode Hub')} />}
      {!status?.endpoint && status?.error && <ErrorNote message={translateMessage(status.error)} />}
      {showGuide && (
        <PhoneGuide steps={guideSteps} paired={pairNotice === 'paired'}>
          {!status.endpoint ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{t('还没有登录码？向 Hub 管理员索取，或自行部署。')}</span>
              <button type="button" className="inline-flex items-center gap-1 text-qn-accent hover:underline"
                onClick={() => window.open(`${githubRepositoryUrl}/blob/test/apps/hub/README.md`, '_blank', 'noopener,noreferrer')}>
                {t('Hub 配置指南与 AI 提示词（GitHub）')}
                <ExternalLink size={14} aria-hidden />
              </button>
            </div>
          ) : status.enabled && status.web && t('iPhone 请用下面的「Hub 手机网页版」。')}
        </PhoneGuide>
      )}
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
          <p className="text-ui-sm text-qn-muted">{t('首次登录会自动创建「我的设备」账户，并让这台电脑在登录系统后自动上线，可随时关闭。')}</p>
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
              setPairNotice(null)
              setAccountNotice(null)
            })}>{t('退出登录')}</button>
          </div>

          {accountNotice && accountNotice !== 'joined' && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-qn-inset px-3 py-2 text-ui-sm" role="status">
              <span className={`min-w-0 flex-1 ${accountNotice === 'created' ? 'text-qn-ok' : 'text-qn-warn'}`}>
                {accountNotice === 'created' ? t('已创建「我的设备」账户，配对过的手机连上后会自动加入。')
                  : accountNotice === 'exists' ? t('这个 Hub 上已有账户。请在原来的电脑上生成加入链接，再到「我的设备」粘贴加入。')
                    : accountNotice === 'unverified' ? t('有电脑离线，无法确认这个 Hub 上是否已有账户。没有的话，请到「我的设备」手动创建。')
                      : t('未能自动创建账户：{message}', { message: accountNotice.error })}
              </span>
              <button className="qn-button-subtle qn-button-sm shrink-0" type="button" onClick={onOpenAccount}>{t('打开「我的设备」')}</button>
            </div>
          )}

          <section className="space-y-2" aria-label={t('公网访问')}>
            <SwitchField
              label={t('通过 Hub 共享这台电脑')}
              checked={status.enabled}
              disabled={busy}
              onChange={(enabled) => void perform(async () => {
                setStatus(await call('mobile.hubSetEnabled', { enabled }))
              })}
              badge={(
                <Badge tone={connection === 'online' ? 'ok' : connection === 'revoked' ? 'danger' : 'muted'}>
                  {STATUS_LABELS[connection]()}
                </Badge>
              )}
            />
            {status.error && <ErrorNote message={translateMessage(status.error)} />}
            {!status.enabled && <p className="text-ui-sm text-qn-muted">{t('开启后即可生成配对信息，让手机从任意网络连接这台电脑。')}</p>}
            {status.address && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all font-mono text-ui-sm text-qn-muted" aria-label={t('公网地址')}>{status.address}</span>
                <button className="qn-button" type="button" disabled={busy || connection === 'offline'}
                  onClick={generatePairing}>
                  {pairing ? t('重新生成配对信息') : t('生成配对信息')}
                </button>
              </div>
            )}
            {pairNotice && !(showGuide && pairNotice === 'paired') && <p role="status" className={`text-ui-sm ${pairNotice === 'paired' ? 'text-qn-ok' : 'text-qn-warn'}`}>
              {pairNotice === 'paired' ? t('手机连上了，现在可以在手机上继续对话') : t('配对信息已过期，请重新生成。')}
            </p>}
            {pairing && (
              <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                {pairing.rows.length > 0 && <ConnectionQr label={t('Hub 手机配对二维码')} rows={pairing.rows} />}
                <p className="text-ui-sm text-qn-text">{t('用手机 QingCode 扫码，或复制后在手机上从剪贴板导入。手机无需登录 Hub。')}</p>
                <p className="text-ui-sm text-qn-muted">{t('此信息仅用于 Hub，5 分钟内有效，只能用一次。连接另一台手机时请重新生成。')}</p>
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
                  <HubDeviceRow key={device.id} icon={Monitor} online={device.online} busy={busy}
                    name={<>{device.user && <span className="text-qn-muted">@{device.user} </span>}{device.id === status.deviceId ? t('{name}（本机）', { name: device.name }) : device.name}</>}
                    detail={t('已传输 {size}', { size: traffic(device.bytes) })}
                    confirming={confirmRevoke === device.id}
                    onConfirming={(confirming) => setConfirmRevoke(confirming ? device.id : null)}
                    onRevoke={() => void perform(async () => {
                      setStatus(await call('mobile.hubRevoke', { id: device.id }))
                      setDevices((items) => items.filter((item) => item.id !== device.id))
                      setConfirmRevoke(null)
                    })} />
                ))}
                {[...phones].sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt).map((phone) => (
                  <HubDeviceRow key={phone.id} icon={Smartphone} online={phone.online} busy={busy}
                    name={translateMessage(phone.name)}
                    detail={t('最近在线 {seen} · {source}', { seen: formatDeviceTime(phone.lastSeenAt), source: deviceSource(phone.lastIp) })}
                    confirming={confirmRevoke === phone.id}
                    onConfirming={(confirming) => setConfirmRevoke(confirming ? phone.id : null)}
                    onRevoke={() => void perform(async () => {
                      await call('mobile.revokeDevice', { id: phone.id })
                      useMobile.setState((state) => ({ devices: state.devices.filter((item) => item.id !== phone.id) }))
                      setConfirmRevoke(null)
                    })} />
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
