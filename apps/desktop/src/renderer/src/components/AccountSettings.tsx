import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { t, translateMessage } from '@qn/codex-client'
import { Copy, Monitor, QrCode, Server, Smartphone, type LucideIcon } from 'lucide-react'
import type { AccountInviteInfo, AccountMachine, AccountStatus } from '../../../shared/backendApi'
import { SwitchField } from '../features/settings/fields'
import { call, on } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { isServerUpdatePending } from '../lib/targetStatus'
import { useTargets } from '../store/targets'
import { AccountGraph } from './AccountGraph'
import { ConnectionQr } from './ConnectionQr'
import { openForceUpdate } from './ForceUpdateDialog'
import { FormField } from './FormField'
import { Badge, EmptyState, ErrorNote, Spinner } from './ui'

const REFRESH_MS = 10_000

function describe(error: unknown): string {
  return error instanceof Error ? translateMessage(error.message) : t('账户操作失败。')
}

function MemberRow({ icon: Icon, name, badge, detail, children }: {
  icon: LucideIcon
  name: string
  badge?: ReactNode
  detail?: ReactNode
  children?: ReactNode
}) {
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg bg-qn-inset px-3 py-2">
      <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 break-words text-ui">{name}</span>
          {badge}
        </div>
        {detail && <div className="break-words text-ui-sm text-qn-muted">{detail}</div>}
      </div>
      {children}
    </li>
  )
}

function ConfirmButton({ label, confirmLabel, confirming, busy, onConfirming, onConfirm }: {
  label: string
  confirmLabel: string
  confirming: boolean
  busy: boolean
  onConfirming: (confirming: boolean) => void
  onConfirm: () => void
}) {
  const action = 'qn-button-subtle qn-button-sm shrink-0'
  if (!confirming) return <button className={`${action} text-qn-danger`} type="button" disabled={busy} onClick={() => onConfirming(true)}>{label}</button>
  return (
    <div className="flex items-center gap-1.5">
      <button className={action} type="button" onClick={() => onConfirming(false)}>{t('取消')}</button>
      <button className={`${action} text-qn-danger`} type="button" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  )
}

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }

function autostartText(machine: AccountMachine): string | undefined {
  if (machine.autostartSupported === false) return t('不支持开机自启')
  if (machine.autostart === undefined) return undefined
  return machine.autostart ? t('开机自启已开启') : t('开机自启已关闭')
}

/** 账户互联：同一个人的电脑、SSH 主机和手机互相可达，手机直接连接项目所在的机器。 */
export function AccountSettings({ onOpenHub }: { onOpenHub: () => void }) {
  const [status, setStatus] = useState<AccountStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const [autostart, setAutostart] = useState(true)
  const [code, setCode] = useState('')
  const [invite, setInvite] = useState<AccountInviteInfo | null>(null)
  const [inviteNotice, setInviteNotice] = useState<'joined' | 'expired' | null>(null)
  const [knownMembers, setKnownMembers] = useState<string[]>([])
  const [recovery, setRecovery] = useState<string | null>(null)
  const [copied, setCopied] = useState<'invite' | 'recovery' | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null)

  useEffect(() => on('account.changed', setStatus), [])

  useEffect(() => {
    if (busy) return
    let disposed = false
    const refresh = () => call('account.status', { live: true }).then((next) => {
      if (disposed) return
      setStatus(next)
      setRefreshError(null)
    }, (reason: unknown) => {
      if (!disposed) setRefreshError(describe(reason))
    })
    void refresh()
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [busy, refreshId])

  useEffect(() => {
    setCopied((value) => value === 'invite' ? null : value)
    if (!invite) return
    const timer = window.setTimeout(() => {
      setInvite(null)
      setInviteNotice('expired')
    }, Math.max(0, invite.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [invite])

  useEffect(() => {
    // 加入码用过即失效，出现新成员后收起二维码并告知结果。
    if (!invite || !status) return
    if (status.clients.every((client) => knownMembers.includes(client.memberId))) return
    setInvite(null)
    setInviteNotice('joined')
  }, [invite, status, knownMembers])

  async function perform(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (reason) {
      setError(describe(reason))
    } finally {
      setBusy(false)
    }
  }

  const update = (action: () => Promise<AccountStatus>) => void perform(async () => {
    setStatus(await action())
    setConfirming(null)
  })

  function join() {
    void perform(async () => {
      setStatus(await call('account.join', { code: code.trim(), autostart }))
      setCode('')
    })
  }

  /** 逐台加入，一台失败不影响其余，最后列出没成功的。 */
  function addAll(items: AccountStatus['candidates']) {
    void perform(async () => {
      const failures: string[] = []
      try {
        for (const [index, item] of items.entries()) {
          setAdding({ done: index, total: items.length })
          try {
            setStatus(await call('account.addMachine', { targetId: item.targetId, autostart: true }))
          } catch (reason) {
            failures.push(t('{name}：{message}', { name: item.name, message: describe(reason) }))
          }
        }
      } finally {
        setAdding(null)
      }
      if (failures.length) throw new Error(failures.join('\n'))
    })
  }

  function createInvite() {
    void perform(async () => {
      // 先取最新名单作基准，避免把早已加入的设备当成刚加入的。
      const current = await call('account.status')
      const next = await call('account.invite')
      setKnownMembers(current.clients.map((client) => client.memberId))
      setStatus(current)
      setInviteNotice(null)
      setInvite(next)
    })
  }

  async function copy(kind: 'invite' | 'recovery', text: string, event: MouseEvent<HTMLButtonElement>) {
    setCopied(await copyText(text, event.currentTarget) ? kind : null)
  }

  const manager = status?.state === 'manager'
  // 自启只能经本机或 SSH 连接修改，账户自动接入的直连没有这项权限。
  const targets = useTargets((state) => state.targets)
  const targetStates = useTargets((state) => state.states)
  const outdatedTarget = (targetId: string) => isServerUpdatePending(targetStates[targetId])
    ? targets.find((target) => target.id === targetId) : undefined
  const canSetAutostart = (machine: AccountMachine) => machine.targetId !== undefined && machine.autostart !== undefined &&
    machine.autostartSupported !== false && targets.find((target) => target.id === machine.targetId)?.kind !== 'direct'
  // 未连接的主机可能要输入密码或确认指纹，只处理已连接的。
  const addable = status?.candidates.filter((item) => item.connected) ?? []
  const machineDetail = (machine: AccountMachine) => [machine.platform && (PLATFORM_NAMES[machine.platform] ?? machine.platform), autostartText(machine)].filter(Boolean).join(' · ')

  return (
    <div className="space-y-4">
      {error && <ErrorNote message={error} onClose={() => setError(null)} />}
      {refreshError && <ErrorNote message={refreshError} onRetry={() => setRefreshId((value) => value + 1)} />}
      {status?.error && <ErrorNote message={translateMessage(status.error)} />}
      {!status && !refreshError && <Spinner label={t('正在加载账户')} />}

      {status?.state === 'none' && (
        <>
          <p className="text-ui leading-5 text-qn-muted">
            {t('把自己的电脑、SSH 主机和手机放进同一个账户。手机可直接进入任意一台设备上的项目，不需要这台电脑开着。')}
          </p>
          <SwitchField label={t('这台电脑登录系统后自动上线')} checked={autostart} disabled={busy} onChange={setAutostart} />
          <section className="space-y-2" aria-label={t('创建账户')}>
            <h3 className="text-ui font-medium text-qn-text">{t('创建账户')}</h3>
            <p className="text-ui-sm text-qn-muted">{t('在第一台电脑上创建一次即可。账户密钥只保存在这台电脑，由它决定哪些设备可以加入。')}</p>
            {status.hubEndpoint
              ? <button className="qn-button" type="button" disabled={busy} onClick={() => update(() => call('account.create', { autostart }))}>{t('创建账户')}</button>
              : (
                <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-muted">
                  <span>{t('创建前需要先登录 QingCode Hub。')}</span>
                  <button className="qn-button-subtle qn-button-sm" type="button" onClick={onOpenHub}>{t('去登录')}</button>
                </div>
              )}
          </section>
          <section className="space-y-2" aria-label={t('加入已有账户')}>
            <FormField label={t('加入已有账户')} hint={t('粘贴管理电脑生成的加入链接。换电脑时也可以粘贴恢复码。')}>
              {(control) => <input {...control} type="password" autoComplete="off" className="qn-input"
                placeholder="qingcode-next://account?…" maxLength={4096} value={code} disabled={busy}
                onChange={(event) => setCode(event.target.value)} onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  if (code.trim()) join()
                }} />}
            </FormField>
            <button className="qn-button" type="button" disabled={busy || !code.trim()} onClick={join}>{t('加入')}</button>
          </section>
        </>
      )}

      {status && status.state !== 'none' && (
        <>
          {!manager && <p className="text-ui-sm text-qn-muted">{t('添加或移除设备请在管理电脑上操作。')}</p>}
          {manager && !status.hubEndpoint && (
            <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-warn">
              <span>{t('尚未登录 QingCode Hub，无法添加设备。')}</span>
              <button className="qn-button-subtle qn-button-sm" type="button" onClick={onOpenHub}>{t('去登录')}</button>
            </div>
          )}
          {status.pendingSync > 0 && <p role="status" className="text-ui-sm text-qn-muted">
            {t('{count} 台设备尚未收到最新名单，联系上后自动更新。', { count: status.pendingSync })}
          </p>}

          {status.machines.length > 0 && <AccountGraph clients={status.clients} machines={status.machines} />}

          <section className="space-y-2" aria-label={t('我的设备')}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ui font-medium text-qn-text">{t('我的设备')}</h3>
              {manager && addable.length > 1 && <button className="qn-button qn-button-sm shrink-0" type="button"
                disabled={busy || !status.hubEndpoint} onClick={() => addAll(addable)}>
                {adding ? t('正在加入 {done}/{total}', { done: adding.done + 1, total: adding.total }) : t('全部加入（{count}）', { count: addable.length })}
              </button>}
            </div>
            {status.machines.length === 0 && !status.candidates.length && <EmptyState>{t('还没有设备加入账户。')}</EmptyState>}
            <ul className="space-y-1.5">
              {status.machines.map((machine) => (
                <MemberRow key={machine.memberId} icon={machine.local ? Monitor : Server}
                  name={machine.local ? t('{name}（本机）', { name: machine.name }) : machine.name}
                  badge={<Badge tone={machine.online ? 'ok' : 'muted'}>{machine.online ? t('在线') : t('离线')}</Badge>}
                  detail={<>{machineDetail(machine)}{machine.error && <span className="block text-qn-warn">{translateMessage(machine.error)}</span>}</>}>
                  {canSetAutostart(machine) && (
                    <button className="qn-button-subtle qn-button-sm shrink-0" type="button" disabled={busy}
                      onClick={() => update(() => call('account.setAutostart', { targetId: machine.targetId!, enabled: !machine.autostart }))}>
                      {machine.autostart ? t('关闭自启') : t('开启自启')}
                    </button>
                  )}
                  {manager && !machine.local && <ConfirmButton label={t('移除')} confirmLabel={t('确认移除')} busy={busy}
                    confirming={confirming === machine.memberId}
                    onConfirming={(value) => setConfirming(value ? machine.memberId : null)}
                    onConfirm={() => update(() => call('account.removeMember', { memberId: machine.memberId }))} />}
                </MemberRow>
              ))}
              {manager && status.candidates.map((item) => {
                const outdated = outdatedTarget(item.targetId)
                return <MemberRow key={item.targetId} icon={Server} name={item.name}
                  detail={<>
                    {item.connected ? t('尚未加入，加入后手机可直接连接') : t('尚未加入，连接这台设备后即可添加')}
                    {outdated && <span className="block text-qn-warn">{t('Server 不是最新版本，无法添加时请先更新')}</span>}
                  </>}>
                  {outdated && <button className="qn-button-subtle qn-button-sm shrink-0" type="button" disabled={busy}
                    onClick={(event) => openForceUpdate(outdated, event.currentTarget)}>{t('强制更新 Server')}</button>}
                  <button className="qn-button qn-button-sm shrink-0" type="button" disabled={busy || !item.connected || !status.hubEndpoint}
                    aria-label={t('将 {name} 加入账户', { name: item.name })}
                    onClick={() => update(() => call('account.addMachine', { targetId: item.targetId, autostart: true }))}>{t('添加到账户')}</button>
                </MemberRow>
              })}
            </ul>
            {manager && status.candidates.length > 0 && <p className="text-ui-sm text-qn-muted">
              {t('加入账户的设备会开启开机自启，可随时关闭。设备需要能访问 Hub。')}
            </p>}
          </section>

          <section className="space-y-2" aria-label={t('手机与电脑')}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ui font-medium text-qn-text">{t('手机与电脑')}</h3>
              {manager && <button className="qn-button qn-button-sm flex items-center gap-1.5" type="button" disabled={busy} onClick={createInvite}>
                <QrCode size={14} aria-hidden /> {invite ? t('重新生成加入码') : t('添加手机或电脑')}
              </button>}
            </div>
            {manager && <p className="text-ui-sm text-qn-muted">{t('与这台电脑配对过的手机连上后会自动加入，无需扫码。移除手机时，也会解除它与这台电脑的配对。')}</p>}
            {inviteNotice && <p role="status" className={`text-ui-sm ${inviteNotice === 'joined' ? 'text-qn-ok' : 'text-qn-warn'}`}>
              {inviteNotice === 'joined' ? t('新设备已加入账户') : t('加入码已过期，请重新生成。')}
            </p>}
            {invite && (
              <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                <ConnectionQr label={t('账户加入二维码')} rows={invite.rows} />
                <p className="text-ui-sm text-qn-text">{t('用手机 QingCode 扫码加入。添加另一台电脑时，复制链接并粘贴到那台电脑的「我的设备」。')}</p>
                <p className="text-ui-sm text-qn-muted">{t('5 分钟内有效，只能用一次。加入后可访问账户里的全部设备，请勿发给他人。')}</p>
                <button className="qn-button flex items-center gap-1.5" type="button" onClick={(event) => void copy('invite', invite.link, event)}>
                  <Copy size={14} aria-hidden /> {copied === 'invite' ? t('已复制加入链接') : t('复制加入链接')}
                </button>
              </div>
            )}
            <ul className="space-y-1.5">
              {status.clients.map((client) => (
                <MemberRow key={client.memberId} icon={client.kind === 'phone' ? Smartphone : Monitor}
                  name={client.self ? t('{name}（本机）', { name: client.name }) : client.name}
                  detail={t('加入于 {time}', { time: new Date(client.addedAt).toLocaleDateString() })}>
                  {manager && !client.self && <ConfirmButton label={t('移除')} confirmLabel={t('确认移除')} busy={busy}
                    confirming={confirming === client.memberId}
                    onConfirming={(value) => setConfirming(value ? client.memberId : null)}
                    onConfirm={() => update(() => call('account.removeMember', { memberId: client.memberId }))} />}
                </MemberRow>
              ))}
            </ul>
          </section>

          {manager && (
            <section className="space-y-2" aria-label={t('恢复码')}>
              <h3 className="text-ui font-medium text-qn-text">{t('恢复码')}</h3>
              <p className="text-ui-sm text-qn-muted">{t('这台电脑损坏或丢失时，用恢复码在另一台电脑上接管账户。持有恢复码的人可以访问全部设备，请离线保存。')}</p>
              {recovery ? (
                <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                  <textarea aria-label={t('恢复码')} className="qn-input h-20 resize-none break-all font-mono text-ui-sm" readOnly value={recovery}
                    onFocus={(event) => event.currentTarget.select()} />
                  <div className="flex gap-2">
                    <button className="qn-button qn-button-sm" type="button" onClick={(event) => void copy('recovery', recovery, event)}>
                      {copied === 'recovery' ? t('已复制') : t('复制')}
                    </button>
                    <button className="qn-button-subtle qn-button-sm" type="button" onClick={() => { setRecovery(null); setCopied(null) }}>{t('隐藏')}</button>
                  </div>
                </div>
              ) : <button className="qn-button-subtle" type="button" disabled={busy}
                onClick={() => void perform(async () => setRecovery((await call('account.recoveryCode')).code))}>{t('显示恢复码')}</button>}
            </section>
          )}

          <section className="flex flex-wrap items-center justify-between gap-3 border-t border-qn-border pt-4" aria-label={t('退出账户')}>
            <p className="min-w-0 flex-1 text-ui-sm text-qn-muted">
              {manager
                ? t('退出后会删除这台电脑上的账户密钥。没有保存恢复码且没有其他管理电脑时，将无法再管理这个账户。')
                : t('退出后，账户中的手机和电脑不能再直接连接这台电脑。')}
            </p>
            <ConfirmButton label={t('退出账户')} confirmLabel={t('确认退出')} busy={busy} confirming={confirming === 'leave'}
              onConfirming={(value) => setConfirming(value ? 'leave' : null)}
              onConfirm={() => {
                setInvite(null)
                setInviteNotice(null)
                setRecovery(null)
                update(() => call('account.leave'))
              }} />
          </section>
        </>
      )}
      {busy && <Spinner label={t('正在更新账户')} />}
    </div>
  )
}
