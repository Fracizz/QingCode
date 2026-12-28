import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  LOCAL_TARGET,
  type DirectTarget,
  type DirectTargetInput,
  type SshAuth,
  type SshDirect,
  type SshTarget,
  type SshTargetInput,
  type Target,
} from '../shared/backendApi'
import { isTargetNote } from '../shared/targetNote'
import { withFileMutation, writeFileAtomically } from './fileMutation'
import { parseAgentProjectAccess } from './targetInput'

const TARGETS_FILE = 'targets.json'

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

function parseAuth(x: unknown): SshAuth | null {
  if (!isRecord(x)) return null
  if (x.kind === 'password' || x.kind === 'agent') return { kind: x.kind }
  if (x.kind === 'key' && typeof x.keyPath === 'string' && x.keyPath.length > 0) {
    return { kind: 'key', keyPath: x.keyPath }
  }
  return null
}

function parseSshTarget(x: unknown): SshTarget | null {
  if (!isRecord(x) || x.kind !== 'ssh') return null
  if (typeof x.id !== 'string' || x.id.length === 0 || x.id === 'local') return null
  if (typeof x.name !== 'string' || typeof x.host !== 'string') return null
  if (typeof x.port !== 'number' || !Number.isFinite(x.port)) return null
  if (typeof x.username !== 'string') return null
  const auth = parseAuth(x.auth)
  if (!auth) return null
  const direct = parseSshDirect(x.direct)
  const agentProjects = parseAgentProjectAccess(x.agentProjects)
  const note = isTargetNote(x.note) ? x.note.trim() : ''
  // 只保留已知字段，避免把旧版本残留的密码写回磁盘。
  return {
    id: x.id,
    kind: 'ssh',
    name: x.name,
    ...(note ? { note } : {}),
    host: x.host,
    port: x.port,
    username: x.username,
    auth,
    ...(typeof x.enabled === 'boolean' ? { enabled: x.enabled } : {}),
    ...(typeof x.autoConnectOnStartup === 'boolean' ? { autoConnectOnStartup: x.autoConnectOnStartup } : {}),
    ...(direct ? { direct } : {}),
    ...(agentProjects ? { agentProjects } : {}),
  }
}

const FINGERPRINT = /^[0-9a-f]{64}$/
const MEMBER_ID = /^[0-9a-f]{32}$/
const LAN_ADDRESS = /^(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/

function parseTargetNode(x: unknown): DirectTarget['node'] {
  if (!isRecord(x) || typeof x.memberId !== 'string' || !MEMBER_ID.test(x.memberId)) return
  const lan = Array.isArray(x.lan)
    ? x.lan.filter((item): item is string => typeof item === 'string' && LAN_ADDRESS.test(item)).slice(0, 8)
    : []
  const name = typeof x.name === 'string' && x.name ? { name: x.name.slice(0, 128) } : {}
  return { memberId: x.memberId, ...name, ...(lan.length ? { lan } : {}) }
}

function parseSshDirect(x: unknown): SshDirect | null {
  if (!isRecord(x)) return null
  if (typeof x.host !== 'string' || x.host === '') return null
  if (typeof x.port !== 'number' || !Number.isInteger(x.port) || x.port < 1 || x.port > 65535) return null
  if (typeof x.fingerprint !== 'string' || !FINGERPRINT.test(x.fingerprint)) return null
  if (typeof x.grantId !== 'string' || x.grantId === '') return null
  return { host: x.host, port: x.port, fingerprint: x.fingerprint, grantId: x.grantId }
}

/** 设置或清除 SSH 目标的直连配置；目标不存在或不是 SSH 时返回 null。 */
export function setSshDirect(
  targets: readonly Target[],
  id: string,
  direct: SshDirect | undefined
): { targets: Target[]; target: SshTarget } | null {
  const current = targets.find((t) => t.id === id)
  if (!current || current.kind !== 'ssh') return null
  const { direct: _old, ...rest } = current
  const next: SshTarget = direct ? { ...rest, direct } : rest
  const list = targets.map((t) => (t.id === id ? next : t))
  return { targets: normalizeTargets(list), target: next }
}

function parseDirectTarget(x: unknown): DirectTarget | null {
  if (!isRecord(x) || x.kind !== 'direct') return null
  if (typeof x.id !== 'string' || x.id.length === 0 || x.id === 'local') return null
  if (typeof x.name !== 'string' || typeof x.host !== 'string') return null
  if (typeof x.port !== 'number' || !Number.isInteger(x.port)) return null
  if (typeof x.fingerprint !== 'string' || !FINGERPRINT.test(x.fingerprint)) return null
  const note = isTargetNote(x.note) ? x.note.trim() : ''
  const node = parseTargetNode(x.node)
  // token 只在 secrets 里，白名单重建避免写回磁盘。
  return {
    id: x.id, kind: 'direct', name: x.name, host: x.host, port: x.port, fingerprint: x.fingerprint,
    ...(note ? { note } : {}),
    ...(typeof x.enabled === 'boolean' ? { enabled: x.enabled } : {}),
    ...(node ? { node } : {}),
  }
}

function parseRemoteTarget(x: unknown): SshTarget | DirectTarget | null {
  return parseSshTarget(x) ?? parseDirectTarget(x)
}

// 本机目标永远存在且排在首位；无效或损坏的条目直接忽略。
export function normalizeTargets(raw: unknown): Target[] {
  const items = Array.isArray(raw) ? raw : []
  // 本机的身份固定，磁盘只可覆盖启用状态。
  const disabled = items.some((item) => isRecord(item) && item.id === LOCAL_TARGET.id && item.kind === 'local' && item.enabled === false)
  const result: Target[] = [disabled ? { ...LOCAL_TARGET, enabled: false } : LOCAL_TARGET]
  const seen = new Set<string>([LOCAL_TARGET.id])
  for (const item of items) {
    const target = parseRemoteTarget(item)
    if (!target || seen.has(target.id)) continue
    seen.add(target.id)
    result.push(target)
  }
  return result
}

export function serializeTargets(targets: readonly Target[]): string {
  // 白名单重建，默认启用的本机沿用旧格式，不占用条目。
  const stored = normalizeTargets(targets).filter((target) => target.kind !== 'local' || target.enabled === false)
  return JSON.stringify(stored, null, 2) + '\n'
}

export function upsertTarget(
  targets: readonly Target[],
  input: SshTargetInput,
  newId: string
): { targets: Target[]; target: SshTarget } {
  const id = input.id && input.id !== 'local' ? input.id : newId
  // 编辑连接表单时保留单独管理的启用状态、自动连接和直连设置。
  const previous = targets.find((t) => t.id === id)
  const { enabled, autoConnectOnStartup, direct, note: previousNote } = previous?.kind === 'ssh' ? previous : {}
  const agentProjects = input.agentProjects ?? (previous?.kind === 'ssh' ? previous.agentProjects : undefined)
  const note = input.note ?? previousNote
  const next: SshTarget = {
    id,
    kind: 'ssh',
    name: input.name,
    ...(note ? { note } : {}),
    host: input.host,
    port: input.port,
    username: input.username,
    auth: input.auth,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(autoConnectOnStartup !== undefined ? { autoConnectOnStartup } : {}),
    ...(direct ? { direct } : {}),
    ...(agentProjects ? { agentProjects } : {}),
  }
  const list = [...targets]
  const existing = list.findIndex((t) => t.id === id)
  if (existing >= 0) list[existing] = next
  else list.push(next)
  return { targets: normalizeTargets(list), target: next }
}

export function upsertDirectTarget(
  targets: readonly Target[],
  input: DirectTargetInput,
  newId: string
): { targets: Target[]; target: DirectTarget } {
  const id = input.id && input.id !== 'local' ? input.id : newId
  const previous = targets.find((t) => t.id === id)
  const { enabled, note: previousNote, node } = previous?.kind === 'direct' ? previous : {}
  const note = input.note ?? previousNote
  const next: DirectTarget = {
    id,
    kind: 'direct',
    name: input.name,
    ...(note ? { note } : {}),
    host: input.host,
    port: input.port,
    fingerprint: input.fingerprint,
    ...(enabled !== undefined ? { enabled } : {}),
    // 编辑名称、备注不应让账户节点失去身份；指纹换了就是另一台机器。
    ...(node && previous?.kind === 'direct' && previous.fingerprint === input.fingerprint ? { node } : {}),
  }
  const list = [...targets]
  const existing = list.findIndex((t) => t.id === id)
  if (existing >= 0) list[existing] = next
  else list.push(next)
  return { targets: normalizeTargets(list), target: next }
}

export function removeTarget(targets: readonly Target[], id: string): Target[] {
  return normalizeTargets(targets.filter((t) => t.kind === 'local' || t.id !== id))
}

export function createTargetId(): string {
  return `ssh-${randomUUID()}`
}

async function readTargetFile(userData: string): Promise<unknown> {
  return JSON.parse(await readFile(join(userData, TARGETS_FILE), 'utf8')) as unknown
}

export async function readTargets(userData: string): Promise<Target[]> {
  try {
    return normalizeTargets(await readTargetFile(userData))
  } catch {
    // 文件不存在或已损坏时退回只有本机，避免启动时整个 backend 不可用。
    return normalizeTargets([])
  }
}

export async function readSavedTargetIds(userData: string): Promise<Set<string> | undefined> {
  const raw = await readTargetFile(userData).catch(() => undefined)
  // 目标配置不可读时，启动用的本机列表不能作为永久清理的依据。
  if (!Array.isArray(raw) || !raw.every((item) => isRecord(item) && typeof item.id === 'string' && item.id !== '')) return
  const ids = new Set<string>([LOCAL_TARGET.id])
  for (const item of raw) ids.add(item.id)
  return ids
}

const nameListeners = new Set<(userData: string) => void>()

export function onSshNameChanged(listener: (userData: string) => void): () => void {
  nameListeners.add(listener)
  return () => { nameListeners.delete(listener) }
}

export function writeTargets(userData: string, targets: readonly Target[]): Promise<void> {
  return withTargetMutation(userData, (_current, write) => write(targets))
}

export function withTargetMutation<T>(
  userData: string,
  mutate: (current: readonly Target[], write: (next: readonly Target[]) => Promise<void>) => Promise<T>,
): Promise<T> {
  const file = join(userData, TARGETS_FILE)
  return withFileMutation(file, async () => {
    const current = await readTargets(userData)
    return mutate(current, async (next) => {
      await writeFileAtomically(file, serializeTargets(next))
      const names = new Map(current.filter((target) => target.kind === 'ssh').map((target) => [target.id, target.name]))
      if (next.some((target) => target.kind === 'ssh' && names.has(target.id) && names.get(target.id) !== target.name)) {
        for (const listener of nameListeners) listener(userData)
      }
    })
  })
}
