import { useEffect, useState } from 'react'
import { Download, Pencil, RotateCw, Trash2, Unplug, Wifi, X } from 'lucide-react'
import type { ServerResult } from '@qn/protocol'
import { call } from '../../lib/backend'
import { isTargetDisabled, t, translateMessage } from '@qn/codex-client'
import type { DirectTarget, SshTarget, Target } from '../../../../shared/backendApi'
import { sshNodeInstallCommand } from '../../../../shared/sshNodeInstall'
import { openForceUpdate } from '../../components/ForceUpdateDialog'
import { openSshNodeInstall } from '../../components/SshNodeInstallDialog'
import { SshNodeInstallNotice } from '../../components/SshNodeInstallNotice'
import { targetDisplayName } from '../../components/targetName'
import { Checkbox, EmptyState, ErrorNote } from '../../components/ui'
import { canShowServerUpdate, isServerUpdatePending, isTargetBusy, targetStateLabel } from '../../lib/targetStatus'
import { needsSshPassword, useTargets } from '../../store/targets'
import { hostComputerName } from '../../lib/webWorkbench'
import { SettingRow, Switch } from './fields'
import { settingText } from './settingsModel'
import { useSettings } from './settingsStore'

function kindLabel(target: Target): string {
  if (target.kind === 'local') return t('本机')
  if (target.kind === 'ssh') return 'SSH'
  return t('直连')
}

function addressOf(target: Target): string {
  if (target.kind === 'local') return hostComputerName(t('本机进程'))
  if (target.kind === 'direct' && target.node) return t('自动选择局域网或 Hub')
  return `${target.host}:${target.port}`
}

function ServerUpdateStatus({ targetId }: { targetId: string }) {
  const [info, setInfo] = useState<ServerResult<'ping'>>()
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const result = await call('server.req', { targetId, method: 'ping' }) as ServerResult<'ping'>
        if (!stopped) setInfo(result)
      } catch {
        // Target state owns reconnects and will unmount this indicator on disconnect.
      }
      if (!stopped) timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [targetId])
  const agents = info?.sessionAgents
  return <span className="wrap-anywhere text-ui-xs text-qn-muted">
    {info?.sessionVersion && Array.isArray(agents) && agents.length
      ? t('新对话 {version}（{agents}） · 旧版 {old} 正在运行 {turns} 个轮次、{terminals} 个终端', {
          version: info.sessionVersion, agents: agents.join(', '), old: info.serverVersion,
          turns: info.previousTurns ?? 0, terminals: info.previousTerminals ?? 0,
        })
      : t('Server 待更新')}
  </span>
}

function AutoConnectCheckbox({ target }: { target: SshTarget }) {
  const save = useTargets((state) => state.setAutoConnectOnStartup)
  const [saving, setSaving] = useState(false)

  return (
    <Checkbox checked={target.autoConnectOnStartup !== false} disabled={saving || isTargetDisabled(target)} onChange={(enabled) => {
      setSaving(true)
      void save(target.id, enabled).finally(() => setSaving(false))
    }}>
      <span className="sr-only">{targetDisplayName(target)} · </span>
      {t('启动时自动连接')}
    </Checkbox>
  )
}

function ConnectionEnabledSwitch({ target }: { target: Target }) {
  const save = useTargets((state) => state.setEnabled)
  const [saving, setSaving] = useState(false)
  const enabled = !isTargetDisabled(target)

  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="text-ui-sm text-qn-muted" aria-hidden>{enabled ? t('已启用') : t('已禁用')}</span>
      <Switch label={t('启用连接 {name}', { name: targetDisplayName(target) })} checked={enabled} disabled={saving}
        onChange={(next) => {
          setSaving(true)
          void save(target.id, next).finally(() => setSaving(false))
        }} />
    </div>
  )
}

/** 全局的启动恢复与逐台 SSH 自动连接放在同一分区，用户不必跨分区对照。 */
export function ConnectionSection({
  visible,
  ...actions
}: {
  visible: (itemId: string) => boolean
  onConnectTarget?: (id: string) => void
  onEditTarget?: (target: SshTarget | DirectTarget, trigger: HTMLButtonElement) => void
  onRemoveTarget?: (id: string) => void
}) {
  const restore = useSettings((state) => state.settings.general.restoreLastTargetOnStartup)
  const keepAwake = useSettings((state) => state.settings.general.keepAwake)
  const update = useSettings((state) => state.update)
  return (
    <div>
      {visible('restoreLastTargetOnStartup') && (
        <SettingRow {...settingText('restoreLastTargetOnStartup')} controlClassName="sm:w-auto">
          <Switch
            label={settingText('restoreLastTargetOnStartup').title}
            checked={restore}
            onChange={(value) => void update({ general: { restoreLastTargetOnStartup: value } })}
          />
        </SettingRow>
      )}
      {visible('keepAwake') && (
        <SettingRow {...settingText('keepAwake')} controlClassName="sm:w-auto">
          <Switch
            label={settingText('keepAwake').title}
            checked={keepAwake}
            onChange={(value) => void update({ general: { keepAwake: value } })}
          />
        </SettingRow>
      )}
      {visible('connections') && <SavedConnections {...actions} />}
    </div>
  )
}

/** 连接、编辑和删除复用宿主的流程。 */
function SavedConnections({
  onConnectTarget,
  onEditTarget,
  onRemoveTarget,
}: {
  onConnectTarget?: (id: string) => void
  onEditTarget?: (target: SshTarget | DirectTarget, trigger: HTMLButtonElement) => void
  onRemoveTarget?: (id: string) => void
}) {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const connectErrors = useTargets((state) => state.connectErrors)
  const loaded = useTargets((state) => state.loaded)
  const load = useTargets((state) => state.load)
  const disconnect = useTargets((state) => state.disconnect)
  const markErrorsSeen = useTargets((state) => state.markErrorsSeen)

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  // 页面可见即视为已读：当前及页面打开期间新出现的失败都不再亮侧栏红点。
  useEffect(() => {
    markErrorsSeen()
  }, [states, markErrorsSeen])

  if (targets.length === 0) {
    return <EmptyState>{t('正在读取已保存的连接…')}</EmptyState>
  }

  const failure = t('连接失败')
  return (
    <ul className="space-y-1.5 pt-3 first:pt-0">
      {targets.map((target) => {
        const disabled = isTargetDisabled(target)
        // 账户机器的地址和授权随名单更新，移除要在「我的设备」里操作。
        const accountNode = target.kind === 'direct' && target.node !== undefined
        const status = states[target.id]
        const state = status?.state ?? 'idle'
        const busy = isTargetBusy(state)
        const connected = state === 'ready'
        const ConnectionIcon = connected ? Unplug : busy ? X : state === 'error' ? RotateCw : Wifi
        const connectionLabel = connected ? t('断开') : busy ? t('取消连接')
          : state === 'error' ? t('重试连接') : t('连接')
        const reason = state === 'error' ? connectErrors[target.id] || status?.detail || '' : ''
        const needsNode = target.kind === 'ssh' && Boolean(sshNodeInstallCommand(reason))
        const needsPassword = !disabled && target.kind === 'ssh' && state === 'idle' &&
          target.autoConnectOnStartup !== false && needsSshPassword(target)
        return (
          <li key={target.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-qn-inset px-3 py-2">
            <div className="min-w-0 flex-1 basis-32">
              <div className="flex items-center gap-2">
                <span className="truncate text-ui text-qn-text">{targetDisplayName(target)}</span>
                <span className="rounded-md bg-qn-fg/[0.06] px-1.5 text-ui-xs leading-5 text-qn-muted">
                  {accountNode ? t('我的设备') : kindLabel(target)}
                </span>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="truncate font-mono text-ui-sm text-qn-dim">{addressOf(target)}</span>
                {busy && target.kind !== 'local' && !disabled && (
                  <span role="status" className="wrap-anywhere text-ui-xs text-qn-muted">
                    {translateMessage(status?.detail || targetStateLabel[state])}
                  </span>
                )}
                {isServerUpdatePending(status) && <ServerUpdateStatus targetId={target.id} />}
                {needsPassword && <span className="text-ui-xs text-qn-muted">{t('自动连接需要已保存的 SSH 密码')}</span>}
              </div>
              {target.kind !== 'local' && target.note && (
                <p className="mt-0.5 wrap-anywhere whitespace-pre-wrap text-ui-sm text-qn-muted select-text">{target.note}</p>
              )}
            </div>
            <ConnectionEnabledSwitch target={target} />
            {target.kind === 'ssh' && <AutoConnectCheckbox target={target} />}
            {target.kind !== 'local' && (connected || busy || onConnectTarget) && (
              <button
                type="button"
                className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1"
                disabled={disabled}
                onClick={() => {
                  if (connected || busy) void disconnect(target.id)
                  else onConnectTarget?.(target.id)
                }}
              >
                <ConnectionIcon size={13} aria-hidden />
                {connectionLabel}
              </button>
            )}
            {!disabled && !needsNode && canShowServerUpdate(target, status) && (
              <button
                type="button"
                className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1"
                disabled={status?.serverUpToDate === true}
                onClick={(event) => openForceUpdate(target, event.currentTarget)}
              >
                <Download size={13} aria-hidden /> {t('强制更新 Server')}
              </button>
            )}
            {target.kind !== 'local' && !accountNode && onEditTarget && (
              <button
                type="button"
                className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1"
                onClick={(event) => onEditTarget(target, event.currentTarget)}
              >
                <Pencil size={13} /> {t('编辑')}
              </button>
            )}
            {target.kind !== 'local' && !accountNode && onRemoveTarget && (
              <button
                type="button"
                className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1 text-qn-danger"
                onClick={() => onRemoveTarget(target.id)}
              >
                <Trash2 size={13} /> {t('删除')}
              </button>
            )}
            {!disabled && target.kind !== 'local' && state === 'error' && (target.kind === 'ssh' && needsNode ? (
              <SshNodeInstallNotice message={reason} className="mt-1 basis-full"
                onInstall={(event) => openSshNodeInstall({ target, trigger: event.currentTarget })} />
            ) : (
              <ErrorNote message={reason && reason !== failure ? `${failure}\n${translateMessage(reason)}` : failure}
                variant="compact" className="basis-full select-text" />
            ))}
          </li>
        )
      })}
    </ul>
  )
}
