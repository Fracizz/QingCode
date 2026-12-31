import { useMemo, useState, type ReactNode } from 'react'
import { encodeWebQr, t } from '@qn/codex-client'
import { Copy, ExternalLink, Globe, Laptop, QrCode, Smartphone } from 'lucide-react'
import type { HubDevice, HubStatus } from '../../../shared/backendApi'
import { copyText } from '../lib/clipboard'
import { ConnectionQr } from './ConnectionQr'
import { Badge } from './ui'

function unavailable(status: HubStatus, device?: HubDevice): string {
  if (!status.endpoint) return t('登录 Hub 后，开启这台电脑的共享。')
  if (!status.enabled) return t('请开启「通过 Hub 共享这台电脑」。')
  if (status.connection === 'revoked') return t('共享已被撤销，请重新开启共享。')
  if (!status.address || (status.connection !== 'online' && !device?.online)) return t('正在等待这台电脑连接 Hub。')
  return t('请升级 Hub 服务端以使用账号登录。')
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
        <Icon size={14} aria-hidden />
        <span className="mr-auto text-ui text-qn-text">{label}</span>
        <button type="button" className={button} disabled={!link} onClick={() => window.open(link, '_blank', 'noopener,noreferrer')}>
          <ExternalLink size={14} aria-hidden />{t('打开网页')}
        </button>
        <button type="button" className={button} disabled={!link} onClick={async (event) => setCopied(await copyText(link, event.currentTarget))}>
          <Copy size={14} aria-hidden />{copied ? t('已复制') : t('复制链接')}
        </button>
        {!desktop && <button type="button" className={button} disabled={!link} aria-expanded={qr} onClick={() => setQr(!qr)}>
          <QrCode size={14} aria-hidden />{t('二维码')}
        </button>}
      </div>
      {link && <p className="select-text break-all font-mono">{link}</p>}
      {copied === false && <p role="status">{t('请手动复制网页地址')}</p>}
      {rows && <ConnectionQr label={t('手机网页版二维码')} rows={rows} />}
    </div>
  )
}

export function HubWebSettings({ status, device, count, online, children }: {
  status: HubStatus
  device?: HubDevice
  count: number
  online: number
  children: ReactNode
}) {
  const portal = (status.portal || device?.portal) && status.endpoint ? new URL('https://' + status.endpoint).origin : ''
  const reason = portal ? '' : unavailable(status, device)
  return (
    <section aria-label={t('网页版访问')} className="space-y-3 rounded-lg bg-qn-inset p-3 text-ui-sm text-qn-muted">
      <div className="flex flex-wrap items-center gap-2">
        <Globe size={16} className="text-qn-accent" aria-hidden />
        <h3 className="text-ui font-medium text-qn-text">{t('网页版访问')}</h3>
        <Badge tone={reason ? 'muted' : 'ok'}>{reason ? t('暂不可用') : 'HTTPS'}</Badge>
      </div>
      <p>{reason || t('登录后自动进入上次使用的在线电脑。首次访问请核对 Hub 证书指纹。')}</p>
      {portal && status.hubFingerprint && <p className="select-text break-all font-mono text-ui-xs">SHA-256 · {status.hubFingerprint}</p>}
      <WebLink key={'mobile' + portal} desktop={false} link={portal && portal + '/web/?view=mobile'} />
      <WebLink key={'desktop' + portal} desktop link={portal && portal + '/web/?view=desktop'} />
      <p className="font-medium text-qn-text">{t('浏览器设备（{online}/{count} 在线）', { online, count })}</p>
      {count > 0 && <ul className="space-y-1">{children}</ul>}
    </section>
  )
}
