// 节点项目表：daemon 的权威数据，手机网关和桌面都通过操作列表修改。纯逻辑，落盘见 store.ts。
import { randomUUID } from 'node:crypto'
import { MAX_PROJECT_EXTRA_DIRS, type NodeProject, type NodeProjectOp } from '@qn/protocol'

export const NODE_PROJECT_LIMIT = 2000
const MAX_PATH = 4096
const MAX_NAME = 256

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

// 以下两个函数与桌面 projectStore.ts 的同名规则保持一致，projects.test.ts 对照校验。
export function normalizeProjectPath(path: string): string {
  const trimmed = path.trim()
  if (/^[a-z]:[\\/]*$/i.test(trimmed)) return trimmed.slice(0, 2) + '\\'
  return trimmed.replace(/[\\/]+$/, '') || trimmed
}

export function comparablePath(path: string): string {
  const raw = normalizeProjectPath(path).replace(/^\/(?=[a-z]:)/i, '')
  const slashed = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(raw) || raw.startsWith('\\\\') || raw.includes('\\') ? slashed.toLowerCase() : slashed
}

export function projectName(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path.trim()
}

const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= MAX_PATH && !value.includes('\0')

/** 只保留已知字段；路径无效返回 null，其余字段缺失时取默认值。 */
export function parseProjectFields(value: unknown): Omit<NodeProject, 'id'> | null {
  if (!isRecord(value) || !isPath(value.path)) return null
  const path = normalizeProjectPath(value.path)
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, MAX_NAME) : ''
  const time = value.lastOpenedAt
  const extraDirs = Array.isArray(value.extraDirs)
    ? value.extraDirs.filter(isPath).slice(0, MAX_PROJECT_EXTRA_DIRS)
    : []
  return {
    path,
    name: name || projectName(path),
    trusted: value.trusted === true,
    ...(value.hidden === true ? { hidden: true } : {}),
    ...(value.group === true ? { group: true } : {}),
    ...(isPath(value.groupPath) ? { groupPath: value.groupPath } : {}),
    ...(extraDirs.length ? { extraDirs } : {}),
    lastOpenedAt: typeof time === 'number' && Number.isFinite(time) ? Math.max(0, Math.round(time)) : 0,
  }
}

export function parseStoredProjects(value: unknown): NodeProject[] {
  const list = isRecord(value) && Array.isArray(value.projects) ? value.projects : []
  const seen = new Set<string>()
  return list.flatMap((item): NodeProject[] => {
    const fields = parseProjectFields(item)
    const id = isRecord(item) && typeof item.id === 'string' && item.id && item.id.length <= 128 ? item.id : ''
    if (!fields || !id) return []
    const key = comparablePath(fields.path)
    if (seen.has(key)) return []
    seen.add(key)
    return [{ id, ...fields,
      ...(isRecord(item) && item.addedFromMobile === true ? { addedFromMobile: true } : {}),
      ...(fields.trusted && isRecord(item) && item.trustedFromMobile === true ? { trustedFromMobile: true } : {}),
    }]
  })
}

/** 任一操作形状不对时整批拒绝，避免只应用一半。 */
export function parseProjectOps(value: unknown): NodeProjectOp[] | null {
  if (!Array.isArray(value) || value.length > NODE_PROJECT_LIMIT) return null
  const ops: NodeProjectOp[] = []
  for (const item of value) {
    if (!isRecord(item)) return null
    if (item.op === 'remove' && isPath(item.path)) {
      ops.push({ op: 'remove', path: item.path })
      continue
    }
    const project = item.op === 'upsert' ? parseProjectFields(item.project) : null
    if (!project) return null
    ops.push({ op: 'upsert', project })
  }
  return ops
}

/**
 * 按归一路径去重应用操作。keepTrust 用于直连会话：信任只能由本机或 SSH 连接决定，
 * 已有项目沿用原值，新项目一律不信任。
 */
export function applyProjectOps(
  projects: readonly NodeProject[],
  ops: readonly NodeProjectOp[],
  keepTrust: boolean,
  createId: () => string = () => `project-${randomUUID()}`,
): NodeProject[] {
  const table = new Map(projects.map((project) => [comparablePath(project.path), project]))
  for (const op of ops) {
    if (op.op === 'remove') {
      table.delete(comparablePath(op.path))
      continue
    }
    const key = comparablePath(op.project.path)
    const existing = table.get(key)
    const { trustedFromMobile, ...project } = op.project
    const trusted = keepTrust ? existing?.trusted ?? false : project.trusted
    table.set(key, {
      id: existing?.id ?? createId(),
      ...project,
      ...(existing?.addedFromMobile ? { addedFromMobile: true } : {}),
      ...(trusted && ((!keepTrust && trustedFromMobile) || existing?.trustedFromMobile) ? { trustedFromMobile: true } : {}),
      trusted,
    })
  }
  if (table.size > NODE_PROJECT_LIMIT) throw new RangeError('too many projects')
  return [...table.values()]
}
