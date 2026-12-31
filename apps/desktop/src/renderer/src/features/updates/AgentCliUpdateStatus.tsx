import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { CircleAlert, Copy, Download } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import { AgentIcon } from '../../components/AgentIcon'
import { LoadingIcon } from '../../components/LoadingIcon'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { agentLabel } from '../../lib/agents'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { hostComputerName } from '../../lib/webWorkbench'
import { AgentInstallDialog } from '../settings/AgentInstallDialog'
import { agentPrefs, isSettingsAgent, SETTINGS_AGENT_INFO } from '../settings/settingsModel'
import { useSettings } from '../settings/settingsStore'
import {
  agentUpdatesParams,
  cliUpdateRows,
  installedPathToSave,
  needsNpmInstall,
  startableRows,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_ON_OPEN_MS,
  useAgentCliUpdates,
  type CliUpdateRow,
} from './agentCliUpdates'
import { AgentUpdateAllDialog, AgentUpdateConfirmDialog, AgentUpdateFailedDialog } from './AgentUpdateDialog'

type Pending = { kind: 'confirm' | 'failed'; targetId: string; agent: AgentKind }

/** 已连接目标的 id 与检测参数；参数随设置里的程序路径和安装源变化。 */
function useReadyTargets() {
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const settings = useSettings((state) => state.settings)
  const loaded = useSettings((state) => state.loaded)
  return useMemo(() => loaded ? targets
    .filter((target) => states[target.id]?.state === 'ready')
    .map((target) => ({ target, params: agentUpdatesParams(target, settings) })) : [],
  [targets, states, settings, loaded])
}

function RowStatus({ row, onUpdate, onInstall, onDetails }: {
  row: CliUpdateRow
  onUpdate: () => void
  /** Absent on direct targets, which cannot install programs. */
  onInstall?: () => void
  onDetails: () => void
}) {
  const { info, run } = row
  if (run?.state === 'queued') {
    return <span className="shrink-0 text-qn-muted">{t('已排队')}</span>
  }
  if (run?.state === 'running') {
    return <span className="flex shrink-0 items-center gap-1.5 text-qn-muted">{t('正在更新…')}<LoadingIcon size={12} /></span>
  }
  if (run?.state === 'failed') {
    return (
      <button type="button" className="qn-button-subtle qn-button-xs flex shrink-0 items-center gap-1" onClick={onDetails}>
        <CircleAlert size={12} className="text-qn-danger" aria-hidden />{t('更新失败')}
      </button>
    )
  }
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-2">
      <span className="truncate text-ui-xs text-qn-muted tabular-nums">{info.installed ?? '?'} → {info.latest}</span>
      {info.runnable ? (
        <button type="button" className="qn-button-subtle qn-button-xs" onClick={onUpdate}>{t('更新')}</button>
      ) : info.command ? (
        <button type="button" className="qn-button-subtle qn-button-xs flex items-center gap-1"
          data-qn-tip={t('在目标机终端运行：{command}', { command: info.command })}
          onClick={(event) => void copyText(info.command!, event.currentTarget)}>
          <Copy size={12} aria-hidden />{t('复制命令')}
        </button>
      ) : onInstall && needsNpmInstall(info) ? (
        <button type="button" className="qn-button-subtle qn-button-xs" onClick={onInstall}>{t('更新')}</button>
      ) : null}
    </span>
  )
}

/**
 * 底栏的 Agent CLI 更新入口：已连接的各目标上有新版本、正在升级或升级失败时显示，
 * 按「此电脑」与各远程目标分组。升级只在用户确认后执行，不自动、不后台升级。
 */
export function AgentCliUpdateStatus() {
  const ready = useReadyTargets()
  const settings = useSettings((state) => state.settings)
  const byTarget = useAgentCliUpdates((state) => state.byTarget)
  const runs = useAgentCliUpdates((state) => state.runs)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  // Keeps the row as it was when opened: changing the install source rechecks versions and may drop the live row.
  const [installing, setInstalling] = useState<CliUpdateRow | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const readyKey = JSON.stringify(ready.map(({ target, params }) => [target.id, params]))

  // 目标连上或检测参数变化时检测一次；多处底栏同时挂载时由 store 去重。
  useEffect(() => {
    const check = useAgentCliUpdates.getState().check
    for (const { target, params } of ready) void check(target.id, params, UPDATE_CHECK_INTERVAL_MS)
    // readyKey 已涵盖 ready 的内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyKey])

  const rows = useMemo(() => cliUpdateRows(ready.map(({ target }) => target.id), byTarget, runs,
    (targetId, agent) => !isSettingsAgent(agent) || agentPrefs(settings, targetId, agent).enabled !== false),
  [ready, byTarget, runs, settings])

  const pendingRow = pending && rows.find((row) => row.targetId === pending.targetId && row.agent === pending.agent)
  const pendingTarget = pending && ready.find(({ target }) => target.id === pending.targetId)
  const dialogs = pendingRow && pendingTarget ? (
    pending.kind === 'confirm' ? (
      <AgentUpdateConfirmDialog agent={pendingRow.agent} targetName={targetDisplayName(pendingTarget.target)} info={pendingRow.info}
        onConfirm={() => void useAgentCliUpdates.getState().run(pendingRow.targetId, pendingRow.agent, pendingTarget.params, pendingRow.info.command ?? '')}
        onClose={() => setPending(null)} />
    ) : pendingRow.run?.state === 'failed' ? (
      <AgentUpdateFailedDialog agent={pendingRow.agent} targetName={targetDisplayName(pendingTarget.target)}
        command={pendingRow.run.command} message={pendingRow.run.message} output={pendingRow.run.output}
        onClose={() => {
          useAgentCliUpdates.getState().dismiss(pendingRow.targetId, pendingRow.agent)
          setPending(null)
        }} />
    ) : null
  ) : null

  const startable = startableRows(rows)
  const nameOf = (targetId: string) => {
    const entry = ready.find(({ target }) => target.id === targetId)
    return entry ? (entry.target.kind === 'local' ? hostComputerName(t('此电脑')) : targetDisplayName(entry.target)) : targetId
  }
  const allDialog = confirmAll && startable.length > 0 ? (
    <AgentUpdateAllDialog
      items={startable.map((row) => ({ key: `${row.targetId}\n${row.agent}`, agent: row.agent, targetName: nameOf(row.targetId), info: row.info }))}
      onConfirm={() => void useAgentCliUpdates.getState().runAll(startable.flatMap((row) => {
        const params = ready.find(({ target }) => target.id === row.targetId)?.params
        return params ? [{ targetId: row.targetId, agent: row.agent, params, command: row.info.command ?? '' }] : []
      }))}
      onClose={() => setConfirmAll(false)} />
  ) : null

  const installTarget = installing && ready.find(({ target }) => target.id === installing.targetId)?.target
  const installInfo = installing && SETTINGS_AGENT_INFO.find((item) => item.id === installing.agent)
  const installDialog = installing && installTarget && installInfo ? (
    <AgentInstallDialog targetId={installTarget.id} targetName={nameOf(installTarget.id)} info={installInfo}
      source={settings.general.agentInstallSource ?? 'official'}
      onSourceChange={(source) => void useSettings.getState().update({ general: { agentInstallSource: source } })}
      replacing={{ installed: installing.info.installed, latest: installing.info.latest }}
      onInstalled={(result) => {
        setInstalling(null)
        const { settings: current, update } = useSettings.getState()
        const path = installedPathToSave(result, agentPrefs(current, installTarget.id, installInfo.id).path)
        // The store applies the patch immediately, so the recheck below already uses the new path.
        if (path) void update({ agents: { [installTarget.id]: { [installInfo.id]: { path } } } })
        void useAgentCliUpdates.getState().check(installTarget.id, agentUpdatesParams(installTarget, useSettings.getState().settings), 0)
      }}
      onClose={() => setInstalling(null)} returnFocus={triggerRef} />
  ) : null

  const running = rows.some((row) => row.run?.state === 'running' || row.run?.state === 'queued')
  const failed = rows.some((row) => row.run?.state === 'failed')
  const groups = ready.filter(({ target }) => rows.some((row) => row.targetId === target.id))
  // 只有本机时不显示分组标题，减少层级。
  const showHeadings = groups.length > 1 || groups.some(({ target }) => target.kind !== 'local')
  const label = running ? t('正在更新 CLI') : failed ? t('CLI 更新失败') : t('有 {count} 个 CLI 更新可用', { count: rows.length })

  return (
    <>
      {rows.length > 0 && <PopoverRoot open={open} onOpenChange={(value) => {
        setOpen(value)
        if (!value) return
        // 打开时缩短检测间隔，在终端里手动升级过的条目随即消失。
        const check = useAgentCliUpdates.getState().check
        for (const { target, params } of ready) void check(target.id, params, UPDATE_CHECK_ON_OPEN_MS)
      }}>
        <PopoverTrigger asChild>
          <button ref={triggerRef} type="button" aria-label={label} data-qn-tip={label}
            className="-my-0.5 flex shrink-0 items-baseline gap-1 rounded-md px-1 py-0.5 text-ui-xs text-qn-muted tabular-nums hover:bg-qn-hover data-[state=open]:bg-qn-hover">
            {/* 底栏按基线对齐。图标没有文字基线，若排第一会让按钮以图标底边对齐文字基线而整体上浮；
                图标改为居中、不参与基线，按钮基线取自数字，与 CPU、内存读数对齐。
                数字没有下伸部分，视觉中心比行框中心低约 0.06em，图标同步下移，否则看起来偏高。 */}
            {running ? <LoadingIcon size={12} className="translate-y-[0.06em] self-center" /> : failed
              ? <CircleAlert size={13} className="translate-y-[0.06em] self-center text-qn-danger" aria-hidden />
              : <Download size={13} className="translate-y-[0.06em] self-center" aria-hidden />}
            <span className="text-qn-text">{rows.length}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" side="top" aria-labelledby={titleId}
          className="flex max-h-[min(480px,var(--radix-popover-content-available-height))] w-80 max-w-[calc(100vw-16px)] flex-col overflow-hidden text-ui-sm">
          <div className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
            <h2 id={titleId} className="flex-1 font-semibold">{t('Agent CLI 更新')}</h2>
            {/* 只有一条可执行时与行内「更新」重复，不显示。 */}
            {startable.length > 1 && (
              <button type="button" className="qn-button-subtle qn-button-xs"
                onClick={() => { setOpen(false); setConfirmAll(true) }}>
                {t('全部更新（{count}）', { count: startable.length })}
              </button>
            )}
          </div>
          <div className="qn-scroll min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
            {groups.map(({ target }) => (
              <section key={target.id} aria-label={target.kind === 'local' ? hostComputerName(t('此电脑')) : targetDisplayName(target)}>
                {showHeadings && (
                  <h3 className="truncate px-2 pb-1 pt-2 text-ui-xs text-qn-muted">
                    {target.kind === 'local' ? hostComputerName(t('此电脑')) : targetDisplayName(target)}
                  </h3>
                )}
                <ul>
                  {rows.filter((row) => row.targetId === target.id).map((row) => (
                    <li key={row.agent} className="flex h-9 items-center gap-2 rounded-md px-2 hover:bg-qn-hover">
                      <AgentIcon agent={row.agent} size={14} />
                      <span className="min-w-0 flex-1 truncate text-qn-text">{agentLabel(row.agent)}</span>
                      <RowStatus row={row}
                        onUpdate={() => { setOpen(false); setPending({ kind: 'confirm', targetId: row.targetId, agent: row.agent }) }}
                        {...(target.kind === 'direct' ? {} : { onInstall: () => { setOpen(false); setInstalling(row) } })}
                        onDetails={() => { setOpen(false); setPending({ kind: 'failed', targetId: row.targetId, agent: row.agent }) }} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </PopoverContent>
      </PopoverRoot>}
      {dialogs}
      {allDialog}
      {installDialog}
    </>
  )
}
