import { t } from '@qn/codex-client'
import { Check, ChevronRight, KeyRound, LogOut, Network, Pencil, Plus, ScanLine, Settings, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { browserBuild } from '../browserGateway'
import { getGateway } from '../client'
import { formatConnectionAddress, isHubHost, isValidPairingCode, normalizeFingerprint, parseAddress } from '../link'
import { connectionName, pageName } from '../names'
import { getWindowNativePort } from '../native'
import { errorCode, friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import type { ConnectionStatus } from '../types'
import { useAccount } from '../accountState'
import { useDevices } from '../devices'
import { AccountEntry, AccountMachines, DeviceSort, Latency } from './AccountMachines'
import { BrowserDesktops } from './BrowserDesktops'
import { BrowserLoginForm } from './BrowserLoginForm'
import { WorkbenchEntry } from './WorkbenchEntry'
import { HubConnections } from './HubConnections'
import { accountLabel, HubAccount, useHubMenu } from './HubPortalMenu'
import { HoldMenuButton } from './HoldMenu'
import { MobileSettings } from './MobileSettings'
import { usePairScan } from './PairScanner'
import { PullToRefresh } from './PullToRefresh'
import { Badge, Button, Card, Dialog, Field, Header, Loading, Note, SheetAction, StatusDot } from './ui'
import { WorkspaceIcon } from './WorkspaceHome'
import { toast } from '../toast'

const stateText: Record<ConnectionStatus, string> = {
  online: t('待连接'),
  offline: t('离线'),
  mismatch: t('证书已变化'),
  checking: t('检测中…'),
  unknown: t('待连接'),
}

function probeTone(status: ConnectionStatus): 'warn' | 'danger' | 'muted' {
  if (status === 'checking') return 'warn'
  if (status === 'mismatch') return 'danger'
  return 'muted'
}

export function ConnectionsPage() {
  const connections = useApp((s) => s.connections)
  const hasAccount = useAccount((s) => s.accountId !== null)
  const devices = useDevices()
  // 账户机器单独成组，下面的列表只放不在账户里的配对电脑。
  const paired = devices.filter((device) => !device.node).flatMap((device) => device.routes)
  const statuses = useApp((s) => s.connectionStatus)
  const versionErrors = useApp((s) => s.connectionVersionErrors)
  const latencies = useApp((s) => s.connectionLatencyMs)
  const activeId = useApp((s) => s.activeId)
  const booting = useApp((s) => s.booting)
  const loadError = useApp((s) => s.error)
  const mock = useApp((s) => s.mock)
  const gatewayConnected = useApp(gatewayAvailable)
  const needsRepair = useApp((s) => s.needsRepair)
  const beginRepair = useApp((s) => s.beginRepair)
  const activate = useApp((s) => s.activate)
  const openAddForm = useApp((s) => s.openAddForm)
  const openEditForm = useApp((s) => s.openEditForm)
  const removeConnection = useApp((s) => s.removeConnection)
  const pasteFromClipboard = useApp((s) => s.pasteFromClipboard)
  const refreshStatuses = useApp((s) => s.refreshStatuses)
  const [menu, setMenu] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [settings, setSettings] = useState(false)
  const [showHub, setShowHub] = useState(false)
  const [viaHub, setViaHub] = useState(false)
  const nativeHub = !browserBuild && Boolean(getWindowNativePort())
  const webRepair = browserBuild && activeId !== null && Boolean(needsRepair[activeId])
  // A shared Hub session holds one connection, but its account can have more computers.
  const hubConn = browserBuild && !webRepair ? connections.find((conn) => conn.hubDeviceId) : undefined
  const hub = useHubMenu(Boolean(hubConn))
  const refresh = async () => { await Promise.all([refreshStatuses(), hubConn && hub.reload()]) }
  useEffect(() => {
    if (!booting && connections.length) void refreshStatuses('reuse')
  }, [booting, connections, refreshStatuses])

  const selected = connections.find((item) => item.id === menu)
  const canScan = Boolean(getWindowNativePort())
  const { scanning, scan, scanner } = usePairScan()
  const addFromScan = async () => {
    const link = await scan()
    // 扫码期间可能已从系统相机带入配对链接，不覆盖正在填写的表单。
    if (!link || useApp.getState().form) return
    openAddForm()
    useApp.getState().setFormPaste(link)
    if (useApp.getState().parsePaste()) void useApp.getState().connectImported()
  }
  const addFromClipboard = async () => {
    openAddForm()
    if (await pasteFromClipboard()) void useApp.getState().connectImported()
  }
  async function confirmRemoval(id: string) {
    if (!browserBuild) {
      setPendingDelete(null)
      await removeConnection(id)
      return
    }
    const connection = connections.find((item) => item.id === id)
    const browser = getGateway().browser
    if (!connection || !browser || signingOut) return
    setSigningOut(true)
    try {
      await browser.signOut(connection)
      window.location.reload()
    } catch (err) {
      if (errorCode(err) === 'unauthorized') window.location.reload()
      else {
        setSigningOut(false)
        toast(friendlyError(err, t('退出登录失败')), { tone: 'error' })
      }
    }
  }
  return (
    <>
      {scanner}
      <PullToRefresh className="qn-body qn-scroll qn-workspace"
        label={pageName('connections')} disabled={booting || connections.length === 0 || webRepair} connection="reuse" onRefresh={refresh}>
        <header className="qn-workspace-title">
          <div className="qn-workspace-context">
            {hasAccount ? <h1 className="qn-hero-title text-qn-text">QingCode</h1> : (
              <span className="text-[13px]">{[hubConn ? hub.data ? accountLabel(hub.data) : 'Hub' : webRepair || paired.length === 0 ? t('尚未配对电脑') : paired.length === 1 ? t('已配对 1 台电脑')
                : t('已配对 {count} 台电脑', { count: paired.length }), mock && t('浏览器预览')].filter(Boolean).join(' · ')}</span>
            )}
            <div className="flex">
              {browserBuild && !hubConn && new URLSearchParams(location.search).has('open') && (
                <Button variant="ghost" onClick={() => location.assign('/web/hub/')}>{t('切换电脑或账号')}</Button>
              )}
              {!hasAccount && !browserBuild && !booting && <DeviceSort devices={devices} />}
              {connections.length > 0 && !webRepair && (
                <Button variant="ghost" className="qn-list-action" onClick={() => void refresh()} aria-label={t('刷新连接')}>
                  <WorkspaceIcon name="refresh" />
                </Button>
              )}
              <Button variant="ghost" className="qn-list-action" onClick={() => setSettings(true)} aria-label={t('应用设置')}>
                <Settings size={20} strokeWidth={1.75} />
              </Button>
            </div>
          </div>
          {!hasAccount && (browserBuild || connections.length > 0) && <h1 className="qn-hero-title">QingCode</h1>}
          {hasAccount && mock && <span className="text-[13px] text-qn-muted">{t('浏览器预览')}</span>}
        </header>
        {booting ? <Loading text={t('正在读取已保存的连接…')} /> : browserBuild && (webRepair || connections.length === 0) ? (
          <BrowserLoginForm needsRepair={webRepair} loadError={webRepair ? null : loadError} />
        ) : connections.length === 0 && !hasAccount ? (
          <div className="qn-onboard">
            <h1 className="qn-hero-title">QingCode</h1>
            <p className="qn-onboard-lead">{t('用手机接着跟电脑上的 AI 对话。先在电脑上做这三步：')}</p>
            {nativeHub && <div className="qn-segment" role="group" aria-label={t('连接方式')}>
              <button type="button" aria-pressed={!viaHub} onClick={() => setViaHub(false)}>{t('同一 Wi-Fi')}</button>
              <button type="button" aria-pressed={viaHub} onClick={() => setViaHub(true)}>{t('不在一起')}</button>
            </div>}
            {viaHub ? <ol className="qn-onboard-steps">
              <li><span>1</span>{t('打开「设置 → 远程访问 → 我的设备」，登录 Hub')}</li>
              <li><span>2</span>{t('在「我的设备」点「添加手机」')}</li>
              <li><span>3</span>{t('5 分钟内用手机扫二维码，手机无需登录 Hub')}</li>
            </ol> : <ol className="qn-onboard-steps">
              <li><span>1</span>{t('打开 QingCode，点左下角的手机图标')}</li>
              <li><span>2</span>{t('打开「启用手机直连」，设一个配对密码并保存')}</li>
              <li><span>3</span>{canScan ? t('在「Android 配对」里点「二维码」，再用手机扫它') : t('点「复制连接信息」，再回到这里粘贴')}</li>
            </ol>}
            {canScan && <Button variant="primary" className="qn-button-cta w-full" disabled={scanning} onClick={() => void addFromScan()}>
              <ScanLine size={17} aria-hidden />{scanning ? t('正在扫码…') : t('扫码连接')}
            </Button>}
            <Button variant={canScan ? 'default' : 'primary'} className={canScan ? 'w-full' : 'qn-button-cta w-full'} onClick={() => void addFromClipboard()}>{t('从剪贴板导入')}</Button>
            <button type="button" className="qn-empty-action qn-pressable" onClick={openAddForm}>
              <Plus size={17} aria-hidden />{t('手动添加')}
            </button>
            <p className="qn-onboard-hint">{(viaHub
              ? t('通过自托管的 QingCode Hub 中转，登录码由 Hub 管理员提供。电脑上的 QingCode 需要一直开着。')
              : t('手机和电脑要连同一个 Wi-Fi，电脑上的 QingCode 需要一直开着。'))
              .split(/(?<=[，。])/).map((part) => <span key={part}>{part}</span>)}</p>
            {!browserBuild && <p className="qn-onboard-hint">{t('已在电脑上创建账户时，在「我的设备」点「添加手机」，扫码后自动加入账户。')}</p>}
          </div>
        ) : hubConn ? <HubAccount conn={hubConn} hub={hub} /> : (
          <>
            {!browserBuild && <AccountMachines onMenu={setMenu} />}
            {hasAccount && paired.length > 0 && <h2 className="qn-machines-title">{t('单独配对的电脑')}</h2>}
            <div className="qn-connection-list">
              {paired.map((conn) => {
                const current = conn.id === activeId
                const repair = needsRepair[conn.id]
                const incompatible = !!versionErrors[conn.id]
                // HTTPS 探测只能确认地址可达。与当前手机建立配对事件流后才显示已连接。
                const connected = current && gatewayConnected
                const probe = statuses[conn.id] ?? 'unknown'
                const tone = repair || incompatible ? 'danger' : connected ? 'ok' : probeTone(probe)
                const label = repair ? t('重新配对') : incompatible ? t('版本不兼容') : connected ? t('已连接') : stateText[probe]
                const latency = !repair && !incompatible && (connected || probe === 'online') ? latencies[conn.id] : null
                return (
                  <div key={conn.id} className="qn-connection-card pr-3" data-current={current || undefined}>
                    <button type="button" className="qn-row-trigger" onClick={() => void activate(conn.id, 'targets')}>
                      <span className="qn-connection-icon" aria-hidden>
                        <WorkspaceIcon name="connections" />
                      </span>
                      <span className="qn-row-copy qn-connection-details">
                        <span className="qn-list-primary qn-clamp-2">{connectionName(conn.name)}</span>
                        <span className="qn-subtitle qn-connection-address">{isHubHost(conn.host) ? 'Hub · ' : ''}{formatConnectionAddress(conn.host, conn.port)}</span>
                        <span className="qn-connection-status">
                          <Badge tone={tone}>{label}</Badge>
                          {latency != null && <Latency ms={latency} />}
                          {current && !connected && connections.length > 1 && <span className="text-[11px] text-qn-muted">{t('当前电脑')}</span>}
                        </span>
                      </span>
                    </button>
                    <HoldMenuButton row=".qn-connection-card" variant="ghost" className="qn-list-action qn-connection-menu" aria-haspopup="dialog"
                      onClick={() => setMenu(conn.id)} aria-label={t('{name} 的连接操作', { name: connectionName(conn.name) })}>
                      <WorkspaceIcon name="more" />
                    </HoldMenuButton>
                    <StatusDot tone={tone} label={label} />
                  </div>
                )
              })}
            </div>
          </>
        )}
        {!browserBuild && !booting && (nativeHub || hasAccount || connections.length > 0) && <div className="qn-list-group qn-connection-actions">
          <AccountEntry />
          {nativeHub && (
            <button type="button" className="qn-row-trigger" aria-haspopup="dialog" aria-label={t('管理 Hub 设备')}
              aria-describedby="qn-hub-entry-hint" onClick={() => setShowHub(true)}>
              <span className="qn-connection-icon" aria-hidden><Network size={20} strokeWidth={1.75} /></span>
              <span className="qn-row-copy qn-connection-details">
                <span className="qn-list-primary">{t('管理 Hub 设备')}</span>
                <span id="qn-hub-entry-hint" className="qn-subtitle qn-connection-address">{hasAccount ? t('可选，查看在线电脑或改走 Hub 线路') : t('登录 Hub 申请加入我的设备')}</span>
              </span>
              <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
            </button>
          )}
          {(hasAccount || connections.length > 0) && (
            <button type="button" className="qn-row-trigger" onClick={openAddForm}>
              <span className="qn-connection-icon" aria-hidden><Plus size={20} strokeWidth={1.75} /></span>
              <span className="qn-row-copy qn-list-primary">{t('添加连接')}</span>
              <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
            </button>
          )}
        </div>}
        {browserBuild && !hubConn && !booting && !webRepair && <WorkbenchEntry access={connections[0]?.workbench} />}
        {browserBuild && !hubConn && !booting && <BrowserDesktops />}
      </PullToRefresh>
      {nativeHub && showHub && <HubConnections onClose={() => setShowHub(false)} />}
      {settings && <MobileSettings onClose={() => setSettings(false)} />}
      {selected && (
        <Dialog title={connectionName(selected.name)} onClose={() => setMenu(null)}>
          <p className="mb-3 text-xs text-qn-muted">{formatConnectionAddress(selected.host, selected.port)}</p>
          <div className="qn-sheet-actions">
            {!browserBuild && <>
              <SheetAction icon={Pencil} onClick={() => { setMenu(null); openEditForm(selected.id) }}>{t('编辑连接')}</SheetAction>
              <SheetAction icon={KeyRound} onClick={() => { setMenu(null); beginRepair(selected.id) }}>{t('重新配对')}</SheetAction>
            </>}
            <SheetAction icon={browserBuild ? LogOut : Trash2} danger onClick={() => { setMenu(null); setPendingDelete(selected.id) }}>
              {browserBuild ? t('退出登录') : t('删除连接')}
            </SheetAction>
          </div>
        </Dialog>
      )}
      {pendingDelete && (
        <Dialog title={browserBuild ? t('退出登录') : t('删除连接')} onClose={() => { if (!signingOut) setPendingDelete(null) }}>
          <p className="mb-4 text-sm text-qn-muted">{browserBuild ? t('退出后需要重新登录才能访问这台电脑。') : devices.some((device) => device.node && device.routes.some((conn) => conn.id === pendingDelete))
            ? t('删除后仍可通过账户连接这台电脑，但看不到经它连接的 SSH 主机。需要时重新配对。') : t('删除后需要重新配对才能访问这台电脑。')}</p>
          <div className="flex gap-2">
            <Button className="flex-1" disabled={signingOut} onClick={() => setPendingDelete(null)}>{t('取消')}</Button>
            <Button className="flex-1" variant="danger" disabled={signingOut} onClick={() => void confirmRemoval(pendingDelete)}>
              {browserBuild ? t('退出登录') : t('删除')}
            </Button>
          </div>
        </Dialog>
      )}
    </>
  )
}

export function ConnectionFormPage() {
  const form = useApp((s) => s.form)
  const closeForm = useApp((s) => s.closeForm)
  const setFormPaste = useApp((s) => s.setFormPaste)
  const parsePaste = useApp((s) => s.parsePaste)
  const pasteFromClipboard = useApp((s) => s.pasteFromClipboard)
  const updateDraft = useApp((s) => s.updateDraft)
  const testConnection = useApp((s) => s.testConnection)
  const pairAndSave = useApp((s) => s.pairAndSave)
  const connectImported = useApp((s) => s.connectImported)
  const saveEdit = useApp((s) => s.saveEdit)
  const { scanning, scan: scanPairLink, scanner } = usePairScan()
  const [reimport, setReimport] = useState(false)

  if (!form) return null
  const isEdit = form.mode === 'edit'
  const isRepair = form.mode === 'repair'
  const title = isEdit ? t('编辑连接') : isRepair ? t('重新配对') : t('添加连接')
  const imported = Boolean(normalizeFingerprint(form.draft.fp))
  const codeOk = isValidPairingCode(form.draft.code)
  const oneTimeCode = codeOk && isHubHost(form.draft.host)
  const onHostBlur = () => {
    const parsed = parseAddress(form.draft.host)
    if (parsed && parsed.host !== form.draft.host) {
      updateDraft('host', parsed.host)
      if (parsed.port !== null) updateDraft('port', String(parsed.port))
    }
  }

  const scan = async () => {
    const requestForm = useApp.getState().form
    const link = await scanPairLink()
    if (!link || requestForm !== useApp.getState().form) return
    setFormPaste(link)
    importInfo()
  }
  const importInfo = () => {
    setReimport(false)
    if (parsePaste()) void connectImported()
  }
  const importClipboard = async () => {
    setReimport(false)
    if (await pasteFromClipboard()) void connectImported()
  }

  return (
    <>
      {scanner}
      <Header title={title}
        subtitle={isEdit ? t('修改名称或地址') : isRepair ? t('请从同一台电脑复制新的连接信息') : t('配对到自己的电脑')}
        onBack={form.saving ? undefined : closeForm} />
      <fieldset className="qn-body qn-scroll min-w-0" disabled={form.saving}>
        {!isEdit && imported && !reimport && (
          <div className="qn-imported mb-3">
            <Check size={16} className="shrink-0 text-qn-ok" aria-hidden />
            <span className="min-w-0 flex-1">{codeOk ? t('已读到电脑信息，点下面的「配对并保存」就连上了') : t('已读到电脑信息，再填上配对密码就能连接')}</span>
            <button type="button" className="qn-note-action" onClick={() => setReimport(true)}>{t('重新导入')}</button>
          </div>
        )}
        {!isEdit && (!imported || reimport) && (
          <Card className="mb-3">
            <p className="mb-3 text-sm">{t('在同一 Wi-Fi 时用直连。在电脑上打开「设置 → 远程访问 → 直连访问」，扫「Android 配对」的二维码，或点「复制连接信息」后在这里导入。')}</p>
            <p className="mb-3 text-xs text-qn-muted">{t('不在同一 Wi-Fi 时用 Hub。在电脑的「我的设备」页点「添加手机」，手机无需登录 Hub。两种方式选一种即可。')}</p>
            {getWindowNativePort() && (
              <Button className="mb-2 w-full" disabled={scanning} onClick={() => void scan()}>
                {scanning ? t('正在扫码…') : t('扫码导入')}
              </Button>
            )}
            <Button className="w-full" onClick={() => void importClipboard()}>
              {t('从剪贴板导入')}
            </Button>
            <details className="qn-details mt-1">
              <summary>{t('手动粘贴')}</summary>
              <Field label={t('连接信息')}>
                <textarea className="qn-textarea" rows={3} value={form.paste} placeholder={t('粘贴电脑端复制的连接信息…')}
                  onChange={(event) => setFormPaste(event.target.value)} />
              </Field>
              <Button className="w-full" disabled={!form.paste.trim()} onClick={importInfo}>{t('导入信息')}</Button>
            </details>
          </Card>
        )}

        {(imported || isEdit) && (
          <Card>
            <Field label={t('名称')}>
              <input className="qn-input" value={connectionName(form.draft.name)} placeholder={t('例如：工作电脑')}
                onChange={(event) => updateDraft('name', event.target.value)} />
            </Field>
            <p className="qn-subtitle qn-mono mb-1">{formatConnectionAddress(form.draft.host, Number(form.draft.port))}</p>
            <details className="qn-details" open={isEdit || undefined}>
              <summary>{t('地址、端口和证书指纹')}</summary>
              <Field label={t('主机')} hint={t('IPv4、IPv6 或域名，也可输入 host:port')}>
                <input className="qn-input qn-mono" value={form.draft.host} placeholder={t('例如 frp.example.com:7001')}
                  autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  onChange={(event) => updateDraft('host', event.target.value)} onBlur={onHostBlur} />
              </Field>
              <Field label={t('端口')}>
                <input className="qn-input qn-mono" inputMode="numeric" value={form.draft.port}
                  onChange={(event) => updateDraft('port', event.target.value)} />
              </Field>
              <div className="qn-label">{t('证书指纹')}</div>
              <div className="qn-mono mb-3 qn-surface p-2 text-xs">
                {normalizeFingerprint(form.draft.fp) ?? t('待导入')}
              </div>
            </details>
            {!isEdit && oneTimeCode && <p className="qn-hint">{t('通过 Hub 连接。配对信息 5 分钟内有效，仅可使用一次，配对后可长期连接。')}</p>}
            {!isEdit && !oneTimeCode && (
              <Field label={t('配对密码')} hint={t('只在配对时使用')}>
                <input className="qn-input" type="password" value={form.draft.code} placeholder={t('电脑端设置的配对密码')}
                  autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  onChange={(event) => updateDraft('code', event.target.value)} />
              </Field>
            )}
            {isEdit && (
              <details className="qn-details">
                <summary>{t('从新连接信息导入地址')}</summary>
                <Field label={t('新连接信息')}>
                  <textarea className="qn-textarea" rows={2} value={form.paste}
                    onChange={(event) => setFormPaste(event.target.value)} />
                </Field>
                <div className="mb-3 flex flex-wrap gap-2">
                  <Button className="flex-1" onClick={() => void pasteFromClipboard()}>{t('从剪贴板导入')}</Button>
                  <Button className="flex-1" disabled={!form.paste.trim()} onClick={parsePaste}>{t('导入地址')}</Button>
                </div>
              </details>
            )}
            {form.probe && <Note message={t('指纹核对通过 · {name}', { name: form.probe.name || t('电脑') })} tone="ok" />}
            {!isEdit && form.draft.code && !codeOk && <Note message={t('配对密码需要 6–20 位且不含空白字符。')} tone="warn" />}
          </Card>
        )}
        {form.error && <div className="mt-3"><Note message={form.error} tone="error" /></div>}
        {form.fpMismatch && <div className="mt-3"><Note message={form.fpMismatch} tone="error" /></div>}
      </fieldset>
      {(imported || isEdit) && (
        <div className="qn-footer flex flex-wrap gap-2">
          <Button className="flex-1" disabled={form.testing || form.saving} onClick={() => void testConnection()}>
            {form.testing ? t('测试中…') : t('测试连接')}
          </Button>
          <Button className="qn-button-cta flex-1" variant="primary" disabled={form.testing || form.saving || Boolean(form.fpMismatch)}
            onClick={() => void (isEdit ? saveEdit() : pairAndSave())}>
            {form.saving ? isEdit ? t('保存中…') : t('正在连接…') : isEdit ? t('保存修改') : t('配对并保存')}
          </Button>
        </div>
      )}
    </>
  )
}
