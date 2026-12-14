import { useMemo, useState } from 'react'
import { encodeWebQr, t } from '@qn/codex-client'
import { Copy } from 'lucide-react'
import type { HubWebStatus } from '../../../shared/backendApi'
import { copyText } from '../lib/clipboard'
import { ConnectionQr } from './ConnectionQr'

export function HubWebSettings({ web }: { web?: HubWebStatus }) {
  const [copied, setCopied] = useState<{ link: string; ok: boolean }>()
  const link = web?.ready ? web.origin + '/web/' : ''
  const rows = useMemo(() => link ? encodeWebQr(link) : null, [link])
  if (!web) return null
  return (
    <section className="space-y-2 text-ui-sm text-qn-muted">
      <h3 className="text-ui font-medium text-qn-text">{t('Hub 手机网页版')}</h3>
      {!web.ready ? (
        <>
          <p>{t('在这台电脑上为以下域名配置受信任的 HTTPS 证书，然后关闭并重新开启 Hub 共享。')}</p>
          <p className="select-text break-all font-mono">{new URL(web.origin).hostname}</p>
          <p>{t('证书链文件')} <code className="select-text break-all">{web.certFile}</code></p>
          <p>{t('网页证书私钥文件')} <code className="select-text break-all">{web.keyFile}</code></p>
        </>
      ) : (
        <>
          <p className="select-text break-all font-mono">{link}</p>
          <button type="button" className="qn-button-subtle flex items-center gap-1.5"
            onClick={async (event) => setCopied({ link, ok: await copyText(link, event.currentTarget) })}>
            <Copy size={14} aria-hidden />
            {copied?.link === link ? (copied.ok ? t('Hub 网页地址已复制') : t('请手动复制网页地址')) : t('复制 Hub 网页地址')}
          </button>
          {rows && <ConnectionQr label={t('Hub 手机网页版')} rows={rows} />}
          <p>{t('用手机相机扫码打开网页。登录时，导入上方生成的一次性配对信息。')}</p>
        </>
      )}
    </section>
  )
}
