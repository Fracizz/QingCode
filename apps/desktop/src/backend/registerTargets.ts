import { scopedThreadParams } from './threadToolAccess'
import { latestAppSettings, readAppSettings } from './settings/settingsStore'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { decodeDirectCode, isPluginManagementMethod, previewEndpoint } from '@qn/protocol'
import {
  type SshTarget,
  type BackendEvent,
  type BackendEvents,
  type Target,
} from '../shared/backendApi'
import { backendConfig } from './config'
import { receiveAgentProjectRequest } from './agentProjects'
import type { BackendDiagnostics } from './diagnostics'
import { normalizeProjectPath, readProjects } from './projectStore'
import { extraDirsEntries, syncProjectExtraDirs } from './projectExtraDirs'
import { registerPluginMethods } from './registerPlugins'
import { registerUsageReportMethods } from './registerUsageReports'
import { readLocalSshHosts } from './localSshHosts'
import { redactToken } from './remoteCommands'
import { RouterError, type BackendRouter } from './router'
import { loadSecret } from './secretStore'
import { validateTargetInput } from './targetInput'
import { readTargets, setSshDirect, withTargetMutation } from './targetStore'
import { enableCollaboration, scheduleProjectMutation } from './scheduleProjects'
import { TargetManager, type TargetManagerOptions } from './targets'
import type { BackendEmit, RemoteServerCommand, TargetCredentials } from './types'

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

function requireId(params: unknown): string {
  if (!isRecord(params) || typeof params.id !== 'string' || params.id === '') {
    throw new RouterError('invalid_params', '目标 id 无效')
  }
  return params.id
}

function requireOperationId(params: unknown): string {
  if (!isRecord(params) || typeof params.operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(params.operationId)) {
    throw new RouterError('invalid_params', '安装任务 id 无效')
  }
  return params.operationId
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new RouterError('invalid_params', `${field} 必须是字符串`)
  return value
}

function readCredentials(params: Record<string, unknown>): TargetCredentials {
  const credentials: TargetCredentials = {}
  const password = optionalString(params.password, 'password')
  const passphrase = optionalString(params.passphrase, 'passphrase')
  if (password !== undefined) credentials.password = password
  if (passphrase !== undefined) credentials.passphrase = passphrase
  return credentials
}

const DEFAULT_DIRECT_LISTEN = '47390'

function assertTargetEnabled(target: Target | undefined): void {
  if (target?.enabled === false) {
    throw new RouterError('target_disabled', '目标已禁用，请在电脑的连接设置中启用。')
  }
}

async function requireSshTarget(id: string): Promise<SshTarget> {
  const target = (await readTargets(backendConfig.userData)).find((item) => item.id === id)
  if (!target) throw new RouterError('not_found', `目标 ${id} 不存在`)
  if (target.kind !== 'ssh') throw new RouterError('invalid_params', '此操作需要 SSH 目标')
  assertTargetEnabled(target)
  return target
}

function connectFailed(err: unknown): RouterError {
  return new RouterError('connect_failed', redactToken(err instanceof Error ? err.message : String(err)))
}

/** 直连授权名用本机名，便于在远端 `direct status` 里辨认和撤销。 */
function grantName(): string {
  return `QingCode @ ${hostname()}`.slice(0, 80)
}

export function registerTargetMethods(
  router: BackendRouter, diagnostics?: BackendDiagnostics,
  account: Pick<TargetManagerOptions, 'nodeAuth' | 'onEnrollRequest'> = {},
): TargetManager {
  const emit: BackendEmit = (name, payload) => {
    router.emit(name as BackendEvent, payload as BackendEvents[BackendEvent])
  }
  void readAppSettings(backendConfig.userData)
  const manager = new TargetManager({
    ...backendConfig,
    emit,
    inlineHtml: () => latestAppSettings()?.general.inlineHtml === true,
    onAgentProjectRequest: (target, link, payload, connected) => receiveAgentProjectRequest(router, target, link, payload, connected),
    beforeReady: async (targetId, link) => {
      const projects = await readProjects(backendConfig.userData)
      await syncProjectExtraDirs((method, params) => link.request(method, params, 3_000), extraDirsEntries(projects, targetId))
    },
    onRetry: (id, attempt, delay, reason) => diagnostics?.retry(id, attempt, delay, reason),
    ...(process.env['QN_AUTO_ACCEPT_HOST_KEY'] === '1' ? { autoAcceptHostKey: true } : {}),
    ...account,
  })
  router.onPortDetach(() => manager.closeBrowserPreviews())
  const connecting = new Map<string, symbol>()
  const nodeInstalls = new Map<string, { controller: AbortController; targetId?: string; hostKey?: string; finishing: boolean }>()
  registerPluginMethods(router, manager, backendConfig.userData)
  registerUsageReportMethods(router, backendConfig.userData,
    (id, agent, configDir, refresh, timeZone) => manager.readCcusage(id, agent, configDir, refresh, timeZone),
    (id) => manager.request(id, 'plugins.ccusageStatus'))

  router.register('targets.list', async () => {
    const targets = await readTargets(backendConfig.userData)
    const entries = await Promise.all(targets.map(async (target) => {
      if (target.kind !== 'ssh' || target.auth.kind === 'agent') return target
      // 只回凭据是否已保存，供两端判断是否需要提示输入。
      const secret = await loadSecret(target.id).catch(() => null)
      const hasSavedSecret = target.auth.kind === 'password' ? Boolean(secret?.password) : Boolean(secret?.passphrase)
      return { ...target, hasSavedSecret }
    }))
    return entries.map((target) => {
      const { state, serverUpToDate } = manager.getStateSnapshot(target.id)
      return { ...target, connectionState: state, ...(serverUpToDate !== undefined ? { serverUpToDate } : {}) }
    })
  })

  router.register('target.setAutoConnectOnStartup', (params) => {
    const id = requireId(params)
    const { enabled } = params
    if (typeof enabled !== 'boolean') throw new RouterError('invalid_params', 'enabled 必须是布尔值')
    return withTargetMutation(backendConfig.userData, async (current, write) => {
      const target = current.find((item) => item.id === id)
      if (!target) throw new RouterError('not_found', `目标 ${id} 不存在`)
      if (target.kind !== 'ssh') throw new RouterError('invalid_params', '只有 SSH 目标支持此设置')
      if ((target.autoConnectOnStartup !== false) === enabled) return
      await write(current.map((item) => item.id === id ? { ...target, autoConnectOnStartup: enabled } : item))
    })
  })

  router.register('target.setEnabled', (params) => {
    const id = requireId(params)
    const { enabled } = params
    if (typeof enabled !== 'boolean') throw new RouterError('invalid_params', 'enabled 必须是布尔值')
    return withTargetMutation(backendConfig.userData, async (current, write) => {
      const target = current.find((item) => item.id === id)
      if (!target) throw new RouterError('not_found', `目标 ${id} 不存在`)
      if ((target.enabled !== false) === enabled) return
      await write(current.map((item) => item.id === id ? { ...target, enabled } : item))
      if (!enabled) {
        manager.disconnect(id)
        for (const job of nodeInstalls.values()) {
          if (job.targetId === id && !job.finishing) job.controller.abort()
        }
      }
      router.emit('target.enabled', { id, enabled })
    })
  })

  router.register('target.connect', async (params) => {
    const id = requireId(params)
    if (!isRecord(params)) throw new RouterError('invalid_params', '连接参数无效')
    const credentials = readCredentials(params)
    const remember = params.remember === true

    const connect = (target: Target | undefined) => {
      if (!target) throw new RouterError('not_found', `目标 ${id} 不存在`)
      const startup = target.kind !== 'local' && params.startup === true
      if (target.kind === 'ssh') {
        // 自动连接偏好单独管理，修改它不应让进行中的同一连接失去复用。
        const { autoConnectOnStartup: _preference, ...transportTarget } = target
        target = transportTarget
      }
      return manager.connect(target, credentials, remember, startup).catch((err: unknown) => {
        emit('target.state', {
          id,
          state: 'error',
          detail: redactToken(err instanceof Error ? err.message : String(err)),
        })
      })
    }

    const attempt = Symbol()
    connecting.set(id, attempt)
    try {
      // 在同一队列检查启用状态并发起连接。拨号和凭据保存须在队列外等待。
      const started = await withTargetMutation(backendConfig.userData, async (targets) => {
        const target = targets.find((item) => item.id === id)
        assertTargetEnabled(target)
        if (connecting.get(id) !== attempt) return
        connecting.delete(id)
        return { task: connect(target) }
      })
      await started?.task
    } finally {
      if (connecting.get(id) === attempt) connecting.delete(id)
    }
  })

  router.register('target.test', async (params) => {
    const input = validateTargetInput(params)
    const credentials = readCredentials(params)
    if (input.id) await requireSshTarget(input.id)
    try {
      return await manager.test({ ...input, id: input.id ?? '', kind: 'ssh' }, credentials)
    } catch (err) {
      throw new RouterError('connect_failed', redactToken(err instanceof Error ? err.message : String(err)))
    }
  })

  router.register('target.revealSecret', async (params) => {
    const target = await requireSshTarget(requireId(params))
    const secret = await loadSecret(target.id)
    // 只回当前认证方式对应的一项，不带出直连令牌。
    const value = target.auth.kind === 'password' ? secret?.password : target.auth.kind === 'key' ? secret?.passphrase : undefined
    if (!value) throw new RouterError('not_found', '没有已保存的密码或口令')
    return value
  })

  router.register('ssh.localHosts', () => readLocalSshHosts())

  router.register('target.forceUpdate', (params) => manager.forceUpdate(requireId(params)))

  router.register('target.installNode', async (params) => {
    const operationId = requireOperationId(params)
    if (nodeInstalls.has(operationId)) throw new RouterError('target_busy', 'Node.js 安装正在进行')
    const credentials = readCredentials(params)
    const job: { controller: AbortController; targetId?: string; hostKey?: string; finishing: boolean } = {
      controller: new AbortController(), finishing: false,
    }
    // 读取已保存目标时也允许取消。
    nodeInstalls.set(operationId, job)
    try {
      let target: SshTarget
      if ('input' in params) {
        const input = validateTargetInput(params.input)
        job.targetId = input.id
        if (input.id) await requireSshTarget(input.id)
        target = { ...input, id: input.id ?? '', kind: 'ssh' }
      } else {
        job.targetId = requireId(params)
        target = await requireSshTarget(job.targetId)
      }
      job.controller.signal.throwIfAborted()
      const hostKey = JSON.stringify([target.host.toLowerCase(), target.port, target.username])
      if ([...nodeInstalls.values()].some((active) => active.hostKey === hostKey)) {
        throw new RouterError('target_busy', 'Node.js 安装正在进行')
      }
      job.hostKey = hostKey
      return await manager.installNode(target, credentials, job.controller.signal, (phase) => {
        job.finishing = phase === 'finishing'
        router.emit('target.nodeInstallProgress', { operationId, phase })
      })
    } catch (err) {
      if (job.controller.signal.aborted) throw new RouterError('install_cancelled', '已取消安装 Node.js')
      if (err instanceof RouterError) throw err
      throw new RouterError('install_failed', redactToken(err instanceof Error ? err.message : String(err)))
    } finally {
      nodeInstalls.delete(operationId)
    }
  })

  router.register('target.cancelNodeInstall', (params) => {
    const job = nodeInstalls.get(requireOperationId(params))
    if (!job || job.finishing) return false
    job.controller.abort()
    return true
  })

  router.register('target.enableDirect', async (params) => {
    const id = requireId(params)
    if (!isRecord(params)) throw new RouterError('invalid_params', '参数无效')
    const target = await requireSshTarget(id)
    const credentials = readCredentials(params)
    const listen = optionalString(params.listen, 'listen')?.trim() || DEFAULT_DIRECT_LISTEN
    const dialHost = optionalString(params.host, 'host')?.trim() || target.host
    const enable = ['direct', 'enable', '--listen', listen, ...(params.allowPublic === true ? ['--allow-public'] : [])]
    const grant = ['direct', 'grant', '--name', grantName(), '--host', dialHost]
    const commands: RemoteServerCommand[] = params.reuseListener === true
      ? [['direct', 'status'], (status) => {
        if (status?.enabled === false) return enable
        if (status?.listening === true) return null
        throw new Error(typeof status?.error === 'string' ? status.error : '远端直连监听不可用')
      }, grant]
      : [enable, grant]
    let results: Array<Record<string, unknown>>
    try {
      // 同一 SSH 会话里先开监听再签发授权；之后 SSH 可断开，直连由远端 daemon 常驻提供。
      results = await manager.remoteServer(target, credentials, commands)
    } catch (err) {
      throw connectFailed(err)
    }
    const granted = results.at(-1)
    const code = typeof granted?.code === 'string' ? decodeDirectCode(granted.code) : null
    const grantId = typeof granted?.grantId === 'string' ? granted.grantId : ''
    if (!code || !grantId) throw new RouterError('connect_failed', '远端未返回有效的直连授权')
    const revoke = (idToRevoke: string) => manager.remoteServer(target, credentials, [['direct', 'revoke', '--id', idToRevoke]])
      .catch(() => undefined)
    let updated: SshTarget
    try {
      updated = await withTargetMutation(backendConfig.userData, async (targets, write) => {
        const previous = targets.find((item) => item.id === id)
        if (previous?.kind !== 'ssh') throw new RouterError('not_found', `目标 ${id} 不存在`)
        // 配置直连期间可能修改主机或授权，旧远端的授权不能覆盖新配置。
        if (previous.host !== target.host || previous.port !== target.port || previous.username !== target.username ||
            !isDeepStrictEqual(previous.auth, target.auth) || !isDeepStrictEqual(previous.direct, target.direct)) {
          throw new RouterError('connect_failed', 'SSH 连接配置已更改，请重新开启直连加速')
        }
        const next = setSshDirect(targets, id, {
          host: dialHost, port: code.port, fingerprint: code.fingerprint, grantId,
        })
        if (!next) throw new RouterError('not_found', `目标 ${id} 不存在`)
        const previousToken = await manager.setDirectToken(id, code.token)
        try {
          await write(next.targets)
        } catch (err) {
          await manager.setDirectToken(id, previousToken).catch(() => undefined)
          throw err
        }
        manager.updateTarget(next.target)
        // 新授权落盘后再撤销旧授权，保存失败时旧授权仍可用。
        const previousGrant = previous.direct?.grantId
        if (previousGrant && previousGrant !== grantId) void revoke(previousGrant)
        return next.target
      })
    } catch (err) {
      void revoke(grantId)
      if (err instanceof RouterError && err.code === 'not_found') throw err
      throw connectFailed(err)
    }
    return updated
  })

  router.register('target.disableDirect', async (params) => {
    const id = requireId(params)
    if (!isRecord(params)) throw new RouterError('invalid_params', '参数无效')
    const target = await requireSshTarget(id)
    const grantId = target.direct?.grantId
    if (grantId) {
      try {
        // 只撤销本机授权：远端监听可能还服务着其它客户端，由远端自行 `direct disable`。
        await manager.remoteServer(target, readCredentials(params), [['direct', 'revoke', '--id', grantId]])
      } catch (err) {
        // 授权已不存在（远端被重置）时照常清除本地配置。
        const message = err instanceof Error ? err.message : String(err)
        // i18n-ignore: 匹配远端返回的错误原文
        if (!message.includes('授权不存在')) throw connectFailed(err)
      }
    }
    return withTargetMutation(backendConfig.userData, async (targets, write) => {
      const current = targets.find((item) => item.id === id)
      if (current?.kind !== 'ssh') throw new RouterError('not_found', `目标 ${id} 不存在`)
      // SSH 撤销期间可能刚开启了新的授权，只清除本次撤销的授权。
      if (current.direct?.grantId !== grantId) return current
      const updated = setSshDirect(targets, id, undefined)!
      // 授权已撤销，凭据存储不可用时仍要清除本地直连配置。
      await manager.setDirectToken(id, undefined).catch(() => undefined)
      await write(updated.targets)
      manager.updateTarget(updated.target)
      return updated.target
    })
  })

  router.register('target.disconnect', (params) => {
    const id = requireId(params)
    connecting.delete(id)
    manager.disconnect(id)
  })

  router.register('browserPreview.forward', (params) => {
    if (!isRecord(params) || typeof params.targetId !== 'string' || !params.targetId) {
      throw new RouterError('invalid_params', '目标 id 无效')
    }
    const endpoint = previewEndpoint(params)
    if (!endpoint) throw new RouterError('invalid_params', '预览转发端口或地址无效')
    return manager.forwardBrowserPreview(params.targetId, endpoint)
  })

  router.register('browserPreview.release', (params) => {
    if (!isRecord(params) || typeof params.id !== 'string' || !params.id) {
      throw new RouterError('invalid_params', '预览转发 id 无效')
    }
    manager.closeBrowserPreview(params.id)
  })

  router.register('hostKey.respond', (params) => {
    if (!isRecord(params) || typeof params.promptId !== 'string' || typeof params.accept !== 'boolean') {
      throw new RouterError('invalid_params', '指纹确认参数无效')
    }
    manager.respondHostKey(params.promptId, params.accept)
  })

  router.register('mobile.agentAuth', async (params) => {
    const id = requireId(params)
    const settings = await readAppSettings(backendConfig.userData)
    return manager.lastAgentAuth(id, settings.agents[id])
  })

  router.register('server.req', async (params) => {
    if (!isRecord(params) || typeof params.targetId !== 'string' || typeof params.method !== 'string' ||
        params.targetId === '' || params.method === '') {
      throw new RouterError('invalid_params', 'server.req 参数无效')
    }
    const { targetId, method, params: args } = params
    if (method.startsWith('projects.bridge.') || method.startsWith('preview.')) throw new RouterError('forbidden', '此接口只供项目工具内部使用。')
    if (isPluginManagementMethod(method)) {
      throw new RouterError('forbidden', '请在插件管理中安装或移除插件')
    }
    if (method === 'thread.search' || method === 'git.worktree.landed' || method === 'git.pr.status') {
      const projects = (await readProjects(backendConfig.userData)).filter((item) => item.targetId === targetId)
      const prefs = method === 'thread.search' ? (await readAppSettings(backendConfig.userData)).agents[targetId] : undefined
      return manager.request(targetId, method, scopedThreadParams(method, args, projects, prefs))
    }
    if (method === 'agent.restart') return manager.restartAgent(targetId, args)
    if (method === 'codex.accountSync') return manager.syncCodexAccount(targetId, args)
    if (method === 'agent.install') return manager.installAgent(targetId, args)
    if (method === 'agent.update') return manager.updateAgent(targetId, args)
    if (method === 'agent.authStatus') {
      const configured = isRecord(args) && ['codexPath', 'claudePath', 'piPath', 'codexHome', 'claudeConfigDir']
        .some((field) => args[field] !== undefined)
      return manager.probeAgentAuth(targetId, args, configured)
    }
    if (method === 'codex.mcpReload') return manager.reloadMcp(targetId, args)
    // 迁移的分块读写只认数据包标识，涉及仓库的步骤都要核对项目信任。
    const handoff = method === 'git.handoff.refs' || method === 'git.handoff.export' || method === 'git.handoff.import'
    if (method.startsWith('git.worktree.') || handoff) {
      const cwd = isRecord(args) && typeof args.cwd === 'string' ? normalizeProjectPath(args.cwd) : ''
      if (!cwd || !(await readProjects(backendConfig.userData)).some((project) =>
        project.targetId === targetId && project.path === cwd && project.trusted)) {
        throw new RouterError('forbidden', handoff ? '迁移代码需要两边的项目都已信任' : '独立工作区需要已信任的项目')
      }
    }
    const forward = async (value: unknown) => {
      if (method === 'schedule.upsert' && isRecord(value)) {
        const continuing = typeof value.threadId === 'string'
        const hasSkills = Array.isArray(value.skills) && value.skills.length > 0
        const warmup = value.kind === 'warmup'
        const resetCredit = value.kind === 'resetCredit'
        const interval = warmup && isRecord(value.cadence) && value.cadence.intervalHours !== undefined
        const once = isRecord(value.cadence) && value.cadence.frequency === 'once'
        if (continuing || hasSkills || warmup || resetCredit || once) {
          // 写入前确认目标理解新增字段，以免任务执行时丢失已选的对话、技能、任务类型或预热间隔。
          const capabilities = await manager.request(targetId, 'schedule.capabilities', {})
          if (!isRecord(capabilities) || (continuing && capabilities.continueThread !== true) ||
            (hasSkills && capabilities.skills !== true) || (warmup && capabilities.warmup !== true) ||
            (interval && capabilities.warmupInterval !== true) || (resetCredit && capabilities.resetCredit !== true) ||
            (once && capabilities.once !== true)) {
            throw new RouterError('method', '目标服务版本过旧，请升级后使用定时任务。')
          }
        }
      }
      return manager.request(targetId, method, value)
    }
    if (method === 'schedule.upsert' || method === 'schedule.continuation.enable' || method === 'schedule.runNow' ||
      (method === 'schedule.setEnabled' && isRecord(args) && args.enabled === true)) {
      return scheduleProjectMutation(targetId, method, isRecord(args) ? args : {}, forward)
    }
    if (method === 'collaboration.set' && isRecord(args) && args.enabled === true) return enableCollaboration(targetId, args, forward)
    return forward(args)
  })

  router.register('codex.send', (params) => {
    if (!isRecord(params) || typeof params.targetId !== 'string' || params.targetId === '') {
      throw new RouterError('invalid_params', 'codex.send 参数无效')
    }
    return manager.codexSend(params.targetId, params.msg, params.agent === 'claude' || params.agent === 'pi' ? params.agent : 'codex')
  })
  return manager
}
