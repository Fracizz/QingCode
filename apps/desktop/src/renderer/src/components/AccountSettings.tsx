import { useEffect, useState, type MouseEvent } from 'react'
import { parseAccountInvite, t, translateMessage } from '@qn/codex-client'
import { Copy, ExternalLink, FolderPlus, Laptop, MonitorSmartphone, Pencil, Power, RefreshCw, Server, Smartphone, Trash2 } from 'lucide-react'
import { githubRepositoryUrl } from '../../../../../../packages/protocol/src/appUpdates'
import type { AccountAutoCreateResult, AccountClient, AccountInviteInfo, AccountMachine, AccountStatus, HubDevice, HubPairingInfo, MobileDevice } from '../../../shared/backendApi'
import { openSettings } from '../features/settings/dialogState'
import { SwitchField } from '../features/settings/fields'
import { call, on } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { deviceSource, formatDeviceTime } from '../lib/mobileSettings'
import { isServerUpdatePending } from '../lib/targetStatus'
import { useMobile } from '../store/mobile'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { AccountGraph } from './AccountGraph'
import { JoinAccount } from './AccountJoin'
import { ComputerIcon, PhoneIcon, ServerIcon } from './deviceIcons'
import { DeviceProjects, JoinedNotice, type ChooseProjects } from './DeviceProjects'
import { CodeForm, ConfirmBar, DeviceRow, Disclosure, RenameForm } from './DeviceRow'
import { openForceUpdate } from './ForceUpdateDialog'
import { HubBar, PhonePairing, useHub } from './HubSettings'
import { HubWebSettings } from './HubWebSettings'
import { PhoneGuide } from './PhoneGuide'
import { MenuItem, MenuSeparator } from './primitives'
import { Badge, EmptyState, ErrorNote, Spinner } from './ui'

const REFRESH_MS = 10_000
const PAIRING_LIFETIME_MS = 5 * 60 * 1000
const SHARE_POLL_MS = 500
const SHARE_POLLS = 30

type Panel = 'phone' | 'computer' | 'browser'
type Phone = { id: string; name: string; online: boolean; client?: AccountClient; paired?: MobileDevice }

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }

function describe(error: unknown): string {
  return error instanceof Error ? translateMessage(error.message) : t('账户操作失败。')
}

function traffic(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length)
  return `${(bytes / 1024 ** exponent).toFixed(1)} ${units[exponent - 1]}`
}

function autostartText(machine: AccountMachine): string | undefined {
  if (machine.autostartSupported === false) return t('不支持开机自启')
  if (machine.autostart === undefined) return undefined
  return machine.autostart ? t('开机自启已开启') : t('开机自启已关闭')
}

/** 同一台手机的配对记录和账户成员合成一行；只配对过、没进账户的浏览器和手机单独一行。 */
export function mergePhones(status: AccountStatus | null, devices: readonly MobileDevice[]): Phone[] {
  const clients = status?.clients.filter((client) => client.kind === 'phone') ?? []
  const linked = new Set(clients.flatMap((client) => client.pairings ?? []))
  const reached = new Set(status?.machines.flatMap((machine) => machine.links.map((link) => link.memberId)))
  return [
    ...clients.map((client): Phone => {
      const paired = devices.find((device) => device.id === client.pairings?.at(-1))
      return { id: client.memberId, name: client.name, online: paired?.online === true || reached.has(client.memberId), client, ...(paired ? { paired } : {}) }
    }),
    ...devices.filter((device) => !linked.has(device.id))
      .map((paired): Phone => ({ id: paired.id, name: translateMessage(paired.name), online: paired.online, paired })),
  ].sort((a, b) => Number(b.online) - Number(a.online) || (b.paired?.lastSeenAt ?? 0) - (a.paired?.lastSeenAt ?? 0))
}

/** 「我的设备」：Hub 连接、账户里的电脑和服务器、手机都在这一页，同一台设备只出现一次。 */
export function AccountSettings({ onOpenDirect, terminalEnabled, onTerminalChange }: {
  onOpenDirect: () => void
  terminalEnabled: boolean
  onTerminalChange: (enabled: boolean) => void
}) {
  const [status, setStatus] = useState<AccountStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const hub = useHub(busy, refreshId)
  const devices = useMobile((state) => state.devices)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [accountNotice, setAccountNotice] = useState<AccountAutoCreateResult | { error: string } | null>(null)
  const [invite, setInvite] = useState<AccountInviteInfo | null>(null)
  const [inviteNotice, setInviteNotice] = useState<'joined' | 'expired' | null>(null)
  /** 刚加入时发出链接的那台电脑，提示用户手动同步项目 */
  const [joinedFrom, setJoinedFrom] = useState<string | null>(null)
  const [projectSync, setProjectSync] = useState<{ memberId: string; done: boolean } | null>(null)
  const [knownMembers, setKnownMembers] = useState<string[]>([])
  const [pairing, setPairing] = useState<HubPairingInfo | null>(null)
  const [pairNotice, setPairNotice] = useState<'paired' | 'expired' | null>(null)
  const [knownPhones, setKnownPhones] = useState<string[]>([])
  // 首次配对完成后保留引导显示结果，下次进入页面不再出现。
  const [guiding, setGuiding] = useState(false)
  const [recovery, setRecovery] = useState<string | null>(null)
  const [copied, setCopied] = useState<'invite' | 'recovery' | null>(null)
  const [confirming, setConfirming] = useState<{ id: string; action: 'remove' | 'workbench' } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null)

  useEffect(() => on('account.changed', setStatus), [])

  useEffect(() => {
    if (!projectSync?.done) return
    const timer = window.setTimeout(() => setProjectSync(null), 3000)
    return () => window.clearTimeout(timer)
  }, [projectSync])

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
    // 加入链接用过即失效，出现新成员后收起并告知结果。
    if (!invite || !status) return
    if (status.clients.every((client) => knownMembers.includes(client.memberId))) return
    setInvite(null)
    setInviteNotice('joined')
  }, [invite, status, knownMembers])

  const hubAddress = hub.status?.address
  useEffect(() => setPairing(null), [hubAddress])

  useEffect(() => {
    if (!pairing) return
    const timer = window.setTimeout(() => {
      setPairing(null)
      setPairNotice('expired')
    }, PAIRING_LIFETIME_MS)
    return () => window.clearTimeout(timer)
  }, [pairing])

  useEffect(() => {
    // 配对码用过即失效，出现新手机后收起二维码并告知结果。
    if (!pairing || devices.every((device) => knownPhones.includes(device.id))) return
    setPairing(null)
    if (panel !== 'browser') setPairNotice('paired')
  }, [pairing, devices, knownPhones, panel])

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
    setRenaming(null)
  })

  /** 选择项目要读写那台设备上的项目表，没连接时先连上。 */
  const chooseProjects = (machine: AccountMachine): ChooseProjects => (choice) => update(async () => {
    const { memberId } = machine
    const targetId = machine.targetId!
    if (choice.syncAll) setProjectSync({ memberId, done: false })
    try {
      if (useTargets.getState().states[targetId]?.state !== 'ready') {
        await useTargets.getState().load()
        await useTargets.getState().connect(targetId)
        const error = useTargets.getState().connectErrors[targetId]
        if (error) throw new Error(error)
      }
      const next = await call('account.chooseProjects', { memberId, ...choice })
      if (choice.syncAll || choice.add?.length) useTargets.getState().showInSidebar(targetId)
      if (choice.syncAll) setProjectSync({ memberId, done: true })
      return next
    } catch (error) {
      setProjectSync(null)
      throw error
    }
  })

  /** 加入后连上原来的电脑，列出可选的项目，等待用户手动添加。 */
  async function openSource(source: AccountMachine | undefined) {
    if (!source?.targetId) return
    setJoinedFrom(source.memberId)
    await useTargets.getState().load()
    useTargets.getState().showInSidebar(source.targetId)
    void useTargets.getState().connect(source.targetId)
  }

  function joinedByRequest(next: AccountStatus) {
    setStatus(next)
    setAccountNotice(null)
    // 有多台电脑时不知道用户想用哪台，留给用户打开。
    const sources = next.machines.filter((machine) => !machine.local && machine.desktopId)
    if (sources.length === 1) void openSource(sources[0])
  }

  /** 登录码、加入链接和恢复码共用一个输入框，按内容判断。 */
  function submitCode(code: string) {
    void perform(async () => {
      if (!code.startsWith('qnhub://') && !/^[a-z][a-z0-9_-]{0,39}@/.test(code)) {
        const next = await call('account.join', { code, autostart: true })
        setStatus(next)
        setAccountNotice(null)
        const from = parseAccountInvite(code)?.fp
        await openSource(from ? next.machines.find((machine) => machine.fingerprint === from) : undefined)
        return
      }
      hub.setStatus(await call('mobile.hubLogin', { code }))
      setGuiding(true)
      if (status && status.state !== 'none') return
      // Hub 已经登录成功，自动创建账户失败时只提示，可以手动创建。
      try {
        setAccountNotice((await call('account.autoCreate', { autostart: true })).result)
        setStatus(await call('account.status'))
      } catch (reason) {
        setAccountNotice({ error: describe(reason) })
      }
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

  function createInvite(renew = false) {
    setPanel('computer')
    void perform(async () => {
      // 先取最新名单作基准，避免把早已加入的设备当成刚加入的。
      const current = await call('account.status')
      const next = await call('account.invite', { renew })
      setKnownMembers(current.clients.map((client) => client.memberId))
      setStatus(current)
      setInviteNotice(null)
      setInvite(next)
    })
  }

  function generatePairing(target: 'phone' | 'browser' = 'phone') {
    setPanel(target)
    void perform(async () => {
      // 先取最新名单作基准，避免把早已配对的手机当成刚连上的。
      const paired = await call('mobile.devices')
      // 还没共享时替用户打开，等拿到 Hub 地址再生成。
      if (!hub.status?.address) {
        let next = await call('mobile.hubSetEnabled', { enabled: true })
        for (let left = SHARE_POLLS; left > 0 && next.enabled && !next.address && !next.error; left--) {
          await new Promise((resolve) => window.setTimeout(resolve, SHARE_POLL_MS))
          next = await call('mobile.hubStatus')
        }
        hub.setStatus(next)
        if (!next.address && next.error) throw new Error(next.error)
      }
      const info = await call('mobile.hubPairingInfo')
      setKnownPhones(paired.map((phone) => phone.id))
      useMobile.setState({ devices: paired })
      if (target === 'phone' && !paired.length) setGuiding(true)
      setPairNotice(null)
      setPairing(info)
    })
  }

  async function copy(kind: 'invite' | 'recovery', text: string, event: MouseEvent<HTMLButtonElement>) {
    setCopied(await copyText(text, event.currentTarget) ? kind : null)
  }

  /** 权限和配对都存在本机，改完重新读取名单；中途失败也要读，配对可能已经解除。 */
  const changePhone = (action: () => Promise<unknown>) => void perform(async () => {
    try {
      await action()
      setConfirming(null)
    } finally {
      useMobile.setState({ devices: await call('mobile.devices') })
      setStatus(await call('account.status'))
    }
  })

  const joined = status !== null && status.state !== 'none'
  const ready = status?.state === 'ready'
  const onlyComputer = status?.clients.filter((client) => client.kind === 'desktop').length === 1
  const joinedMachine = status?.machines.find((machine) => machine.memberId === joinedFrom && machine.targetId)
  const endpoint = hub.status?.endpoint
  const isConfirming = (id: string, action: 'remove' | 'workbench') => confirming?.id === id && confirming.action === action
  const cancelConfirm = () => setConfirming(null)
  const renameEditor = (member: { memberId: string; name: string }) => renaming === member.memberId && <RenameForm name={member.name} busy={busy}
    onCancel={() => setRenaming(null)} onSave={(name) => update(() => call('account.rename', { memberId: member.memberId, name }))} />
  const renameItem = (member: { memberId: string }) => <MenuItem icon={<Pencil size={14} />} disabled={busy}
    onSelect={() => { setConfirming(null); setRenaming(member.memberId) }}>{t('重命名')}</MenuItem>
  const removeItem = (id: string, label = t('移除')) => <MenuItem danger icon={<Trash2 size={14} />} disabled={busy}
    onSelect={() => { setRenaming(null); setConfirming({ id, action: 'remove' }) }}>{label}</MenuItem>

  // 自启只能经本机或 SSH 连接修改，账户自动接入的直连没有这项权限。
  const targets = useTargets((state) => state.targets)
  const targetStates = useTargets((state) => state.states)
  const outdatedTarget = (targetId: string) => isServerUpdatePending(targetStates[targetId])
    ? targets.find((target) => target.id === targetId) : undefined
  const canSetAutostart = (machine: AccountMachine) => machine.targetId !== undefined && machine.autostart !== undefined &&
    machine.autostartSupported !== false && targets.find((target) => target.id === machine.targetId)?.kind !== 'direct'
  // 电脑的客户端身份并进它的节点那一行，这里只剩没有节点的电脑。
  const computers = status?.clients.filter((client) => client.kind === 'desktop' && !status.machines.some((machine) => machine.desktopId === client.memberId)) ?? []
  const phones = mergePhones(status, devices)
  // 未连接的主机可能要输入密码或确认指纹，只处理已连接的。
  const addable = status?.candidates.filter((item) => item.connected) ?? []
  const registered = (device: HubDevice, machine: AccountMachine) =>
    device.fingerprint === machine.fingerprint || (machine.local && device.id === hub.status?.deviceId)
  const machineDetail = (machine: AccountMachine) => {
    const bytes = hub.devices.filter((device) => registered(device, machine)).reduce((sum, device) => sum + device.bytes, 0)
    return [
      machine.platform && (PLATFORM_NAMES[machine.platform] ?? machine.platform), autostartText(machine),
      bytes > 0 && t('经 Hub 传输 {size}', { size: traffic(bytes) }),
    ].filter(Boolean).join(' · ')
  }
  // 账户之外的登记：没加入账户的电脑，或其他电脑给手机用的共享。
  const leftovers = hub.devices.filter((device) => device.id !== hub.status?.deviceId &&
    !status?.machines.some((machine) => registered(device, machine)))
  const showGuide = !joined || ready ? hub.status !== null && status !== null && (guiding || phones.length === 0) : false
  const guideSteps = [
    { text: t('在这台电脑上粘贴登录码，登录 Hub。'), done: !!endpoint },
    { text: t('点「添加手机」，显示配对二维码。'), done: !!pairing && panel !== 'browser' },
    { text: t('在手机上打开 QingCode，点「扫码连接」，5 分钟内对准二维码。手机无需登录 Hub。'), done: false },
  ]
  const loading = (!status && !refreshError) || (!hub.status && !hub.error)
  const loginForm = (label: string, hint: string) => (
    <div className="space-y-2">
      <CodeForm key="login" label={label} hint={hint} hubLogin placeholder={t('账号、完整登录码或加入链接')} submit={t('继续')} busy={busy} onSubmit={submitCode} />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm text-qn-muted">
        {t('还没有登录码？向 Hub 管理员索取，或自行部署。')}
        <button type="button" className="inline-flex items-center gap-1 text-qn-accent hover:underline"
          onClick={() => window.open(`${githubRepositoryUrl}/blob/test/apps/hub/README.md`, '_blank', 'noopener,noreferrer')}>
          {t('Hub 配置指南与 AI 提示词（GitHub）')}
          <ExternalLink size={14} aria-hidden />
        </button>
      </p>
    </div>
  )
  const otherWays = <>
    <CodeForm key="join" label={t('加入已有账户')} hint={t('不方便在原来的电脑上点允许时，粘贴加入链接。原来的电脑已经不能用时，粘贴恢复码。')}
      placeholder="qingcode-next://account?…" submit={t('加入')} busy={busy} onSubmit={submitCode} />
    <button className="qn-button-subtle" type="button" disabled={busy}
      onClick={() => update(() => call('account.create', { autostart: true }))}>{t('创建新账户')}</button>
  </>

  const browsers = phones.filter((phone) => phone.paired?.browser)
  const renderPhone = ({ id, name, online, client, paired }: Phone) => {
    const removable = client && ready
    return (
      <DeviceRow key={id} icon={paired?.browser ? MonitorSmartphone : PhoneIcon} name={name}
        badge={<>
          <Badge tone={online ? 'ok' : 'muted'}>{online ? t('在线') : t('离线')}</Badge>
          {paired?.workbench && <Badge tone="warn">{t('完整工作台')}</Badge>}
        </>}
        detail={<>
          {paired ? t('最近在线 {seen} · {source}', { seen: formatDeviceTime(paired.lastSeenAt), source: deviceSource(paired.lastIp) })
            : t('加入于 {time}', { time: new Date(client!.addedAt).toLocaleDateString() })}
          {joined && !client && ` · ${t('只能连接这台电脑')}`}
        </>}
        editor={client && renameEditor(client)}
        menu={(removable || paired) && <>
          {removable && renameItem(client)}
          {paired && <MenuItem icon={<MonitorSmartphone size={14} />} disabled={busy} onSelect={() => {
            if (paired.workbench) changePhone(() => useMobile.getState().setWorkbench(paired.id, false))
            else setConfirming({ id, action: 'workbench' })
          }}>{paired.workbench ? t('收回完整工作台') : t('允许使用完整工作台')}</MenuItem>}
          <MenuSeparator />
          {removeItem(id, client && !ready ? t('解除配对') : t('移除'))}
        </>}
        confirm={isConfirming(id, 'workbench') && paired ? <ConfirmBar busy={busy} label={t('确认允许')} onCancel={cancelConfirm}
          text={t('它可以在浏览器中使用桌面界面，执行终端命令、修改文件和管理连接，等同于坐在这台电脑前。只为你自己的设备开启，公网访问建议使用 HTTPS。')}
          onConfirm={() => changePhone(() => useMobile.getState().setWorkbench(paired.id, true))} />
          : isConfirming(id, 'remove') && <ConfirmBar danger busy={busy} label={client && !ready ? t('确认解除') : t('确认移除')} onCancel={cancelConfirm}
            text={removable ? t('手机会移出账户，并解除与电脑的配对，不能再访问任何设备。')
              : client ? t('只解除与这台电脑的配对，它仍能访问账户里的其他设备。')
                : t('这台设备不能再通过 Hub 或直连访问这台电脑。')}
            onConfirm={() => changePhone(async () => {
              if (removable) await call('account.removeMember', { memberId: client.memberId })
              else for (const pairingId of client?.pairings ?? [id]) await useMobile.getState().revoke(pairingId)
            })} />} />
    )
  }

  return (
    <div className="@container space-y-4">
      {error && <ErrorNote message={error} onClose={() => setError(null)} />}
      {refreshError && <ErrorNote message={refreshError} onRetry={() => setRefreshId((value) => value + 1)} />}
      {hub.error && <ErrorNote message={hub.error} onRetry={() => setRefreshId((value) => value + 1)} />}
      {status?.error && <ErrorNote message={translateMessage(status.error)} />}
      {!endpoint && hub.status?.error && <ErrorNote message={translateMessage(hub.status.error)} />}
      {loading && <Spinner label={t('正在加载设备')} />}

      {status?.state === 'none' && (
        <p className="text-ui leading-5 text-qn-muted">
          {t('把自己的电脑、服务器和手机放在一起。任意一台电脑或手机都能直接打开其他设备上的项目，不需要这台电脑开着。')}
        </p>
      )}
      {showGuide && <PhoneGuide steps={guideSteps} paired={pairNotice === 'paired'} />}

      <div className="grid grid-cols-1 items-start gap-x-6 gap-y-4 @min-[64rem]:has-[.qn-graph]:grid-cols-2">
        <div className="min-w-0 space-y-4 empty:hidden only:col-span-full">
          {hub.status && !endpoint && status && (joined
            // 已经能打开其他设备了，不催用户登录。
            ? <Disclosure title={t('登录 Hub，从这台电脑添加设备')}>{loginForm(t('Hub 登录码'), t('只使用账户里已有的设备时不需要登录。'))}</Disclosure>
            : loginForm(t('Hub 登录码或加入链接'), t('粘贴 Hub 登录码。第一台电脑会自动创建账户并开启开机自启，之后的电脑在原来的电脑上点允许即可加入。没有登录码时，粘贴另一台电脑「添加电脑」生成的加入链接。')))}
          {endpoint && hub.status && <HubBar status={hub.status} devices={hub.devices} busy={busy}
            onEnabled={(enabled) => void perform(async () => hub.setStatus(await call('mobile.hubSetEnabled', { enabled })))}
            onLogout={() => void perform(async () => {
              hub.setStatus(await call('mobile.hubLogout'))
              hub.setDevices([])
              setPairNotice(null)
              setAccountNotice(null)
              setPanel(null)
            })} />}

          {hub.status && <HubWebSettings key={hub.status.deviceId} status={hub.status} busy={busy}
            device={hub.devices.find((device) => device.id === hub.status?.deviceId)}
            onPair={() => generatePairing('browser')} count={browsers.length} online={browsers.filter((browser) => browser.online).length}
            pairing={panel === 'browser' && pairing && <PhonePairing browser pairing={pairing} busy={busy} onRegenerate={() => generatePairing('browser')} />}>
            {browsers.map(renderPhone)}
          </HubWebSettings>}

          {endpoint && status?.state === 'none' && (
            <section className="space-y-3" aria-label={t('账户')}>
              <p role="status" className="text-ui-sm text-qn-warn">
                {accountNotice === 'exists' ? t('这个 Hub 上已有账户。在原来的电脑上核对数字并允许，这台电脑就会加入。')
                  : accountNotice === 'unverified' ? t('有电脑离线，无法确认这个 Hub 上是否已有账户。确定没有时再创建。')
                    : accountNotice && typeof accountNotice === 'object' ? t('未能自动创建账户：{message}', { message: accountNotice.error })
                      : t('另一台电脑上已有账户时请加入它。重复创建会让两边的设备互不相通。')}
              </p>
              {accountNotice === 'exists'
                ? <>
                    <JoinAccount onJoined={joinedByRequest} />
                    <Disclosure title={t('用其他方式加入')}>{otherWays}</Disclosure>
                  </>
                : <>
                    <button className="qn-button" type="button" disabled={busy} onClick={() => setAccountNotice('exists')}>{t('申请加入已有账户')}</button>
                    {otherWays}
                  </>}
            </section>
          )}

          {status && status.pendingSync > 0 && <p role="status" className="text-ui-sm text-qn-muted">
            {t('{count} 台设备尚未收到最新名单，联系上后自动更新。', { count: status.pendingSync })}
          </p>}
          {joined && status.machines.length > 0 && <AccountGraph clients={status.clients} machines={status.machines} />}
        </div>

        {status && hub.status && (
          <section className="min-w-0 space-y-2" aria-label={t('我的设备')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-ui font-medium text-qn-text">{t('我的设备')}</h3>
              <div className="flex flex-wrap gap-1.5">
                <button className="qn-button-subtle qn-button-sm flex items-center gap-1.5" type="button" disabled={busy} aria-expanded={panel === 'phone'}
                  onClick={() => { if (panel === 'phone') setPanel(null); else if (endpoint) generatePairing(); else setPanel('phone') }}>
                  <Smartphone size={14} aria-hidden /> {t('添加手机')}
                </button>
                {ready && <>
                  <button className="qn-button-subtle qn-button-sm flex items-center gap-1.5" type="button" disabled={busy || !endpoint} aria-expanded={panel === 'computer'}
                    onClick={() => panel === 'computer' ? setPanel(null) : createInvite()}>
                    <Laptop size={14} aria-hidden /> {t('添加电脑')}
                  </button>
                  <button className="qn-button-subtle qn-button-sm flex items-center gap-1.5" type="button" disabled={busy}
                    onClick={() => openSettings('connections')}>
                    <Server size={14} aria-hidden /> {t('添加服务器')}
                  </button>
                </>}
              </div>
            </div>
            {joinedMachine && <JoinedNotice machine={joinedMachine} />}
            {status.state === 'pending' && <>
              <p role="status" className="text-ui-sm text-qn-warn">
                {t('这台电脑是用旧版加入的，还不能添加和移除设备。请更新并打开账户里另一台电脑上的 QingCode，之后会自动开通。')}
              </p>
              <Disclosure title={t('其他电脑都不能用了？')}>
                <CodeForm key="recovery" label={t('恢复码')} hint={t('粘贴之前保存的恢复码，立即开通。')} placeholder="qnacct1-…"
                  submit={t('开通')} busy={busy} onSubmit={(code) => update(() => call('account.join', { code }))} />
              </Disclosure>
            </>}
            {pairNotice && !(showGuide && pairNotice === 'paired') && <p role="status" className={`text-ui-sm ${pairNotice === 'paired' ? 'text-qn-ok' : 'text-qn-warn'}`}>
              {pairNotice === 'paired' ? t('手机连上了，现在可以在手机上继续对话') : t('配对信息已过期，请重新生成。')}
            </p>}
            {inviteNotice && <p role="status" className={`text-ui-sm ${inviteNotice === 'joined' ? 'text-qn-ok' : 'text-qn-warn'}`}>
              {inviteNotice === 'joined' ? t('新设备已加入账户') : t('加入链接已过期，请重新生成。')}
            </p>}

            {panel === 'phone' && (
              <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                {endpoint
                  ? <PhonePairing pairing={pairing} busy={busy} onRegenerate={() => generatePairing()}
                      note={ready ? t('手机会自动加入账户，可直接打开所有设备上的项目。')
                        : joined ? t('在这里配对的手机暂时只能连接这台电脑，开通后会自动加入账户。') : undefined} />
                  : <p className="text-ui-sm text-qn-text">{t('先在上方登录 Hub，手机在任何网络都能连接。')}</p>}
                <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-muted">
                  <span>{t('没有 Hub，但手机和电脑在同一 Wi-Fi？')}</span>
                  <button type="button" className="qn-button-subtle qn-button-sm" onClick={onOpenDirect}>{t('改用直连')}</button>
                </div>
              </div>
            )}
            {panel === 'computer' && (
              <div className="space-y-2 rounded-lg bg-qn-inset p-3">
                {invite && <>
                  <p className="text-ui-sm text-qn-text">{t('在另一台电脑（例如家里的）上打开「设置 → 远程访问 → 我的设备」，粘贴这个链接，就能选择要在那边使用哪些项目。不用登录 Hub，也不用配置 SSH。')}</p>
                  <p className="text-ui-sm text-qn-muted">{t('{time} 前有效，只能用一次。粘贴时这台电脑要开着 QingCode。加入的电脑可以使用和管理账户里的全部设备，请勿发给他人。', {
                    time: new Date(invite.expiresAt).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
                  })}</p>
                </>}
                <div className="flex flex-wrap gap-2">
                  {invite && <button className="qn-button flex items-center gap-1.5" type="button" onClick={(event) => void copy('invite', invite.link, event)}>
                    <Copy size={14} aria-hidden /> {copied === 'invite' ? t('已复制加入链接') : t('复制加入链接')}
                  </button>}
                  <button className="qn-button-subtle" type="button" disabled={busy} onClick={() => createInvite(true)}>{invite ? t('重新生成') : t('生成加入链接')}</button>
                </div>
              </div>
            )}

            {!status.machines.length && !computers.length && !phones.length && <EmptyState>{t('还没有设备。')}</EmptyState>}
            <ul className="space-y-1.5">
              {[...status.machines].sort((a, b) => Number(b.local) - Number(a.local)).map((machine) => (
                <DeviceRow key={machine.memberId} icon={machine.local || machine.desktopId ? ComputerIcon : ServerIcon}
                  name={machine.local ? t('{name}（本机）', { name: machine.name }) : machine.name}
                  badge={<Badge tone={machine.online ? 'ok' : 'muted'}>{machine.online ? t('在线') : t('离线')}</Badge>}
                  detail={<>{machineDetail(machine)}{machine.error && <span className="block text-qn-warn">{translateMessage(machine.error)}</span>}</>}
                  editor={renameEditor(machine)}
                  menu={(ready || canSetAutostart(machine) || (!machine.local && machine.targetId)) && <>
                    {!machine.local && machine.targetId && <MenuItem icon={<FolderPlus size={14} />}
                      onSelect={() => useUi.getState().requestTargetOpen(machine.targetId!, true)}>{t('添加项目')}</MenuItem>}
                    {ready && renameItem(machine)}
                    {canSetAutostart(machine) && <MenuItem icon={<Power size={14} />} disabled={busy}
                      onSelect={() => update(() => call('account.setAutostart', { targetId: machine.targetId!, enabled: !machine.autostart }))}>
                      {machine.autostart ? t('关闭自启') : t('开启自启')}
                    </MenuItem>}
                    {ready && !machine.local && <><MenuSeparator />{removeItem(machine.memberId)}</>}
                  </>}
                  confirm={isConfirming(machine.memberId, 'remove') && <ConfirmBar danger busy={busy} label={t('确认移除')} onCancel={cancelConfirm}
                    text={machine.desktopId
                      ? t('移除后，它和账户里的其他设备不能再互相访问，项目和对话不受影响。电脑丢失时，还需退出并新建账户，才能彻底收回访问。')
                      : t('移除后，账户里的手机和电脑不能再直接连接它。设备上的项目和对话不受影响。')}
                    onConfirm={() => update(() => call('account.removeMember', { memberId: machine.memberId }))} />}
                  footer={!machine.local && machine.targetId && <DeviceProjects machine={machine} busy={busy} onChoose={chooseProjects(machine)} />}>
                  {!machine.local && machine.targetId && <>
                    <button type="button" className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1" disabled={busy}
                      aria-label={t('同步 {name} 的全部项目', { name: machine.name })}
                      onClick={() => chooseProjects(machine)({ syncAll: true })}>
                      <RefreshCw size={14} aria-hidden />
                      <span aria-live="polite">{projectSync?.memberId === machine.memberId
                        ? projectSync.done ? t('项目已同步') : t('正在同步项目…')
                        : t('同步全部项目')}</span>
                    </button>
                    <button className="qn-button-subtle qn-button-sm shrink-0" type="button"
                      aria-label={t('打开 {name}', { name: machine.name })}
                      onClick={() => useUi.getState().requestTargetOpen(machine.targetId!)}>{t('打开')}</button>
                  </>}
                </DeviceRow>
              ))}
              {computers.map((client) => (
                <DeviceRow key={client.memberId} icon={ComputerIcon} name={client.self ? t('{name}（本机）', { name: client.name }) : client.name}
                  detail={t('加入于 {time}', { time: new Date(client.addedAt).toLocaleDateString() })} editor={renameEditor(client)}
                  menu={ready && <>{renameItem(client)}{!client.self && removeItem(client.memberId)}</>}
                  confirm={isConfirming(client.memberId, 'remove') && <ConfirmBar danger busy={busy} label={t('确认移除')} onCancel={cancelConfirm}
                    text={t('移除后，这台电脑不能再访问账户里的设备。')}
                    onConfirm={() => update(() => call('account.removeMember', { memberId: client.memberId }))} />} />
              ))}
              {phones.filter((phone) => !phone.paired?.browser).map(renderPhone)}
            </ul>
            <SwitchField label={t('允许本人已配对的手机在项目中打开终端')} checked={terminalEnabled} disabled={busy} onChange={onTerminalChange} />
          </section>
        )}
      </div>

      {ready && status.candidates.length > 0 && (
        <section className="space-y-2" aria-label={t('可加入的服务器')}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-ui font-medium text-qn-text">{t('可加入的服务器')}</h3>
            {addable.length > 1 && <button className="qn-button qn-button-sm shrink-0" type="button"
              disabled={busy || !endpoint} onClick={() => addAll(addable)}>
              {adding ? t('正在加入 {done}/{total}', { done: adding.done + 1, total: adding.total }) : t('全部加入（{count}）', { count: addable.length })}
            </button>}
          </div>
          <p className="text-ui-sm text-qn-muted">{t('加入后，手机和其他电脑可以直接打开它的项目，不用再配置 SSH。服务器需要能访问 Hub，会开启开机自启。')}</p>
          <ul className="space-y-1.5">
            {status.candidates.map((item) => {
              const outdated = outdatedTarget(item.targetId)
              return <DeviceRow key={item.targetId} icon={ServerIcon} name={item.name}
                detail={<>
                  {!item.connected && t('连接这台设备后即可添加')}
                  {outdated && <span className="block text-qn-warn">{t('Server 不是最新版本，无法添加时请先更新')}</span>}
                </>}>
                {outdated && <button className="qn-button-subtle qn-button-sm shrink-0" type="button" disabled={busy}
                  onClick={(event) => openForceUpdate(outdated, event.currentTarget)}>{t('强制更新 Server')}</button>}
                <button className="qn-button qn-button-sm shrink-0" type="button" disabled={busy || !item.connected || !endpoint}
                  aria-label={t('将 {name} 加入账户', { name: item.name })}
                  onClick={() => update(() => call('account.addMachine', { targetId: item.targetId, autostart: true }))}>{t('添加到账户')}</button>
              </DeviceRow>
            })}
          </ul>
        </section>
      )}

      {leftovers.length > 0 && (
        <Disclosure title={t('Hub 上的其他登记（{count}）', { count: leftovers.length })}>
          <p className="text-ui-sm text-qn-muted">{t('没有加入账户的电脑，或其他电脑给手机用的共享。撤销后对应的连接立即失效。')}</p>
          <ul className="space-y-1.5">
            {leftovers.map((device) => (
              <DeviceRow key={device.id} icon={ComputerIcon} name={device.user ? `@${device.user} ${device.name}` : device.name}
                badge={<Badge tone={device.online ? 'ok' : 'muted'}>{device.online ? t('在线') : t('离线')}</Badge>}
                detail={t('经 Hub 传输 {size}', { size: traffic(device.bytes) })}
                confirm={isConfirming(device.id, 'remove') && <ConfirmBar danger busy={busy} label={t('确认撤销')} onCancel={cancelConfirm}
                  text={t('经这条登记连接的手机和电脑会断开。')}
                  onConfirm={() => void perform(async () => {
                    hub.setStatus(await call('mobile.hubRevoke', { id: device.id }))
                    hub.setDevices((items) => items.filter((item) => item.id !== device.id))
                    setConfirming(null)
                  })} />}>
                <button className="qn-button-subtle qn-button-sm shrink-0 text-qn-danger" type="button" disabled={busy}
                  onClick={() => setConfirming({ id: device.id, action: 'remove' })}>{t('撤销')}</button>
              </DeviceRow>
            ))}
          </ul>
        </Disclosure>
      )}

      {joined && (
        <Disclosure title={t('账户管理')}>
          {ready && (
            <section className="space-y-2 ps-5" aria-label={t('恢复码')}>
              <h3 className="text-ui font-medium text-qn-text">{t('恢复码')}</h3>
              <p className="text-ui-sm text-qn-muted">{t('账户里的电脑都损坏或丢失时，用它在新电脑上找回账户。平时添加电脑不需要它。持有恢复码的人可以访问全部设备，请离线保存。')}</p>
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
          <section className="space-y-2 ps-5" aria-label={t('退出账户')}>
            <p className="text-ui-sm text-qn-muted">
              {onlyComputer
                ? t('这是账户里唯一的电脑。退出后没有保存恢复码的话，将无法再管理这个账户。')
                : t('退出后，账户中的手机和电脑不能再直接连接这台电脑。')}
            </p>
            {isConfirming('leave', 'remove')
              ? <ConfirmBar danger busy={busy} text="" label={t('确认退出')} onCancel={cancelConfirm} onConfirm={() => {
                setPanel(null)
                setInvite(null)
                setInviteNotice(null)
                setRecovery(null)
                setJoinedFrom(null)
                update(() => call('account.leave'))
              }} />
              : <button className="qn-button-subtle qn-button-sm text-qn-danger" type="button" disabled={busy}
                onClick={() => setConfirming({ id: 'leave', action: 'remove' })}>{t('退出账户')}</button>}
          </section>
        </Disclosure>
      )}
      {busy && <Spinner label={t('正在更新设备')} />}
    </div>
  )
}
