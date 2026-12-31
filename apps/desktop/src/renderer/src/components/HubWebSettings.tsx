import { useMemo, useState, type ReactNode } from 'react'
import { encodeWebQr, t } from '@qn/codex-client'
import { Copy, ExternalLink, Globe, Laptop, QrCode, Smartphone } from 'lucide-react'
import type { HubDevice, HubStatus } from '../../../shared/backendApi'
import { WORKBENCH_PATH } from '../../../shared/workbench'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { ConnectionQr } from './ConnectionQr'
import { Badge } from './ui'

function unavailable(status: HubStatus, device?: HubDevice): string {
  if (!status.endpoint) return t('登录 Hub 后，开启这台电脑的共享。')
  if (!status.enabled) return t('请开启「通过 Hub 共享这台电脑」。')
  if (status.connection === 'revoked') return t('共享已被撤销，请重新开启共享。')
  if (!status.address || (status.connection !== 'online' && !device?.online)) return t('正在等待这台电脑连接 Hub。')
  if (!status.web) return t('请在 Hub 上为这台电脑配置网页访问。')
  if (!device?.webHttp && !status.web.origin.startsWith('https:')) {
    if (!device) return t('正在检查 Hub 网页支持。')
    if (status.web.ip) return t('请升级 Hub，并在启动参数中添加 --web-device {id}。', { id: device.id })
    return t('请升级 Hub 服务端以支持 HTTP 网页访问。')
  }
  return ''
}

function WebLink({ desktop, link }: { desktop: boolean; link: string }) {
  const [qr, setQr] = useState(false)
  const [copied, setCopied] = useState<boolean>()
  const rows = useMemo(() => qr && link ? encodeWebQr(link) : null, [qr, link])
  const Icon = desktop ? Laptop : Smartphone
  const label = desktop ? t('电脑网页版') : t('手机网页版')
  const button = 'qn-button-subtle qn-button-sm inline-flex items-center gap-1'
  return (
    <div role="group" aria-label={label} className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <Icon size={15} aria-hidden />
        <span className="mr-auto text-ui text-qn-text">{label}</span>
        <button type="button" className={button} disabled={!link} onClick={() => window.open(link, '_blank', 'noopener,noreferrer')}>
          <ExternalLink size={13} aria-hidden />{t('打开网页')}
        </button>
        <button type="button" className={button} disabled={!link} onClick={async (event) => setCopied(await copyText(link, event.currentTarget))}>
          <Copy size={13} aria-hidden />{copied ? t('已复制') : t('复制链接')}
        </button>
        {!desktop && <button type="button" className={button} disabled={!link} aria-expanded={qr} onClick={() => setQr(!qr)}>
          <QrCode size={13} aria-hidden />{t('二维码')}
        </button>}
      </div>
      {link && <p className="select-text break-all font-mono">{link}</p>}
      {copied === false && <p role="status">{t('请手动复制网页地址')}</p>}
      {rows && <ConnectionQr label={t('手机网页版二维码')} rows={rows} />}
    </div>
  )
}

function HubWebPassword() {
  const configured = useMobile((state) => state.settings?.hasHubWebPassword)
  const busy = useMobile((state) => state.busy !== null)
  const save = useMobile((state) => state.save)
  const [draft, setDraft] = useState<string | null>(null)
  const valid = draft !== null && Array.from(draft).length >= 6

  async function update(password: string | null) {
    if (await save({ hubWebPassword: password })) setDraft(null)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui text-qn-text">{t('网页版密码')}</span>
        {draft === null && <button type="button" className="qn-button-subtle qn-button-sm ml-auto"
          disabled={busy} onClick={() => setDraft('')}>{configured ? t('修改密码') : t('设置密码')}</button>}
      </div>
      {draft !== null && <>
        <form className="flex flex-wrap items-center gap-1.5" onSubmit={(event) => {
          event.preventDefault()
          if (!busy && valid) void update(draft)
        }}>
          <input className="qn-input min-w-0 flex-[1_1_12rem]" type="password" autoComplete="new-password"
            aria-label={t('网页版密码')} placeholder={t('至少 6 个字符，类型不限')} disabled={busy}
            value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="qn-button qn-button-sm" disabled={busy || !valid}>{t('保存密码')}</button>
          {configured && <button type="button" className="qn-button-subtle qn-button-sm" disabled={busy}
            onClick={() => void update(null)}>{t('移除密码')}</button>}
          <button type="button" className="qn-button-subtle qn-button-sm" disabled={busy} onClick={() => setDraft(null)}>{t('取消')}</button>
        </form>
        {draft && !valid && <p role="alert" className="text-qn-warn">{t('网页版密码至少需要 6 个字符')}</p>}
        <p>{t('仅用于这台电脑的 Hub 网页登录。修改或移除密码不会退出已登录的浏览器。')}</p>
      </>}
    </div>
  )
}

export function HubWebSettings({ status, device, busy, onPair, pairing, count, online, children }: {
  status: HubStatus
  device?: HubDevice
  busy: boolean
  onPair: () => void
  pairing: ReactNode
  count: number
  online: number
  children: ReactNode
}) {
  const [proxy, setProxy] = useState(false)
  const portal = (status.portal || device?.portal) && status.endpoint ? new URL('https://' + status.endpoint).origin : ''
  const reason = portal ? '' : unavailable(status, device)
  const web = status.web
  const proxyOrigin = !portal && device?.webHttp ? web?.proxyOrigin : undefined
  const usingProxy = proxy && !!proxyOrigin
  const origin = portal || (!reason && web ? (usingProxy ? proxyOrigin : web.origin) : '')
  return (
    <section aria-label={t('网页版访问')} className="space-y-3 rounded-lg bg-qn-inset p-3 text-ui-sm text-qn-muted">
      <div className="flex flex-wrap items-center gap-2">
        <Globe size={16} className="text-qn-accent" aria-hidden />
        <h3 className="text-ui font-medium text-qn-text">{t('网页版访问')}</h3>
        <Badge tone={reason ? 'muted' : 'ok'}>{reason ? t('暂不可用') : origin.startsWith('https:') ? 'HTTPS' : 'HTTP'}</Badge>
        {origin && proxyOrigin && web?.origin !== proxyOrigin && <button type="button" className="qn-button-subtle qn-button-sm ml-auto"
          onClick={() => setProxy(!proxy)}>{proxy ? t('使用原始地址') : t('使用 HTTPS 反代地址')}</button>}
      </div>
      {reason ? <p className="select-text break-words">{reason}</p> : usingProxy
        ? <p>{t('需自行配置同域名 HTTPS 反代，保留 Host 并设置 X-Forwarded-Proto 为 https。')}</p>
        : origin.startsWith('http:') && <p className="text-qn-warn">{t('HTTP 会明文传输密码、配对信息和会话内容。公网访问建议自行反代 HTTPS。')}</p>}
      {portal ? <p>{t('用 Hub 账号登录后选择自己的电脑。首次访问请核对 Hub 证书指纹，完整工作台需单独授权。')}</p> : <HubWebPassword />}
      {portal && status.hubFingerprint && <p className="select-text break-all font-mono text-ui-xs">SHA-256 · {status.hubFingerprint}</p>}
      <WebLink key={'mobile' + origin} desktop={false} link={origin && origin + '/web/'} />
      <WebLink key={'desktop' + origin} desktop link={portal ? portal + '/web/?view=desktop' : origin && origin + WORKBENCH_PATH} />
      {portal && device && <details className="qn-details">
        <summary className="cursor-default text-qn-text">{t('旧版网页密码与配对')}</summary>
        <HubWebPassword />
        {pairing || <button type="button" disabled={busy} className="qn-button-subtle qn-button-sm" onClick={onPair}>{t('配对浏览器')}</button>}
      </details>}
      {origin && !portal && <>
        <p>{t('可用网页版密码登录，也可导入一次性配对信息。使用电脑网页版还需在浏览器设备菜单中允许使用完整工作台。')}</p>
        {pairing || <button type="button" disabled={busy} className="qn-button-subtle qn-button-sm" onClick={onPair}>{t('配对浏览器')}</button>}
      </>}
      <p className="font-medium text-qn-text">{t('浏览器设备（{online}/{count} 在线）', { online, count })}</p>
      {count > 0 && <ul className="space-y-1">{children}</ul>}
    </section>
  )
}
