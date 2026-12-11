import { posix, win32 } from 'node:path'
import {
  PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS, PROJECT_TOOL_GUIDE_START, PROJECT_TOOL_GUIDE_END,
  parseProjectBridgeAction, type ProjectBridgeAction,
} from '@qn/protocol'
import type { SshTarget } from '../shared/backendApi'
import { backendConfig } from './config'
import { createProjectId, listProjects, readProjects, upsertProject, writeProjects } from './projectStore'
import { removeRegisteredProject } from './registerData'
import { RouterError, toWireError, type BackendRouter } from './router'
import { withProjectMutation } from './scheduleProjects'
import { readTargets } from './targetStore'
import type { TargetLink } from './types'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export async function authorizedProjectTarget(userData: string, connected: SshTarget): Promise<SshTarget | undefined> {
  const target = (await readTargets(userData)).find((item) => item.id === connected.id)
  if (target?.kind === 'ssh' && target.agentProjects?.enabled &&
      target.host === connected.host && target.port === connected.port && target.username === connected.username) return target
}

export function projectToolTurn(msg: Record<string, unknown>): boolean {
  if ((msg.method !== 'turn/start' && msg.method !== 'turn/steer') || !isRecord(msg.params) || !Array.isArray(msg.params.input)) return false
  if (msg.params.input.some((item) => isRecord(item) && item.type === 'skill')) return false
  const firstText = msg.params.input.find((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
  return typeof firstText?.text === 'string' && firstText.text.trim() !== '' && !firstText.text.trimStart().startsWith('/')
}

function quote(value: string, powershell: boolean): string {
  if (powershell) return "'" + value.replace(/'/g, "''") + "'"
  return "'" + value.replace(/'/g, "'\"'\"'") + "'"
}

export function bridgeCommand(tool: unknown, command: 'projects' | 'agents', tail: string[] = []): string[] {
  if (!isRecord(tool) || !Array.isArray(tool.argv) ||
      (tool.argv.length !== 7 && !(command === 'agents' && tool.argv.length === 6 && tool.argv[5] === '--current-terminal')) ||
      !tool.argv.every((value): value is string => typeof value === 'string') ||
      tool.argv[2] !== command) return []
  const argv = [...tool.argv, ...tail]
  const powershell = tool.shell === 'powershell'
  const electron = tool.electronAsNode === true
  const bashPrefix = electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  const prefix = powershell ? (electron ? "$env:ELECTRON_RUN_AS_NODE='1'; & " : '& ') : bashPrefix
  const primary = prefix + argv.map((arg) => quote(arg, powershell)).join(' ')
  // Git Bash 会把以 / 开头的参数改写成 Windows 路径，派发到 Linux 目标的 --cwd /home/... 会变成 C:/Program Files/Git/home/...。
  const bash = 'MSYS_NO_PATHCONV=1 ' + bashPrefix + argv.map((arg, index) => quote(index < 2 ? arg.replace(/\\/g, '/') : arg, false)).join(' ')
  return [primary, ...(powershell ? ['For Git Bash on Windows, use: ' + bash] : [])]
}

export function appendBridgeGuide(msg: Record<string, unknown>, lines: string[]): Record<string, unknown> {
  if (!isRecord(msg.params) || !Array.isArray(msg.params.input)) return msg
  return { ...msg, params: { ...msg.params, input: [...msg.params.input, { type: 'text', text: lines.join('\n'), text_elements: [] }] } }
}

export function withProjectToolContext(msg: Record<string, unknown>, tool: unknown): Record<string, unknown> {
  const command = bridgeCommand(tool, 'projects')
  if (!command.length) return msg
  return appendBridgeGuide(msg, [
    PROJECT_TOOL_GUIDE_START,
    // 当前连接的 CLI 提供对应版本的操作说明。
    'For QingCode Next project-list requests, append `skill` to the qingcode-cli command prefix below to read the instructions for this conversation.',
    ...command,
    PROJECT_TOOL_GUIDE_END,
  ])
}

export async function receiveAgentProjectRequest(
  router: BackendRouter, connected: SshTarget, link: TargetLink, payload: unknown, connectedNow: () => boolean,
): Promise<void> {
  if (!isRecord(payload) || typeof payload.id !== 'string') return
  const { id } = payload
  const action = parseProjectBridgeAction(payload.action)
  if (!action) return
  const deadline = Date.now() + PROJECT_BRIDGE_TIMEOUT_MS
  const authorize = async (): Promise<SshTarget> => {
    const target = await authorizedProjectTarget(backendConfig.userData, connected)
    if (!target || !connectedNow() || Date.now() >= deadline) {
      throw new RouterError('forbidden', '电脑上的连接授权已关闭或已失效。')
    }
    return target
  }
  let reply: unknown
  try {
    const target = await authorize()
    const data = await applyProjectAction(router, target, link, action, authorize)
    reply = { id, ok: true, data }
  } catch (error) {
    reply = { id, ok: false, error: toWireError(error) }
  }
  if (connectedNow()) await link.request(PROJECT_BRIDGE.reply, reply).catch(() => undefined)
}

async function applyProjectAction(
  router: BackendRouter, target: SshTarget, link: TargetLink, action: ProjectBridgeAction, authorize: () => Promise<SshTarget>,
) {
  const { userData } = backendConfig
  if (action.operation === 'list') return listProjects(await readProjects(userData), target.id)
  if (action.operation === 'remove') {
    const removed = await removeRegisteredProject(router, action.id, target.id, authorize)
    if (removed) router.emit('projects.changed', { targetId: target.id })
    return { id: action.id, removed }
  }
  const trustRoot = target.agentProjects?.trustRoot
  const directory = await link.request(PROJECT_BRIDGE.directory, { path: action.path, trustRoot })
  if (!isRecord(directory) || typeof directory.path !== 'string' || !directory.path) {
    throw new RouterError('invalid_params', '目标没有返回有效的项目目录。')
  }
  const { path } = directory
  const pathApi = directory.windows === true ? win32 : posix
  if (!pathApi.isAbsolute(path)) throw new RouterError('invalid_params', '目标没有返回有效的项目目录。')
  return withProjectMutation(async () => {
    const current = await readProjects(userData)
    const active = await authorize()
    const existing = current.find((item) => item.targetId === target.id && pathApi.isAbsolute(item.path) &&
      pathApi.relative(item.path, path) === '')
    const { projects, project } = upsertProject(current, {
      targetId: target.id,
      path: existing?.path ?? path,
      name: action.name,
      hidden: false,
      trusted: existing?.trusted ?? (Boolean(trustRoot) && active.agentProjects?.trustRoot === trustRoot && directory.withinTrustRoot === true),
    }, createProjectId())
    await writeProjects(userData, projects)
    router.emit('projects.changed', { targetId: target.id })
    return project
  })
}
