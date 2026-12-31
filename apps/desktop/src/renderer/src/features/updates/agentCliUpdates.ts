import { create } from 'zustand'
import { t, translateMessage } from '@qn/codex-client'
import type {
  AgentInstallResult,
  AgentInstallSource,
  AgentKind,
  AgentUpdateInfo,
  AgentUpdateParams,
  AgentUpdateResult,
  AgentUpdatesParams,
  AgentUpdatesResult,
} from '@qn/protocol'
import type { AppSettings, Target } from '../../../../shared/backendApi'
import { BackendCallError, call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { agentPrefs, SETTINGS_AGENTS } from '../settings/settingsModel'

// 各目标 Agent CLI 的新版本与升级进度，供底栏 CLI 更新入口与「设置 → 智能体」共用。
// 版本检测走 daemon 的 agent.updates（最新版本每天联网一次，已安装版本每次重读）；
// 升级走 agent.update，只在用户确认后执行白名单命令（合规 §7）。

/** 同一目标与参数在这段时间内不重复检测；打开面板时放宽到 10 秒，便于看到在终端里手动升级的结果。 */
export const UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000
export const UPDATE_CHECK_ON_OPEN_MS = 10 * 1000

export type CliUpdateRun =
  | { state: 'queued'; command: string }
  | { state: 'running'; command: string }
  | { state: 'failed'; command: string; message: string; output?: string }

type TargetEntry = {
  key: string
  fetchedAt: number
  result: AgentUpdatesResult | null
}

export type CliUpdateRow = {
  targetId: string
  agent: AgentKind
  info: AgentUpdateInfo
  run?: CliUpdateRun
}

export const runKey = (targetId: string, agent: AgentKind) => `${targetId}\n${agent}`

/** 与认证检测一致：直连目标不接受自定义程序路径，只检查自动解析到的程序。 */
export function agentUpdatesParams(target: Target, settings: AppSettings): AgentUpdatesParams {
  const source: AgentInstallSource = settings.general.agentInstallSource ?? 'official'
  const params: AgentUpdatesParams = source === 'official' ? {} : { source }
  if (target.kind === 'direct') return params
  for (const agent of SETTINGS_AGENTS) {
    const path = agentPrefs(settings, target.id, agent).path?.trim()
    if (path) params[`${agent}Path`] = path
  }
  return params
}

/**
 * 底栏列出的行：有新版本、正在升级或升级失败的 Agent。
 * 设置里停用的 Agent 不提示；升级中或失败的行即使版本信息已刷新也保留，直到结果确定。
 */
export function cliUpdateRows(
  targetIds: readonly string[],
  byTarget: Readonly<Record<string, TargetEntry>>,
  runs: Readonly<Record<string, CliUpdateRun>>,
  enabled: (targetId: string, agent: AgentKind) => boolean,
): CliUpdateRow[] {
  const rows: CliUpdateRow[] = []
  for (const targetId of targetIds) {
    for (const info of byTarget[targetId]?.result?.agents ?? []) {
      const run = runs[runKey(targetId, info.agent)]
      if (!enabled(targetId, info.agent)) continue
      if (!run && !(info.updateAvailable && info.latest)) continue
      rows.push({ targetId, agent: info.agent, info, ...(run ? { run } : {}) })
    }
  }
  return rows
}

/** 「全部更新」可一并执行的行：可直接执行且没有在排队、升级或失败待查看。 */
export function startableRows(rows: readonly CliUpdateRow[]): CliUpdateRow[] {
  return rows.filter((row) => !row.run && row.info.runnable && row.info.updateAvailable && !!row.info.command)
}

/**
 * The target reports a newer version but recognizes no update command, for example when the binary
 * was unpacked by hand. The confirmed `agent.install` flow can still install the official npm package.
 */
export function needsNpmInstall(info: AgentUpdateInfo): boolean {
  return info.updateAvailable && !!info.installed && !info.runnable && !info.command
}

/**
 * Path to save after `agent.install`: needed when the target does not resolve the new copy by itself,
 * or when a custom path would keep pointing at the old one.
 */
export function installedPathToSave(result: AgentInstallResult, customPath: string | undefined): string | undefined {
  return !result.autoResolved || customPath?.trim() ? result.path : undefined
}

/** 升级失败的说明：旧版目标服务没有该方法时提示先升级服务。 */
export function describeUpdateError(error: unknown): string {
  if (error instanceof BackendCallError && error.code === 'method') return t('请升级目标服务后再升级 Agent')
  return translateMessage(friendlyError(error, t('升级失败')))
}

type State = {
  byTarget: Record<string, TargetEntry>
  runs: Record<string, CliUpdateRun>
  /** 按需检测；maxAgeMs 内用相同参数检测过的目标直接跳过，同一目标的并发检测共用一次请求。 */
  check: (targetId: string, params: AgentUpdatesParams, maxAgeMs?: number) => Promise<void>
  /** 执行升级；结果写入 runs，成功后清除该行并重新检测版本。 */
  run: (targetId: string, agent: AgentKind, params: AgentUpdatesParams, command: string) => Promise<void>
  /**
   * 全部更新：不同目标并行，同一目标逐个执行，避免同时写同一个 npm 全局目录。
   * 先把所有条目标为排队，界面立即反映整批进度。
   */
  runAll: (items: readonly { targetId: string; agent: AgentKind; params: AgentUpdatesParams; command: string }[]) => Promise<void>
  dismiss: (targetId: string, agent: AgentKind) => void
  forget: (targetId: string) => void
}

const inFlight = new Map<string, Promise<void>>()

export const useAgentCliUpdates = create<State>((set, get) => ({
  byTarget: {},
  runs: {},
  check: async (targetId, params, maxAgeMs = UPDATE_CHECK_INTERVAL_MS) => {
    const key = JSON.stringify(params)
    const entry = get().byTarget[targetId]
    if (entry && entry.key === key && Date.now() - entry.fetchedAt < maxAgeMs) return
    const flightKey = `${targetId}\n${key}`
    const pending = inFlight.get(flightKey)
    if (pending) return pending
    const request = (async () => {
      try {
        const result = await call('server.req', { targetId, method: 'agent.updates', params }) as AgentUpdatesResult
        set((state) => ({ byTarget: { ...state.byTarget, [targetId]: { key, fetchedAt: Date.now(), result } } }))
      } catch {
        // 旧版服务没有该方法或查询失败：记下时间避免反复请求，不影响其他功能。
        set((state) => ({ byTarget: { ...state.byTarget, [targetId]: { key, fetchedAt: Date.now(), result: state.byTarget[targetId]?.result ?? null } } }))
      } finally {
        inFlight.delete(flightKey)
      }
    })()
    inFlight.set(flightKey, request)
    return request
  },
  run: async (targetId, agent, params, command) => {
    const keyOf = runKey(targetId, agent)
    if (get().runs[keyOf]?.state === 'running') return
    set((state) => ({ runs: { ...state.runs, [keyOf]: { state: 'running', command } } }))
    const request: AgentUpdateParams = { ...params, agent }
    let failed: CliUpdateRun | null = null
    try {
      const result = await call('server.req', { targetId, method: 'agent.update', params: request }) as AgentUpdateResult
      if (!result.ok) {
        failed = {
          state: 'failed',
          command: result.command || command,
          message: result.after && result.latest
            ? t('升级后仍为 {after}，最新为 {latest}', { after: result.after, latest: result.latest })
            : t('升级命令执行完毕，但版本没有变化'),
          ...(result.output ? { output: result.output } : {}),
        }
      }
    } catch (error) {
      failed = { state: 'failed', command, message: describeUpdateError(error) }
    }
    set((state) => {
      const runs = { ...state.runs }
      if (failed) runs[keyOf] = failed
      else delete runs[keyOf]
      return { runs }
    })
    // 无论成败都重读已安装版本：命令可能部分生效，或用户已在终端里手动升级。
    await get().check(targetId, params, 0)
  },
  runAll: async (items) => {
    const accepted = items.filter((item) => !get().runs[runKey(item.targetId, item.agent)])
    if (accepted.length === 0) return
    set((state) => {
      const runs = { ...state.runs }
      for (const item of accepted) runs[runKey(item.targetId, item.agent)] = { state: 'queued', command: item.command }
      return { runs }
    })
    const byTarget = new Map<string, typeof accepted>()
    for (const item of accepted) byTarget.set(item.targetId, [...byTarget.get(item.targetId) ?? [], item])
    await Promise.all([...byTarget.values()].map(async (queue) => {
      for (const item of queue) {
        // 排队期间用户可能已查看并清除了该条（例如目标断开后重连），此时跳过。
        if (get().runs[runKey(item.targetId, item.agent)]?.state !== 'queued') continue
        await get().run(item.targetId, item.agent, item.params, item.command)
      }
    }))
  },
  dismiss: (targetId, agent) => set((state) => {
    const runs = { ...state.runs }
    delete runs[runKey(targetId, agent)]
    return { runs }
  }),
  forget: (targetId) => set((state) => {
    const byTarget = { ...state.byTarget }
    delete byTarget[targetId]
    return { byTarget }
  }),
}))
