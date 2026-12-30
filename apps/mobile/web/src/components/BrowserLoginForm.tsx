import { t } from '@qn/codex-client'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Monitor } from 'lucide-react'
import { readBrowserDesktops } from '../browserDesktops'
import { BrowserPairLockedError } from '../browserGateway'
import { getGateway } from '../client'
import { isValidPairingCode, parsePairingLink } from '../link'
import { connectionName } from '../names'
import { friendlyError } from '../state'
import { Button, Card, Field, Note } from './ui'

export function BrowserLoginForm({ needsRepair, loadError }: { needsRepair: boolean; loadError: string | null }) {
  // Older domain-mode gateways identify themselves only by hostname.
  const hub = Boolean(document.querySelector('meta[name="qingcode-hub"]')) || /^w-[a-f0-9]{32}\./i.test(location.hostname)
  const [expandImport] = useState(() => hub && !readBrowserDesktops().length)
  const [code, setCode] = useState('')
  const [imported, setImported] = useState<{ name: string; fingerprint: string } | null>(null)
  const [paste, setPaste] = useState('')
  const [importing, setImporting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [retryAfter, setRetryAfter] = useState(0)
  const camera = useRef<HTMLInputElement>(null)
  const busy = saving || importing

  useEffect(() => {
    if (!retryAfter) return
    const timeout = setTimeout(() => setRetryAfter(0), retryAfter * 1000)
    return () => clearTimeout(timeout)
  }, [retryAfter])

  function importInfo(value: string | null) {
    const info = parsePairingLink(value)
    if (!info || !isValidPairingCode(info.code)) {
      setImportError(t('未识别到有效的 QingCode 连接信息。'))
      return
    }
    setImported({ name: info.name, fingerprint: info.fp })
    setCode(info.code)
    setPaste('')
    setError(null)
    setImportError(null)
  }

  async function importFrom(read: () => Promise<string | null>, fallback: string) {
    setImporting(true)
    setImportError(null)
    try {
      importInfo(await read())
    } catch (err) {
      setImportError(friendlyError(err, fallback))
    } finally {
      setImporting(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const browser = getGateway().browser
    if (busy || retryAfter || !browser) return
    if (hub ? Array.from(code).length < 6 : !isValidPairingCode(code)) {
      setError(hub ? t('网页版密码至少需要 6 个字符') : t('配对密码需为 6–20 位且不含空白字符'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await browser.pair(code, imported?.fingerprint)
      window.location.reload()
    } catch (err) {
      setSaving(false)
      if (err instanceof BrowserPairLockedError) setRetryAfter(err.retryAfterSeconds)
      else setError(friendlyError(err, t('登录失败')))
    }
  }

  if (loadError) return (
    <Card className="qn-browser-login">
      <Note tone="error" message={loadError} />
      <Button variant="primary" onClick={() => window.location.reload()}>{t('重试')}</Button>
    </Card>
  )

  const pairingError = retryAfter > 0
    ? t('配对尝试次数过多，请 {minutes} 分钟后重试。', { minutes: Math.ceil(retryAfter / 60) })
    : error
  return (
    <Card className="qn-browser-login">
      <div className="mb-3 flex items-center gap-3">
        <span className="qn-connection-icon" aria-hidden><Monitor size={20} /></span>
        <div className="qn-row-copy qn-connection-details">
          <span className="qn-list-primary">{hub ? 'QingCode Hub' : t('直连访问')}</span>
          <span className="qn-subtitle qn-connection-address">{location.host}</span>
        </div>
      </div>
      <form onSubmit={(event) => void submit(event)}>
        {needsRepair && <Note tone="warn" message={t('网页登录已失效，请重新登录')} />}
        {imported && <Note tone="ok" message={t('已导入 {name} 的连接信息', { name: connectionName(imported.name) })}
          onClose={busy ? undefined : () => { setImported(null); setCode(''); setError(null) }} />}
        {hub && location.protocol === 'http:' && <Note tone="warn" message={t('HTTP 会明文传输密码和配对码。公网访问建议使用 HTTPS。')} />}
        <Field label={hub ? t('网页版密码或一次性配对码') : t('配对密码')} hint={hub
          ? t('在电脑端「我的设备 → 网页版访问」设置密码，或点「配对浏览器」后在下方导入连接信息。')
          : t('就是你在电脑端「设置 → 远程访问」里设的密码，忘了可以在那里重新设。')}>
          <input className="qn-input" name="code" type="password" autoComplete="off" autoCapitalize="none"
            spellCheck={false} required minLength={hub ? undefined : 6} maxLength={hub ? undefined : 20} disabled={busy} value={code}
            onChange={(event) => { setCode(event.target.value); setError(null) }} />
        </Field>
        {pairingError && <div role="alert"><Note tone="error" message={pairingError} /></div>}
        <Button type="submit" variant="primary" className="qn-button-cta w-full" disabled={busy || retryAfter > 0 || !code}>
          {saving ? t('正在登录…') : t('登录')}
        </Button>
      </form>
      <details className="qn-details mt-2" open={expandImport && !imported ? true : undefined}>
        <summary>{hub ? t('扫码或粘贴配对信息') : t('导入连接信息')}</summary>
        <div className="mb-3 flex flex-wrap gap-2">
          {navigator.clipboard && <Button className="flex-1" disabled={busy} onClick={() => void importFrom(
            () => getGateway().readClipboard(), t('请手动粘贴'))}>{t('从剪贴板导入')}</Button>}
          <input ref={camera} type="file" accept="image/*" hidden onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void importFrom(async () => {
              const { readWebQrFile } = await import('../browserQr')
              return readWebQrFile(file, (value) => Boolean(parsePairingLink(value)))
            }, t('二维码里没有可用的 QingCode 配对链接。'))
          }} />
          <Button className="flex-1" disabled={busy} onClick={() => camera.current?.click()}>{t('扫码导入')}</Button>
        </div>
        <Field label={t('连接信息')}>
          <textarea className="qn-textarea" rows={2} value={paste} disabled={busy} autoComplete="off"
            placeholder={t('粘贴电脑端复制的连接信息…')} onChange={(event) => { setPaste(event.target.value); setImportError(null) }} />
        </Field>
        {importError && <div role="alert"><Note tone="error" message={importError} /></div>}
        <Button className="w-full" disabled={busy || !paste.trim()} onClick={() => importInfo(paste)}>{t('导入信息')}</Button>
      </details>
    </Card>
  )
}
