import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Eye, EyeOff, RefreshCw, SquareTerminal } from 'lucide-react'
import {
  AGENT_CAPABILITIES, agentAuthStatusLabel, maskedAccountEmail, observeCodexAccount, readAccountDetails, t,
  type AccountSummary, type AgentAccountDetails, type AgentKind,
} from '@qn/codex-client'
import type { OpenConsole } from './AccountTerminal'

const AccountTerminal = lazy(() => import('./AccountTerminal'))

export function AccountEmail({ email }: { email: string }) {
  const [revealed, setRevealed] = useState<string>()
  const visible = revealed === email
  const Icon = visible ? EyeOff : Eye
  return (
    <button type="button" className="qn-button-subtle inline-flex max-w-full items-center gap-2 text-right"
      aria-label={visible ? t('隐藏邮箱') : t('显示邮箱')} aria-pressed={visible}
      onClick={() => setRevealed(visible ? undefined : email)}>
      <span className="min-w-0 select-text break-all">{visible ? email : maskedAccountEmail(email)}</span>
      <Icon aria-hidden size={16} className="shrink-0 text-qn-muted" />
    </button>
  )
}

type Props = {
  agent: AgentKind
  title: string
  ready: boolean
  provider?: string
  codexRpc?: object
  account?: AccountSummary | null
  revision: number
  query: (force: boolean, provider?: string) => Promise<unknown>
  open: OpenConsole
  clear: (provider?: string) => void
  refreshQuota: (provider?: string) => void
}

export function AccountCard(props: Props) {
  const { agent, title, ready, account, revision } = props
  const [draft, setDraft] = useState('')
  const [selected, setSelected] = useState('')
  const provider = props.provider || selected || undefined
  const needsProvider = AGENT_CAPABILITIES[agent].accountScope === 'provider' && !props.provider
  const [reading, setReading] = useState<AgentAccountDetails>()
  const [mode, setMode] = useState<'login' | 'logout'>()
  const [check, setCheck] = useState(0)
  const [loading, setLoading] = useState(false)
  const afterTerminal = useRef(false)
  useEffect(() => {
    if (!ready) {
      setReading(undefined)
      setMode(undefined)
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    const current = props
    if (needsProvider && !provider) {
      setReading({ status: 'providerRequired' })
      setLoading(false)
      afterTerminal.current = false
      return
    }
    void readAccountDetails(async () => current.query(check > 0 || revision > 0, provider)).then((next) => {
      if (!active) return
      setLoading(false)
      if (current.codexRpc) observeCodexAccount(current.codexRpc, next)
      setReading(next)
      const finished = afterTerminal.current
      afterTerminal.current = false
      const previous = reading?.email ?? current.account?.email
      const changed = previous && next.email && previous !== next.email
      const unavailable = next.status === 'required' || next.outOfSync
      if (unavailable || changed || (finished && next.status !== 'unknown')) current.clear(provider)
      if (finished && !unavailable && next.status !== 'unknown') current.refreshQuota(provider)
    })
    return () => { active = false }
  }, [ready, check, revision, needsProvider, provider, props.codexRpc])
  const status = reading?.status
  const fallback = !reading || status === 'unknown' || status === 'loggedIn' && !reading.method ? account : null
  const email = reading?.email ?? fallback?.email
  const plan = reading?.plan ?? fallback?.planType
  const organization = reading?.organization ?? fallback?.workspaceName
  const method = reading?.method ?? (status === 'apiKey' ? 'API key' : fallback?.type)
  const action = 'qn-button-subtle inline-flex items-center gap-1.5'
  return (
    <section className="space-y-2 rounded-xl border border-qn-border bg-qn-field px-3 py-2 text-sm text-qn-text" aria-label={t('账户')}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{t('账户')}</h3>
        <span role="status" className="ml-auto min-w-0 text-right text-qn-muted">
          {!ready ? t('未连接') : loading ? t('检测中…') : agentAuthStatusLabel(status ?? 'unknown')}
        </span>
        <button type="button" aria-label={t('刷新账户')} className="qn-button-subtle shrink-0" disabled={!ready || loading || (needsProvider && !provider)}
          onClick={() => setCheck((value) => value + 1)}><RefreshCw aria-hidden size={15} className={loading ? 'animate-spin' : ''} /></button>
      </div>
      {ready && needsProvider && <form className="flex gap-2" onSubmit={(event) => {
        event.preventDefault()
        setReading(undefined)
        setSelected(draft.trim())
        setCheck((value) => value + 1)
      }}>
        <input aria-label={t('提供方 ID')} placeholder={t('提供方 ID')} autoCapitalize="none" autoComplete="off"
          className="min-w-0 flex-1 rounded-lg border border-qn-outline bg-qn-field px-2" spellCheck={false}
          value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button className={action} disabled={loading || !/^[a-z\d][a-z\d._-]{0,127}$/i.test(draft.trim())}>{t('检测认证')}</button>
      </form>}
      {reading?.outOfSync && <p role="status" className="text-qn-muted">
        {t('运行中的 Codex 使用其他账户。请在电脑上确认重启后再查看额度。')}
      </p>}
      <dl className="space-y-1.5">
        {email && <div className="flex items-center justify-between gap-3"><dt className="shrink-0 text-qn-muted">{t('邮箱')}</dt>
          <dd className="min-w-0"><AccountEmail key={email} email={email} /></dd></div>}
        {[[t('提供方'), provider], [t('认证方式'), method], [t('套餐'), plan],
          [agent === 'claude' ? t('组织') : t('工作区'), organization]].map(([label, value]) =>
          value && <div key={label} className="flex justify-between gap-3"><dt className="shrink-0 text-qn-muted">{label}</dt>
            <dd className="min-w-0 text-right break-words">{value}</dd></div>)}
      </dl>
      {ready && <div className="flex flex-wrap gap-2">
        <button type="button" className={action} onClick={() => setMode('login')}>
          <SquareTerminal size={15} aria-hidden />{status === 'required' ? t('前往登录') : t('管理登录')}
        </button>
        {status !== 'required' && <button type="button" className={action} onClick={() => setMode('logout')}>{t('前往登出')}</button>}
      </div>}
      {mode && <Suspense fallback={<p>{t('正在打开终端…')}</p>}>
        <AccountTerminal title={title} agent={agent} logout={mode === 'logout'} open={props.open} done={(opened) => {
          setMode(undefined)
          afterTerminal.current = opened
          setCheck((value) => value + 1)
        }} />
      </Suspense>}
    </section>
  )
}
