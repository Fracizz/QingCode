import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { TurnStartParams } from './codex-types'

// 会话与总控共用三档：请求批准（Agent 自身配置）、替我批准（自动审查）、完全访问。
export type AccessMode = 'default' | 'auto' | 'fullAccess'
export type AccessSelection = AccessMode | 'inherit'
export type GlobalAccessMode = AccessMode
export const GLOBAL_ACCESS_AGENTS = ['codex', 'claude'] as const
export type GlobalAccessAgent = typeof GLOBAL_ACCESS_AGENTS[number]
export type GlobalAccessModes = Record<GlobalAccessAgent, GlobalAccessMode>
export type AccessDefaults = GlobalAccessModes | GlobalAccessMode
/** 单个会话还能选计划模式（能力 planMode）；总控没有这一档。 */
export type SessionAccessMode = AccessMode | 'plan'
export type SessionAccessSelection = SessionAccessMode | 'inherit'

type AccessOption<Mode extends SessionAccessMode = AccessMode> = {
  mode: Mode
  label: string
  hint: string
  warning?: string
}

export const askMode: AccessOption<'default'> = { mode: 'default', label: t('请求批准'), hint: t('按 Agent 自身配置，需要时询问你') }

export const claudeAutoMode: AccessOption<'auto'> = {
  mode: 'auto', label: t('替我批准'), hint: t('分类器自动审批，无法判断时询问'),
}

export const claudeFullAccessMode: AccessOption<'fullAccess'> = {
  mode: 'fullAccess', label: t('完全访问'), hint: t('跳过审批，工具直接执行'),
  warning: t('Agent 的工具将按 Claude 的跳过审批模式运行，无需逐次确认。'),
}

export const accessOptions: Record<AgentKind, readonly AccessOption[]> = {
  codex: [
    askMode,
    // Codex 官方 approvalsReviewer=auto_review：由审查子代理按风险代替用户审批。
    { mode: 'auto', label: t('替我批准'), hint: t('Codex 自动审查并决定是否批准') },
    {
      mode: 'fullAccess', label: t('完全访问'), hint: t('关闭沙箱和审批'),
      warning: t('Agent 将能够访问本对话所在主机上的文件、运行命令并访问网络，无需逐次审批。'),
    },
  ],
  claude: [
    askMode,
    // Claude SDK 原生的 auto 模式：分类器逐次判断，无法判断时仍走 canUseTool 由用户审批。
    claudeAutoMode,
    claudeFullAccessMode,
  ],
  pi: [],
}

export const planAccessOption: AccessOption<'plan'> = {
  mode: 'plan', label: t('计划模式'), hint: t('只分析并给出计划，批准后才动手'),
}

/** 会话可用的模式，含由 /plan 进入的计划模式。 */
export function sessionAccessOptions(agent: AgentKind): readonly AccessOption<SessionAccessMode>[] {
  return AGENT_CAPABILITIES[agent].planMode ? [...accessOptions[agent], planAccessOption] : accessOptions[agent]
}

export function isGlobalAccessMode(value: unknown): value is GlobalAccessMode {
  return value === 'default' || value === 'auto' || value === 'fullAccess'
}

export function sanitizeGlobalAccessModesPatch(value: unknown): Partial<GlobalAccessModes> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const modes: Partial<GlobalAccessModes> = {}
  for (const agent of GLOBAL_ACCESS_AGENTS) {
    if (!Object.hasOwn(raw, agent)) continue
    const mode = raw[agent]
    if (isGlobalAccessMode(mode)) modes[agent] = mode
  }
  return Object.keys(modes).length > 0 ? modes : undefined
}

/** 旧版的一档沿用到两个 Agent，新版缺失的档位使用各自的默认权限。 */
export function readGlobalAccessModes(value: unknown, legacy: unknown): GlobalAccessModes | undefined {
  const modes = sanitizeGlobalAccessModesPatch(value)
  if (modes) return { codex: 'default', claude: 'default', ...modes }
  return value === undefined && isGlobalAccessMode(legacy) ? { codex: legacy, claude: legacy } : undefined
}

/** 只能识别单一档位的旧手机在两者不同时使用 Agent 自身默认。 */
export function legacyGlobalAccessMode(defaults: AccessDefaults | undefined): GlobalAccessMode | undefined {
  if (typeof defaults !== 'object') return defaults
  return defaults.codex === defaults.claude ? defaults.codex : undefined
}

export function resolveAccessMode(agent: AgentKind, defaults: AccessDefaults | undefined, selection?: AccessSelection): AccessMode
export function resolveAccessMode(agent: AgentKind, defaults: AccessDefaults | undefined, selection?: SessionAccessSelection): SessionAccessMode
export function resolveAccessMode(agent: AgentKind, defaults: AccessDefaults | undefined, selection: SessionAccessSelection = 'inherit'): SessionAccessMode {
  if (selection !== 'inherit') return selection
  if (agent === 'pi' || !defaults) return 'default'
  return typeof defaults === 'string' ? defaults : defaults[agent]
}

const PERMISSIVENESS: Record<SessionAccessMode, number> = { plan: 0, default: 1, auto: 2, fullAccess: 3 }

/** 分支保留比总控严格的选择，单独提升的权限回到总控。 */
export function accessForBranch(agent: AgentKind, defaults: AccessDefaults | undefined, selection: AccessSelection): AccessSelection
export function accessForBranch(agent: AgentKind, defaults: AccessDefaults | undefined, selection: SessionAccessSelection): SessionAccessSelection
export function accessForBranch(
  agent: AgentKind, defaults: AccessDefaults | undefined, selection: SessionAccessSelection,
): SessionAccessSelection {
  const inherited = resolveAccessMode(agent, defaults)
  return PERMISSIVENESS[resolveAccessMode(agent, defaults, selection)] < PERMISSIVENESS[inherited] ? selection : 'inherit'
}

type CodexAccessOverride = Required<Pick<TurnStartParams, 'approvalPolicy' | 'approvalsReviewer' | 'sandboxPolicy'>> & {
  qingcodeAccessOverride: true
}

type ClaudeAccessOverride = { claudePermissionMode: 'auto' | 'bypassPermissions' | 'plan' }

export function turnAccessOverride(agent: AgentKind, mode: unknown): CodexAccessOverride | ClaudeAccessOverride | null {
  if (mode === 'plan') return AGENT_CAPABILITIES[agent].planMode ? { claudePermissionMode: 'plan' } : null
  if (agent === 'codex' && mode === 'auto') {
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      qingcodeAccessOverride: true,
    }
  }
  if (agent === 'codex' && mode === 'fullAccess') {
    return { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' }, qingcodeAccessOverride: true }
  }
  if (agent === 'claude' && mode === 'auto') return { claudePermissionMode: 'auto' }
  if (agent === 'claude' && mode === 'fullAccess') return { claudePermissionMode: 'bypassPermissions' }
  return null
}
