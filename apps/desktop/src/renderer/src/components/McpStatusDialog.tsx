import { useEffect, useState } from 'react'
import { ChevronDown, RotateCw } from 'lucide-react'
import {
  controlMcpServer, listMcpStatus, mcpCliHint, mcpSetupHint, mcpStatusError, mcpStatusLabel, mcpStatusTone, t,
  type AgentKind, type CodexRpcLike, type McpServerView,
} from '@qn/codex-client'
import type { McpControlAction } from '@qn/protocol'
import { sessionKey } from '../lib/agents'
import { BackendCallError, call } from '../lib/backend'
import { useCodex } from '../store/codex'
import { useTargets } from '../store/targets'
import { targetDisplayName } from './targetName'
import { Badge, IconButton, Modal, Spinner } from './ui'

export function McpStatusDialog({ agent, targetId, threadId, rpc, onClose }: {
  agent: AgentKind
  targetId: string
  threadId: string
  rpc: CodexRpcLike
  onClose: () => void
}) {
  const [revision, setRevision] = useState(0)
  const [read, setRead] = useState<{ revision: number; servers?: McpServerView[] | null; statusText?: string; hint?: string; error?: string }>()
  const [confirmReload, setConfirmReload] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [reloadNotice, setReloadNotice] = useState<{ message: string; error?: boolean }>()
  const [controlling, setControlling] = useState(false)
  const [controlError, setControlError] = useState(false)
  const target = useTargets((state) => state.targets.find((item) => item.id === targetId))
  const config = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.openedConfig)
  const busy = useCodex((state) => {
    const view = state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]
    return view?.status === 'running' || !!view?.backgroundTasks?.length
  })
  const allowReload = config?.mcpReload && target && target.kind !== 'direct' && !unsupported
  const loading = read?.revision !== revision
  const refresh = () => setRevision((value) => value + 1)

  const control = async (name: string, action: McpControlAction) => {
    if (loading || busy || controlling) return
    setControlling(true)
    setControlError(false)
    try {
      await controlMcpServer(rpc, threadId, name, action)
    } catch {
      setControlError(true)
    } finally {
      refresh()
      setControlling(false)
    }
  }

  useEffect(() => {
    let watching = true
    const request = async () => {
      if (agent !== 'pi') return { servers: await listMcpStatus(rpc, agent, threadId) }
      const result = await rpc.request('qingcode/mcp/status', { threadId })
      if (result.available && result.statusText) return { statusText: result.statusText }
      if (result.reason === 'busy') return { hint: t('请在当前轮次结束后刷新 MCP 状态') }
      if (result.reason === 'unsupported') return { hint: t('当前 Pi 对话未提供可读取的 MCP 状态') }
      return { hint: t('请先在此对话中发送一条消息') }
    }
    void request().then(
      (result) => { if (watching) setRead({ revision, ...result }) },
      (reason) => {
        if (watching) setRead((previous) => ({ ...previous, revision, error: mcpStatusError(reason) }))
      },
    )
    return () => { watching = false }
  }, [rpc, agent, threadId, revision])

  const reload = async () => {
    if (!allowReload || reloading) return
    setConfirmReload(false)
    setReloading(true)
    setReloadNotice(undefined)
    try {
      await call('server.req', { targetId, method: 'codex.mcpReload',
        params: { codexHome: config.directory } })
      setReloadNotice({ message: t('已重新加载 MCP 配置') })
      refresh()
    } catch (reason) {
      const code = reason instanceof BackendCallError ? reason.code : undefined
      let message = t('未能完整重新加载 MCP 配置。部分对话可能已更新，请检查目标机配置后重试。')
      if (code === 'agent_method_unsupported' || code === 'method') {
        setUnsupported(true)
        message = t('当前目标不支持重新加载 MCP 配置')
      } else if (code === 'agent_busy') {
        message = t('请在进行中的 Codex 轮次结束后重新加载 MCP 配置')
      } else if (code === 'config_dir_busy') {
        message = t('Codex 当前使用其他配置目录，请重新打开对话')
      } else if (code === 'agent_unavailable' || code === 'agent_restarting' || code === 'not_connected') {
        message = t('请重新连接目标并打开 Codex 对话后重试')
      } else {
        // 官方请求可能部分生效，失败时也重新读取对话状态。
        refresh()
      }
      setReloadNotice({ message, error: true })
    } finally {
      setReloading(false)
    }
  }

  return (
    <Modal title={t('MCP 服务状态')} onClose={onClose} footer={
      (allowReload || reloadNotice) && <div className="space-y-2">
        {reloadNotice && <p role={reloadNotice.error ? 'alert' : 'status'}
          className={reloadNotice.error ? 'text-ui text-qn-danger' : 'text-ui text-qn-ok'}>{reloadNotice.message}</p>}
        {allowReload && <div className="flex justify-end">
          <button type="button" className="qn-button-subtle" disabled={loading || reloading}
            onClick={() => setConfirmReload(true)}>{reloading ? t('正在重新加载…') : t('重新加载 MCP 配置')}</button>
        </div>}
      </div>
    }>
      <div className="mb-1 flex min-h-8 items-center justify-between gap-2">
        <span className="min-w-0 break-words text-ui text-qn-muted">{target && targetDisplayName(target)}</span>
        <IconButton label={t('刷新 MCP 状态')} disabled={loading || reloading || controlling} onClick={refresh}>
          <RotateCw size={15} aria-hidden />
        </IconButton>
      </div>
      {loading && <Spinner label={t('正在读取 MCP 服务状态…')} />}
      {!loading && read?.error && <p role="alert" className="mb-2 text-ui text-qn-danger">{read.error}</p>}
      {controlError && <p role="alert" className="mb-2 text-ui text-qn-danger">{t('无法操作 MCP 服务，请检查目标机配置')}</p>}
      {controlling && <p role="status" className="mb-2 text-ui text-qn-muted">{t('正在调整 MCP 服务…')}</p>}
      {read?.statusText && <>
        {(loading || read.error) && <p className="text-ui-sm text-qn-muted">{t('上次读取的 MCP 状态')}</p>}
        <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-panel p-3 text-ui text-qn-text">
          {read.statusText}
        </pre>
      </>}
      {!loading && read?.hint && <p className="text-ui text-qn-muted">{read.hint}</p>}
      {read?.servers?.length ? (
        <>
          {(loading || read.error) && <p className="text-ui-sm text-qn-muted">{t('上次读取的 MCP 状态')}</p>}
          <ul className="divide-y divide-qn-border">
            {read.servers.map((server) => (
              <McpServerRow key={JSON.stringify([server.name, server.environmentId])} agent={agent} server={server}
                onControl={target && target.kind !== 'direct' ? (action) => void control(server.name, action) : undefined}
                controlDisabled={loading || controlling || busy || !!read.error} />
            ))}
          </ul>
        </>
      ) : !loading && !read?.error && !read?.hint && !read?.statusText && (
        <div className="space-y-1 text-ui text-qn-muted">
          <p>{read?.servers ? t('当前对话没有 MCP 服务') : t('请先在此对话中发送一条消息')}</p>
          {read?.servers && <p>{mcpSetupHint(agent)}</p>}
        </div>
      )}
      {confirmReload && allowReload && (
        <Modal title={t('重新加载 MCP 配置')} onClose={() => setConfirmReload(false)}
          footer={<div className="flex justify-end gap-2">
            <button type="button" className="qn-button-subtle" autoFocus onClick={() => setConfirmReload(false)}>{t('取消')}</button>
            <button type="button" className="qn-button" onClick={() => void reload()}>{t('确认重新加载')}</button>
          </div>}>
          <p>{t('重新读取「{target}」上当前 Codex 进程的 MCP 配置。此操作影响该进程已加载的全部对话，后续轮次使用更新后的配置。', {
            target: targetDisplayName(target),
          })}</p>
        </Modal>
      )}
    </Modal>
  )
}

function McpServerRow({ agent, server, onControl, controlDisabled }: {
  agent: AgentKind; server: McpServerView; onControl?: (action: McpControlAction) => void; controlDisabled: boolean
}) {
  const { name, status, toolCount, toolNames, toolsUnavailable, environmentId, pluginId, source, canReconnect, canToggle } = server
  const hint = mcpCliHint(agent, status)
  const count = toolCount === undefined ? undefined : t('工具数 {count}', { count: toolCount })
  return (
    <li className="space-y-1 py-2 text-ui">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 break-words font-medium">{name}</span>
        <Badge tone={mcpStatusTone(status)}>{mcpStatusLabel(status)}</Badge>
      </div>
      {pluginId && <p className="break-words text-ui-sm text-qn-muted">{t('来源插件 {plugin}', { plugin: pluginId })}</p>}
      {source && <p className="break-words text-ui-sm text-qn-muted">{t('来源 {source}', { source })}</p>}
      {environmentId && <p className="break-words text-ui-sm text-qn-muted">{t('MCP 环境 {environment}', { environment: environmentId })}</p>}
      {hint && <p className="text-ui-sm text-qn-muted">{hint}</p>}
      {toolsUnavailable && <p className="text-ui-sm text-qn-danger">{t('无法读取工具列表')}</p>}
      {toolNames?.length ? (
        <details className="qn-details group">
          <summary className="group/disclosure flex list-none items-center gap-1 rounded px-1 py-1 text-ui-sm text-qn-muted focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180 group-hover/disclosure:text-qn-text" aria-hidden />
            {count}
          </summary>
          <ul className="space-y-1 py-1 pl-6 font-mono text-ui-sm">
            {toolNames.map((tool) => <li key={tool} className="break-words">{tool}</li>)}
          </ul>
        </details>
      ) : count && <p className="text-ui-sm text-qn-muted">{count}</p>}
      {onControl && (canReconnect || canToggle) && (
        <div className="flex flex-wrap justify-end gap-2">
          {canReconnect && status !== 'disabled' && <button type="button" className="qn-button-subtle" disabled={controlDisabled}
            onClick={() => onControl('reconnect')}>{t('重新连接')}</button>}
          {canToggle && <button type="button" className="qn-button-subtle" disabled={controlDisabled}
            onClick={() => onControl(status === 'disabled' ? 'enable' : 'disable')}>
            {status === 'disabled' ? t('启用') : t('停用')}
          </button>}
        </div>
      )}
    </li>
  )
}
