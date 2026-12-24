import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { Check, Copy, Eye, EyeOff, Globe, Plus, QrCode, RotateCw, ShieldCheck, Smartphone, Trash2, Wifi } from 'lucide-react'
import { t, translateMessage } from '@qn/codex-client'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import {
  buildAddressOptions,
  buildSettingsPatch,
  buildWebLinkOptions,
  deviceSource,
  draftFromSettings,
  formatDeviceTime,
  gatewayStatus,
  groupFingerprint,
  isValidPairingCode,
  normalizePublicAddress,
  parsePort,
  type AddressOption,
  type SettingsDraft,
} from '../lib/mobileSettings'
import { Switch, SwitchField } from '../features/settings/fields'
import { useMobile } from '../store/mobile'
import { AccountSettings } from './AccountSettings'
import { FeedbackRow } from './FeedbackRow'
import { FormField } from './FormField'
import { ConnectionQr } from './ConnectionQr'
import { HubSettings } from './HubSettings'
import { PhoneGuide } from './PhoneGuide'
import { Select, TabsContent, TabsList, TabsRoot, TabsTrigger } from './primitives'
import { Badge, EmptyState, ErrorNote, IconButton, Spinner } from './ui'

const PAIR_CHECK_MS = 3000

function Section({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-ui font-medium text-qn-text">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** 直连和 Hub 的配对信息长得像但不通用，在两个页签顶部说明各自适用的场景并提供切换。 */
function RouteNote({ children, action, onSwitch }: { children: ReactNode; action: string; onSwitch: () => void }) {
  return (
    <p className="text-ui-sm leading-5 text-qn-muted">
      {children}{' '}
      <button type="button" className="text-qn-accent hover:underline" onClick={onSwitch}>{action}</button>
    </p>
  )
}

function AccessRow({
  label, value, options, onChange, copyLabel, copied = false, onCopy, disabled, qrLabel, expanded, loading, onQr,
}: {
  label: string
  value: string
  options: AddressOption[]
  onChange: (value: string) => void
  copyLabel: string
  copied?: boolean
  onCopy: () => void
  disabled: boolean
  qrLabel: string
  expanded: boolean
  loading: boolean
  onQr: () => void
}) {
  const CopyIcon = copied ? Check : Copy
  const groups = [
    { label: t('局域网地址'), options: options.filter((item) => item.kind === 'lan') },
    { label: t('对外地址'), options: options.filter((item) => item.kind === 'public') },
  ].filter((group) => group.options.length).map((group) => ({
    label: group.label,
    options: group.options.map(({ value }) => ({ value, label: value })),
  }))

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label={label} className="min-w-0 flex-[1_1_15rem] font-mono" value={value}
        groups={groups} onValueChange={onChange} disabled={!options.length}
        placeholder={t('（暂无可用的连接地址）')} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="qn-button-subtle flex items-center gap-1.5" disabled={disabled} onClick={onCopy}>
          <CopyIcon size={14} aria-hidden />
          <span className="grid">
            <span className={`col-start-1 row-start-1 ${copied ? 'invisible' : ''}`} aria-hidden={copied || undefined}>
              {copyLabel}
            </span>
            {copied && <span className="col-start-1 row-start-1">{t('已复制')}</span>}
          </span>
        </button>
        <button type="button" className="qn-button-subtle flex items-center gap-1.5"
          aria-label={qrLabel} aria-expanded={expanded} disabled={disabled || loading} onClick={onQr}>
          <QrCode size={15} aria-hidden /> {t('二维码')}
        </button>
      </div>
    </div>
  )
}

export function MobileSettings() {
  const settings = useMobile((s) => s.settings)
  const devices = useMobile((s) => s.devices)
  const busy = useMobile((s) => s.busy)
  const error = useMobile((s) => s.error)
  const notice = useMobile((s) => s.notice)
  const manualCopy = useMobile((s) => s.manualCopy)
  const load = useMobile((s) => s.load)
  const save = useMobile((s) => s.save)
  const retry = useMobile((s) => s.retry)
  const copyInfo = useMobile((s) => s.copyInfo)
  const revoke = useMobile((s) => s.revoke)
  const setWorkbench = useMobile((s) => s.setWorkbench)
  const regenerate = useMobile((s) => s.regenerate)
  const dismissError = useMobile((s) => s.dismissError)
  const dismissNotice = useMobile((s) => s.dismissNotice)
  const clearManualCopy = useMobile((s) => s.clearManualCopy)

  const [draft, setDraft] = useState<SettingsDraft | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [addressInput, setAddressInput] = useState('')
  const [selectedAddress, setSelectedAddress] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [confirmRegen, setConfirmRegen] = useState(false)
  const [tab, setTab] = useState('settings')
  const [pairQr, setPairQr] = useState<{ address: string; rows: string[] } | null>(null)
  const [pairedNow, setPairedNow] = useState(false)
  const [loadingQr, setLoadingQr] = useState(false)
  const [copiedWebLink, setCopiedWebLink] = useState<{ link: string } | null>(null)
  const [selectedLink, setSelectedLink] = useState('')
  const [webQr, setWebQr] = useState<{ link: string; rows: string[] } | null>(null)
  const [loadingWebQr, setLoadingWebQr] = useState(false)

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => setPairQr(null), [settings?.fingerprint])

  useEffect(() => {
    if (!copiedWebLink) return
    const timer = window.setTimeout(() => setCopiedWebLink(null), 1600)
    return () => window.clearTimeout(timer)
  }, [copiedWebLink])

  // 离开设置分类时清理含配对密码的连接信息。
  useEffect(() => () => useMobile.getState().clearManualCopy(), [])

  // 只在首次拿到设置时初始化草稿，刷新状态不覆盖尚未保存的编辑。
  useEffect(() => {
    if (settings && !draft) setDraft(draftFromSettings(settings))
  }, [settings, draft])

  const options = useMemo(
    () => buildAddressOptions(settings?.lanAddresses ?? [], settings?.publicAddresses ?? []),
    [settings],
  )
  const lanOptions = options.filter((option) => option.kind === 'lan')
  const address = options.some((option) => option.value === selectedAddress)
    ? selectedAddress
    : (options[0]?.value ?? '')

  const patchResult = draft && settings ? buildSettingsPatch(draft, settings) : null
  const dirty = patchResult !== null && (!patchResult.ok || Object.keys(patchResult.patch).length > 0)
  const portError = draft && parsePort(draft.port) === null ? t('端口需为 1–65535 的整数') : null
  const passwordError =
    draft?.password && !isValidPairingCode(draft.password) ? t('配对密码需为 6–20 位且不含空白字符') : null
  const status = gatewayStatus(settings)
  // 只看已保存的设置，开启后没点保存不算完成。
  const accessReady = !!settings?.enabled && settings.hasPassword && !dirty
  const qrShown = pairQr?.address === address && !dirty
  const guideSteps = [
    { text: t('打开「启用手机直连」，自己设一个 6–20 位的配对密码，再点「保存设置」。'), done: accessReady },
    { text: t('在下方「Android 配对」里点「二维码」。'), done: accessReady && qrShown },
    { text: t('在手机上打开 QingCode，点「扫码连接」，对准二维码。'), done: pairedNow },
  ]
  const awaitingFirstPhone = !!settings && qrShown && devices.length === 0
  useEffect(() => {
    if (!awaitingFirstPhone) return
    // 展示二维码期间查询是否已配对，让用户在电脑上也能看到连接成功。
    const timer = window.setInterval(() => {
      void call('mobile.devices').then((next) => {
        if (!next.length) return
        useMobile.setState({ devices: next })
        setPairedNow(true)
      }, () => undefined)
    }, PAIR_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [awaitingFirstPhone])
  const webLinks = buildWebLinkOptions(settings, options)
  const webLink = webLinks.find((item) => item.value === selectedLink)?.value ?? webLinks[0]?.value
  const copied = !!webLink && copiedWebLink?.link === webLink
  const patch = (part: Partial<SettingsDraft>) => setDraft((value) => (value ? { ...value, ...part } : value))

  async function showQr() {
    if (loadingQr || !address) return
    setLoadingQr(true)
    setFormError(null)
    try {
      const result = await call('mobile.pairQr', { address })
      setPairQr({ address, rows: result.rows })
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('二维码生成失败'))
    } finally {
      setLoadingQr(false)
    }
  }

  async function toggleWebQr(link: string) {
    if (webQr?.link === link) {
      setWebQr(null)
      return
    }
    setLoadingWebQr(true)
    setFormError(null)
    try {
      const { rows } = await call('mobile.webQr', { link })
      setWebQr({ link, rows })
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('二维码生成失败'))
    } finally {
      setLoadingWebQr(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft || !settings) return
    dismissNotice()
    const result = buildSettingsPatch(draft, settings)
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    setFormError(null)
    setPairQr(null)
    setWebQr(null)
    const next = await save(result.patch)
    if (next) {
      setDraft(draftFromSettings(next))
      setAddressInput('')
    }
  }

  const addAddress = () => {
    if (!draft) return
    const normalized = normalizePublicAddress(addressInput)
    if (!normalized) {
      setFormError(t('对外地址需为有效的 host:port，例如 frp.example.com:7001'))
      return
    }
    if (draft.publicAddresses.includes(normalized)) {
      setFormError(t('该地址已在列表中'))
      return
    }
    setDraft({ ...draft, publicAddresses: [...draft.publicAddresses, normalized] })
    setAddressInput('')
    setFormError(null)
  }

  const removeAddress = (index: number) => {
    if (!draft) return
    patch({ publicAddresses: draft.publicAddresses.filter((_, i) => i !== index) })
  }

  return (
    <div>
      <div className="space-y-2">
        <ErrorNote message={error} onClose={dismissError} />
        <ErrorNote message={formError} onClose={() => setFormError(null)} />
        <FeedbackRow
          message={notice}
          className="rounded-lg bg-qn-warn/10 px-3 py-2 text-ui leading-5 text-qn-warn"
          onClose={dismissNotice}
        />
      </div>

      <form onSubmit={(event) => void submit(event)}>
        <TabsRoot value={tab} onValueChange={setTab}>
          <TabsList aria-label={t('远程访问设置')} className="mb-4 mt-2 flex-wrap border-b border-qn-border pb-2">
            <TabsTrigger value="settings">{t('直连访问')}</TabsTrigger>
            <TabsTrigger value="hub">QingCode Hub</TabsTrigger>
            <TabsTrigger value="account">{t('我的设备')}</TabsTrigger>
            <TabsTrigger value="addresses">{t('连接地址')}</TabsTrigger>
            <TabsTrigger value="devices">{t('已配对设备（{count}）', { count: devices.length })}</TabsTrigger>
            <TabsTrigger value="security">{t('安全')}</TabsTrigger>
          </TabsList>

          <TabsContent value="settings" className="space-y-4">
            <RouteNote action={t('改用 QingCode Hub')} onSwitch={() => setTab('hub')}>
              {t('直连适合手机和电脑在同一 Wi-Fi，或已自行配置端口转发。直连和 Hub 选一种配对即可，配对信息不能混用。')}
            </RouteNote>
            {settings && (devices.length === 0 || pairedNow) && (
              <PhoneGuide steps={guideSteps} paired={pairedNow}>
                {t('使用端口转发时，先在「连接地址」添加对外地址。iPhone 请用下面的「手机网页版」。')}
              </PhoneGuide>
            )}
            <div className="space-y-2">
              <SwitchField
                label={t('启用手机直连（局域网或手动转发）')}
                checked={draft?.enabled ?? false}
                onChange={(value) => patch({ enabled: value })}
                badge={<Badge tone={status.tone}>{status.label}</Badge>}
                action={(
                  <IconButton label={t('刷新状态')} className="h-7 w-7" disabled={busy !== null} onClick={() => void load()}>
                    <RotateCw size={14} />
                  </IconButton>
                )}
              />
              {busy && <Spinner label={busy} />}
              {settings?.error
                ? <ErrorNote message={settings.error} onRetry={() => void retry()} />
                : status.detail && <p className="text-ui-sm text-qn-muted">{status.detail}</p>}
            </div>
            <SwitchField label={t('允许本人已配对的手机在项目中打开终端')} checked={draft?.terminalEnabled ?? false}
              onChange={(value) => patch({ terminalEnabled: value })} />
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3">
              <FormField label={t('监听端口')} hint={t('更改后请更新手机上保存的端口。')} error={portError}>
                {(control) => (
                  <input
                    {...control}
                    className="qn-input"
                    inputMode="numeric"
                    value={draft?.port ?? ''}
                    onChange={(event) => patch({ port: event.target.value })}
                  />
                )}
              </FormField>
              <FormField label={t('直连配对密码')} hint={t('6–20 位，区分大小写，由系统加密保存。')} error={passwordError}>
                {(control) => (
                  <div className="flex gap-1.5">
                    <input
                      {...control}
                      className="qn-input min-w-0 flex-1"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="off"
                      placeholder={settings?.hasPassword ? t('已设置，留空表示不修改') : t('6–20 位，区分大小写')}
                      value={draft?.password ?? ''}
                      onChange={(event) => patch({ password: event.target.value })}
                    />
                    <IconButton
                      label={showPassword ? t('隐藏配对密码') : t('显示配对密码')}
                      className="h-[36px] w-[36px]"
                      onClick={() => setShowPassword((value) => !value)}
                    >
                      {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                    </IconButton>
                  </div>
                )}
              </FormField>
            </div>
            <div className="border-t border-qn-border pt-3">
              <Section title={<><Smartphone size={15} />{t('Android 配对')}</>} action={
                <button type="button" className="text-ui-sm text-qn-accent hover:underline" onClick={() => setTab('addresses')}>
                  {t('管理地址')}
                </button>
              }>
                <AccessRow
                  label={t('连接地址')} value={address} options={options}
                  onChange={(value) => { setSelectedAddress(value); setPairQr(null); clearManualCopy() }}
                  copyLabel={t('复制连接信息')} onCopy={() => void copyInfo(address)}
                  disabled={!address || !settings?.hasPassword || dirty || busy !== null}
                  qrLabel={t('显示配对二维码')} expanded={pairQr?.address === address && !dirty} loading={loadingQr}
                  onQr={() => { if (pairQr?.address === address) setPairQr(null); else void showQr() }}
                />
                <p className="text-ui-sm text-qn-muted">
                  {dirty || !settings?.hasPassword
                    ? t('请先保存配对设置，再复制连接信息。')
                    : t('在 Android 上扫码或从剪贴板导入。此信息仅用于直连，可重复使用。其中含配对密码，请勿转发。')}
                </p>
                {pairQr?.address === address && !dirty && (
                  <div className="space-y-2">
                    <ConnectionQr label={t('手机配对二维码')} rows={pairQr.rows} />
                    <p className="text-ui-sm text-qn-muted">{t('二维码含配对密码，请用自己的手机扫描。')}</p>
                  </div>
                )}
                {manualCopy && (
                  <div className="space-y-1.5">
                    <textarea
                      aria-label={t('可手动复制的连接信息')}
                      className="qn-input h-24 resize-none font-mono text-ui-sm"
                      readOnly
                      value={manualCopy}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <button className="qn-button-subtle qn-button-sm" type="button" onClick={clearManualCopy}>
                      {t('收起')}
                    </button>
                  </div>
                )}
              </Section>
            </div>
            <div className="border-t border-qn-border pt-3">
              <Section title={<><Globe size={15} />{t('手机网页版')}</>} action={
                <button type="button" className="text-ui-sm text-qn-accent hover:underline" onClick={() => setTab('addresses')}>
                  {t('网页版外部地址')}
                </button>
              }>
                <SwitchField label={t('启用网页 HTTP，与 Android 共用监听端口')} checked={draft?.webHttpEnabled ?? false}
                  onChange={(value) => patch({ webHttpEnabled: value })} />
                {webLink && (
                  <>
                    <AccessRow
                      label={t('网页访问地址')} value={webLink} options={webLinks}
                      onChange={(value) => { setSelectedLink(value); setWebQr(null); setCopiedWebLink(null) }}
                      copyLabel={t('复制网页链接')} copied={copied} disabled={dirty || busy !== null}
                      onCopy={() => {
                        void copyText(webLink).then((ok) => {
                          setCopiedWebLink(ok ? { link: webLink } : null)
                          if (!ok) setFormError(t('复制网页版链接失败'))
                        })
                      }}
                      qrLabel={t('显示网页二维码')} expanded={webQr?.link === webLink && !dirty} loading={loadingWebQr}
                      onQr={() => void toggleWebQr(webLink)}
                    />
                    {webLink.startsWith('http://') && (
                      <p className="text-ui-sm text-qn-muted">{t('HTTP 未加密，仅在可信网络中使用。公网访问请使用 HTTPS。')}</p>
                    )}
                    {webQr?.link === webLink && !dirty && <ConnectionQr label={t('手机网页二维码')} rows={webQr.rows} />}
                  </>
                )}
              </Section>
            </div>
          </TabsContent>

          <TabsContent value="addresses" className="space-y-5">
            <Section
              title={
                <>
                  <Wifi size={14} /> {t('局域网地址')} <span className="font-normal text-qn-dim">{t('自动检测')}</span>
                </>
              }
            >
              {lanOptions.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5">
                  {lanOptions.map((option) => (
                    <li key={option.value} className="rounded-md bg-qn-fg/[0.05] px-2 py-1 font-mono text-ui-sm">
                      {option.value}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-ui-sm text-qn-muted">{t('未检测到局域网 IPv4，可改用下面的对外地址。')}</div>
              )}
            </Section>

            <Section title={t('对外地址')} action={<span className="font-mono text-ui-sm text-qn-dim">host:port</span>}>
              {draft && draft.publicAddresses.length > 0 && (
                <ul className="space-y-1">
                  {draft.publicAddresses.map((value, index) => (
                    <li key={`${value}-${index}`} className="flex items-center gap-2 rounded-lg bg-qn-fg/[0.04] py-0.5 pl-3 pr-1">
                      <span className="min-w-0 flex-1 truncate font-mono text-ui-sm">{value}</span>
                      <IconButton label={t('删除对外地址')} danger className="h-7 w-7" onClick={() => removeAddress(index)}>
                        <Trash2 size={14} />
                      </IconButton>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex gap-2">
                <input
                  className="qn-input min-w-0 flex-1"
                  aria-label={t('对外地址')}
                  placeholder="frp.example.com:7001"
                  value={addressInput}
                  onChange={(event) => {
                    setAddressInput(event.target.value)
                    setFormError(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      addAddress()
                    }
                  }}
                />
                <button className="qn-button-subtle flex shrink-0 items-center gap-1" type="button" onClick={addAddress}>
                  <Plus size={14} /> {t('添加')}
                </button>
              </div>
              <p className="text-ui-sm text-qn-dim">{t('frp / 端口转发等公网地址，填手机实际访问的地址和端口；保存后生效。')}</p>
            </Section>
            <div className="border-t border-qn-border pt-4">
              <FormField label={t('网页版外部地址')} hint={t('同机 TCP 转发使用 IP 地址时可留空。使用反向代理时可粘贴完整网页链接。')}>
                {(control) => <input {...control} className="qn-input" type="url" autoComplete="off"
                  placeholder="https://qingcode.example.com/web/" value={draft?.webOrigin ?? ''}
                  onChange={(event) => patch({ webOrigin: event.target.value })} />}
              </FormField>
            </div>
          </TabsContent>

          <TabsContent value="devices">
            <Section
              title={t('已配对设备（{count}）', { count: devices.length })}
              action={
                <IconButton label={t('刷新设备列表')} className="h-7 w-7" disabled={busy !== null} onClick={() => void load()}>
                  <RotateCw size={14} />
                </IconButton>
              }
            >
              {devices.length === 0 ? (
                <EmptyState>{t('还没有配对设备。请在「直连访问」或「QingCode Hub」中获取配对信息。')}</EmptyState>
              ) : (
                <>
                <p className="text-ui-sm text-qn-muted">
                  {t('「完整工作台」让设备在浏览器中使用桌面界面，可执行终端命令、修改文件和管理连接，等同于坐在这台电脑前。只为你自己的电脑开启，并使用 HTTPS 地址访问。')}
                </p>
                <p className="text-ui-sm text-qn-muted">{t('撤销手机时，也会把它移出「我的设备」。')}</p>
                <ul className="space-y-1.5">
                  {devices.map((device) => (
                    <li key={device.id} className="flex items-center gap-3 rounded-lg bg-qn-fg/[0.04] px-3 py-2">
                      <Smartphone size={16} className="shrink-0 text-qn-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-ui">{translateMessage(device.name)}</div>
                        <div className="truncate text-ui-sm text-qn-dim">
                          {t('配对 {paired} · 最近在线 {seen} · {ip}', {
                            paired: formatDeviceTime(device.pairedAt),
                            seen: formatDeviceTime(device.lastSeenAt),
                            ip: deviceSource(device.lastIp),
                          })}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-ui-sm text-qn-muted">
                        <span aria-hidden>{t('完整工作台')}</span>
                        <Switch label={t('允许 {name} 使用完整工作台', { name: translateMessage(device.name) })}
                          checked={device.workbench === true} disabled={busy !== null}
                          onChange={(enabled) => void setWorkbench(device.id, enabled)} />
                      </div>
                      <button
                        className="qn-button-subtle qn-button-sm shrink-0 text-qn-danger"
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void revoke(device.id)}
                      >
                        {t('撤销')}
                      </button>
                    </li>
                  ))}
                </ul>
                </>
              )}
            </Section>
          </TabsContent>

          <TabsContent value="security">
            <Section
              title={
                <>
                  <ShieldCheck size={15} /> {t('证书指纹（SHA-256）')}
                </>
              }
              action={
                <button
                  className="qn-button-subtle qn-button-sm"
                  type="button"
                  disabled={busy !== null || confirmRegen}
                  onClick={() => setConfirmRegen(true)}
                >
                  {t('重新生成')}
                </button>
              }
            >
              <div className="break-all rounded-lg bg-qn-fg/[0.04] px-3 py-2 font-mono text-ui-sm leading-5 text-qn-muted">
                {settings?.fingerprint ? groupFingerprint(settings.fingerprint) : t('尚未生成')}
              </div>
              <p className="text-ui-sm text-qn-dim">{t('手机首次连接时会核对该指纹，防止中间人冒充这台电脑。')}</p>
              {confirmRegen && (
                <div className="space-y-2 rounded-lg bg-qn-danger/10 p-3 text-ui">
                  <p>{t('重新生成会更换证书指纹并解除所有已配对设备，已保存的手机连接将失效，须从电脑重新复制连接信息。')}</p>
                  <div className="flex gap-2">
                    <button
                      className="qn-button qn-button-sm"
                      type="button"
                      disabled={busy !== null}
                      onClick={() => {
                        setConfirmRegen(false)
                        void regenerate()
                      }}
                    >
                      {t('确认重新生成')}
                    </button>
                    <button className="qn-button-subtle qn-button-sm" type="button" onClick={() => setConfirmRegen(false)}>
                      {t('取消')}
                    </button>
                  </div>
                </div>
              )}
            </Section>
          </TabsContent>
          <TabsContent value="hub" className="space-y-4">
            <RouteNote action={t('改用直连')} onSwitch={() => setTab('settings')}>
              {t('Hub 适合手机不在电脑身边时使用，无需再设置直连。直连和 Hub 选一种配对即可，配对信息不能混用。')}{devices.length > 0 && ` ${t('已用直连配对的手机，再导入一次这里的配对信息即可改走 Hub。')}`}
            </RouteNote>
            {tab === 'hub' && <HubSettings onOpenAccount={() => setTab('account')} />}
          </TabsContent>
          <TabsContent value="account" className="space-y-4">
            {tab === 'account' && <AccountSettings onOpenHub={() => setTab('hub')} />}
          </TabsContent>
        </TabsRoot>
        {(tab === 'settings' || tab === 'addresses' || (dirty && tab !== 'hub' && tab !== 'account')) && (
          <div className="mt-4 flex items-center justify-between gap-3 border-t border-qn-border pt-4">
            <span className="text-ui-sm text-qn-muted" role="status">
              {dirty ? t('有未保存的修改') : t('电脑需保持运行，手机才能连接。')}
            </span>
            <button className="qn-button shrink-0" type="submit" disabled={!draft || !dirty || busy !== null}>
              {t('保存设置')}
            </button>
          </div>
        )}
      </form>
    </div>
  )
}
