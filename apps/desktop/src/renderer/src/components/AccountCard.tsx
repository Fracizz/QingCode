import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Eye, EyeOff, LoaderCircle, LogOut, RefreshCw, SquareTerminal, TriangleAlert } from 'lucide-react'
import {
  AGENT_CAPABILITIES, agentAuthStatusLabel, cachedAccountDetails, forgetAccountDetails, maskedAccountEmail, observeCodexAccount,
  readAccountDetails, saveAccountDetails, startAccountDetails, t,
  type AccountSummary, type AgentAccountDetails, type AgentAuthStatus, type AgentKind,
} from '@qn/codex-client'
import type { OpenConsole } from './AccountTerminal'

const AccountTerminal = lazy(() => import('./AccountTerminal'))

export function AccountEmail({ email }: { email: string }) {
  const [revealed, setRevealed] = useState<string>()
  const visible = revealed === email
  const Icon = visible ? EyeOff : Eye
  return (
    <button type="button" className="qn-button-subtle qn-button-quiet qn-button-sm inline-flex max-w-full items-center gap-1.5 text-right"
      aria-label={visible ? t('隐藏邮箱') : t('显示邮箱')} aria-pressed={visible}
      onClick={() => setRevealed(visible ? undefined : email)}>
      <span className="min-w-0 select-text break-all">{visible ? email : maskedAccountEmail(email)}</span>
      <Icon aria-hidden size={14} className="shrink-0 text-qn-muted" />
    </button>
  )
}

/** Short states read as a colored badge. Longer explanations stay plain text below the title. */
const statusTone: Partial<Record<AgentAuthStatus, string>> = {
  loggedIn: 'bg-qn-ok/12 text-qn-ok',
  apiKey: 'bg-qn-ok/12 text-qn-ok',
  configured: 'bg-qn-ok/12 text-qn-ok',
  required: 'bg-qn-warn/12 text-qn-warn',
  unknown: 'bg-qn-text/6 text-qn-muted',
}

type Props = {
  /** 区分目标机、Agent 和程序配置。重新打开界面时按它复用上次读到的账户。 */
  cacheKey: string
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
  const { agent, title, ready, account, revision, cacheKey } = props
  const [draft, setDraft] = useState('')
  const [selected, setSelected] = useState('')
  const provider = props.provider || selected || undefined
  const needsProvider = AGENT_CAPABILITIES[agent].accountScope === 'provider' && !props.provider
  const [reading, setReading] = useState(() => ready ? cachedAccountDetails(cacheKey, props.provider)?.details : undefined)
  const [mode, setMode] = useState<'login' | 'logout'>()
  const [check, setCheck] = useState(0)
  const [loading, setLoading] = useState(false)
  // 手动刷新只对发生变化的那一次生效，切换标签或重新挂载不再强制查询。
  const settled = useRef({ check, revision })
  const afterTerminal = useRef(false)
  useEffect(() => {
    if (!ready) {
      setReading(undefined)
      setMode(undefined)
      setLoading(false)
      return
    }
    let active = true
    const current = props
    if (needsProvider && !provider) {
      setReading({ status: 'providerRequired' })
      setLoading(false)
      afterTerminal.current = false
      return
    }
    const force = settled.current.check !== check || settled.current.revision !== revision
    const cached = cachedAccountDetails(cacheKey, provider, current.codexRpc)
    if (cached && !force) {
      setReading(cached.details)
      if (cached.fresh) {
        setLoading(false)
        return
      }
    }
    setLoading(true)
    const request = startAccountDetails()
    void readAccountDetails(async () => current.query(force, provider)).then((next) => {
      saveAccountDetails(cacheKey, provider, current.codexRpc, request, next)
      if (!active) return
      settled.current = { check, revision }
      setLoading(false)
      // 后台核对没有结论时保留上次的账户，手动刷新则如实显示。
      if (cached && !force && next.status === 'unknown') return
      if (current.codexRpc) observeCodexAccount(current.codexRpc, next)
      setReading(next)
      const finished = afterTerminal.current
      afterTerminal.current = false
      const changed = next.email && [reading?.email, current.account?.email].some((email) => email && email !== next.email)
      const unavailable = next.status === 'required' || next.outOfSync
      if (unavailable || changed || (finished && next.status !== 'unknown')) current.clear(provider)
      if (finished && !unavailable && next.status !== 'unknown') current.refreshQuota(provider)
    })
    return () => { active = false }
  }, [ready, check, revision, needsProvider, provider, props.codexRpc, cacheKey])
  const status = reading?.status
  const fallback = !reading || status === 'unknown' || status === 'loggedIn' && !reading.method ? account : null
  const email = reading?.email ?? fallback?.email
  const plan = reading?.plan ?? fallback?.planType
  const organization = reading?.organization ?? fallback?.workspaceName
  const method = reading?.method ?? (status === 'apiKey' ? undefined : fallback?.type)
  const signIn = status === 'required'
  // 已有结果时保留原状态，只转动刷新图标。从终端返回后旧状态不可信，改为显示检测中。
  const checking = loading && (!reading || afterTerminal.current)
  const rows = [[t('提供方'), provider], [t('认证方式'), method], [t('套餐'), plan && plan[0]!.toUpperCase() + plan.slice(1)],
    [agent === 'claude' ? t('组织') : t('工作区'), organization]].filter(([, value]) => value)
  const openTerminal = (next: 'login' | 'logout') => {
    forgetAccountDetails(cacheKey)
    setMode(next)
  }
  const action = 'inline-flex items-center justify-center gap-1.5'
  const tone = ready && !checking && status ? statusTone[status] : undefined
  const label = !ready ? t('未连接') : checking ? t('检测中…') : agentAuthStatusLabel(status ?? 'unknown')
  return (
    <section aria-busy={loading} className="qn-account-card space-y-2.5 rounded-xl bg-qn-inset px-3 py-2.5 text-sm text-qn-text" aria-label={t('账户')}>
      <div className="flex items-center gap-2">
        <h3 className="shrink-0 font-medium">{t('账户')}</h3>
        <span role="status" className={`inline-flex min-w-0 items-center gap-1 text-xs leading-5 ${tone ? `rounded-md px-1.5 ${tone}` : 'text-qn-muted'}`}>
          {ready && checking && <LoaderCircle aria-hidden size={12} className="shrink-0 animate-spin" />}{label}
        </span>
        <button type="button" aria-label={t('刷新账户')} className="qn-account-refresh qn-button-subtle qn-button-quiet -my-1 -mr-2 ml-auto shrink-0" disabled={!ready || loading || (needsProvider && !provider)}
          onClick={() => setCheck((value) => value + 1)}><RefreshCw aria-hidden size={14} className={ready && loading ? 'animate-spin' : undefined} /></button>
      </div>
      {ready && needsProvider && <form className="flex gap-2" onSubmit={(event) => {
        event.preventDefault()
        setReading(undefined)
        setSelected(draft.trim())
        setCheck((value) => value + 1)
      }}>
        <input aria-label={t('提供方 ID')} placeholder={t('提供方 ID')} autoCapitalize="none" autoComplete="off"
          className="qn-input min-w-0 flex-1" spellCheck={false}
          value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button className="qn-button-subtle shrink-0" disabled={loading || !/^[a-z\d][a-z\d._-]{0,127}$/i.test(draft.trim())}>{t('检测认证')}</button>
      </form>}
      {reading?.outOfSync && <p role="status" className="flex gap-2 rounded-lg bg-qn-warn/10 px-3 py-2">
        <TriangleAlert aria-hidden size={14} className="mt-[3px] shrink-0 text-qn-warn" />
        {t('运行中的 Codex 使用其他账户。请在电脑上确认重启后再查看额度。')}
      </p>}
      {(email || rows.length > 0) && <dl className="space-y-1.5">
        {email && <div className="flex items-center justify-between gap-3"><dt className="shrink-0 text-qn-muted">{t('邮箱')}</dt>
          <dd className="qn-account-email -my-1 -mr-2.5 min-w-0"><AccountEmail key={email} email={email} /></dd></div>}
        {rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3">
          <dt className="shrink-0 text-qn-muted">{label}</dt>
          <dd className="min-w-0 text-right wrap-anywhere">{value}</dd></div>)}
      </dl>}
      {ready && signIn && <p className="text-qn-muted">{t('将打开目标机上的官方程序，由你在其中完成登录。')}</p>}
      {ready && reading && <div className={`qn-account-actions grid max-w-sm gap-2 pt-1 ${signIn ? '' : 'grid-cols-2'}`}>
        <button type="button" className={`${signIn ? 'qn-button qn-button-primary' : 'qn-button-subtle'} ${action}`} onClick={() => openTerminal('login')}>
          <SquareTerminal size={14} aria-hidden />{signIn ? t('前往登录') : status === 'loggedIn' ? t('切换账户') : t('管理登录')}
        </button>
        {!signIn && <button type="button" className={`qn-button-subtle ${action}`} onClick={() => openTerminal('logout')}>
          <LogOut size={14} aria-hidden />{t('登出')}
        </button>}
      </div>}
      {mode && <Suspense fallback={<p>{t('正在打开终端…')}</p>}>
        <AccountTerminal title={title} agent={agent} logout={mode === 'logout'} open={props.open} done={(opened) => {
          setMode(undefined)
          afterTerminal.current = opened
          if (opened) forgetAccountDetails(cacheKey)
          setCheck((value) => value + 1)
        }} />
      </Suspense>}
    </section>
  )
}
