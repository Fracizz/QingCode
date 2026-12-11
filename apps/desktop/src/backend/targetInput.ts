import type { AgentProjectAccess, SshAuth, SshTargetInput } from '../shared/backendApi'
import { isTargetNote, TARGET_NOTE_LIMIT } from '../shared/targetNote'
import { RouterError } from './router'

// 保存与连接测试共用同一套参数校验。

function parseAuth(auth: SshAuth): SshAuth {
  if (!auth || typeof auth !== 'object') {
    throw new RouterError('invalid_params', '认证方式无效')
  }
  if (auth.kind === 'password' || auth.kind === 'agent') return { kind: auth.kind }
  if (auth.kind === 'key' && typeof auth.keyPath === 'string' && auth.keyPath !== '') {
    return { kind: 'key', keyPath: auth.keyPath }
  }
  throw new RouterError('invalid_params', '认证方式无效')
}

export function parseAgentProjectAccess(value: unknown): AgentProjectAccess | undefined {
  if (!value || typeof value !== 'object') return
  const { enabled, trustRoot } = value as Record<string, unknown>
  if (typeof enabled !== 'boolean') return
  if (trustRoot === undefined) return { enabled }
  if (typeof trustRoot !== 'string' || trustRoot.length > 4096 || /[\u0000-\u001f]/.test(trustRoot)) return
  const path = trustRoot.trim()
  if (path && !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path)) return
  return { enabled, ...(path ? { trustRoot: path } : {}) }
}

export function validateTargetNote(note: unknown): string | undefined {
  if (note === undefined) return
  if (typeof note !== 'string') throw new RouterError('invalid_params', '备注必须是文本')
  if (!isTargetNote(note)) throw new RouterError('invalid_params', `备注不能超过 ${TARGET_NOTE_LIMIT} 字`)
  return note.trim()
}

export function parseAgentCliXPeer(value: unknown): string | false | undefined {
  if (value === false) return false
  // CLI 支持 @all 和逗号分隔的多目标，连接必须对应唯一 peer。
  if (typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u.test(value)) return value
}

export function validateTargetInput(params: SshTargetInput): SshTargetInput {
  if (!params || typeof params !== 'object') {
    throw new RouterError('invalid_params', '连接参数无效')
  }
  const { name, host, port, username } = params
  if (typeof name !== 'string' || name.trim() === '') {
    throw new RouterError('invalid_params', '名称不能为空')
  }
  if (typeof host !== 'string' || host.trim() === '') {
    throw new RouterError('invalid_params', '主机不能为空')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RouterError('invalid_params', '端口无效')
  }
  if (typeof username !== 'string' || username.trim() === '') {
    throw new RouterError('invalid_params', '用户名不能为空')
  }
  const agentProjects = parseAgentProjectAccess(params.agentProjects)
  if (params.agentProjects !== undefined && !agentProjects) {
    throw new RouterError('invalid_params', '自动信任目录必须是目标机上的绝对路径。')
  }
  const note = validateTargetNote(params.note)
  const agentCliXPeer = parseAgentCliXPeer(params.agentCliXPeer)
  if (params.agentCliXPeer !== undefined && agentCliXPeer === undefined) {
    throw new RouterError('invalid_params', '请输入单个有效的 Agent CLI X peer 名称。')
  }
  return {
    ...(typeof params.id === 'string' && params.id !== 'local' ? { id: params.id } : {}),
    name: name.trim(),
    ...(note !== undefined ? { note } : {}),
    host: host.trim(),
    port,
    username: username.trim(),
    auth: parseAuth(params.auth),
    ...(agentCliXPeer !== undefined ? { agentCliXPeer } : {}),
    ...(agentProjects ? { agentProjects } : {}),
  }
}
