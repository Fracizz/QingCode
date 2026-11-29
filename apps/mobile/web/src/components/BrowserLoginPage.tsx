import { t } from '@qn/codex-client'
import { useState, type FormEvent } from 'react'
import { getGateway } from '../client'
import { isValidPairingCode } from '../link'
import { friendlyError } from '../state'
import { Button, Field, Note } from './ui'

export function BrowserLoginPage({ needsRepair, loadError }: { needsRepair: boolean; loadError: string | null }) {
  const [code, setCode] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const browser = getGateway().browser
    if (saving || !browser) return
    if (!isValidPairingCode(code)) {
      setError(t('配对密码需为 6–20 位且不含空白字符'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await browser.pair(code)
      window.location.reload()
    } catch (err) {
      setSaving(false)
      setError(friendlyError(err, t('登录失败')))
    }
  }

  return (
    <main className="qn-body qn-scroll">
      <div className="qn-onboard">
        <h1 className="qn-hero-title">QingCode</h1>
        <p className="qn-onboard-lead">{t('在手机上继续电脑里的 Agent 对话')}</p>
        {loadError ? (
          <>
            <Note tone="error" message={loadError} />
            <Button variant="primary" onClick={() => window.location.reload()}>{t('重试')}</Button>
          </>
        ) : (
          <form onSubmit={(event) => void submit(event)}>
            {needsRepair && <Note tone="warn" message={t('网页登录已失效，请重新登录')} />}
            <Field label={t('配对密码')} hint={t('使用电脑端「设置 → 手机连接」中的配对密码。')}>
              <input className="qn-input" name="code" type="password" autoComplete="off" autoCapitalize="none"
                spellCheck={false} required minLength={6} maxLength={20} disabled={saving} value={code}
                onChange={(event) => { setCode(event.target.value); setError(null) }} />
            </Field>
            {error && <div role="alert"><Note tone="error" message={error} /></div>}
            <Button type="submit" variant="primary" className="w-full" disabled={saving}>
              {saving ? t('正在登录…') : t('登录')}
            </Button>
          </form>
        )}
      </div>
    </main>
  )
}
