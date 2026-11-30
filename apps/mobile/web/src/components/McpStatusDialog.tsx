import { useEffect, useState } from 'react'
import { ChevronDown, RotateCw } from 'lucide-react'
import {
  listMcpStatus, mcpCliHint, mcpSetupHint, mcpStatusError, mcpStatusLabel, mcpStatusTone, t,
  type AgentKind, type CodexRpcLike, type McpServerView,
} from '@qn/codex-client'
import { Badge, Button, Dialog, LoadingIcon, Note } from './ui'

export function McpStatusDialog({ agent, threadId, rpc, onClose }: {
  agent: AgentKind
  threadId: string
  rpc: CodexRpcLike
  onClose: () => void
}) {
  const [revision, setRevision] = useState(0)
  const [read, setRead] = useState<{ revision: number; servers?: McpServerView[] | null; error?: string }>()
  const loading = read?.revision !== revision
  useEffect(() => {
    let watching = true
    void listMcpStatus(rpc, agent, threadId).then(
      (servers) => { if (watching) setRead({ revision, servers }) },
      (reason) => {
        if (watching) setRead((previous) => ({ revision, servers: previous?.servers, error: mcpStatusError(reason) }))
      },
    )
    return () => { watching = false }
  }, [rpc, agent, threadId, revision])

  return (
    <Dialog title={t('MCP 服务状态')} onClose={onClose} headerActions={
      <Button variant="ghost" className="qn-header-icon size-[44px]" aria-label={t('刷新 MCP 状态')}
        disabled={loading} onClick={() => setRevision((value) => value + 1)}>
        <RotateCw size={18} aria-hidden />
      </Button>
    }>
      {loading && <p role="status" className="flex items-center gap-2 py-2 text-sm text-qn-muted">
        <LoadingIcon />{t('正在读取 MCP 服务状态…')}
      </p>}
      {!loading && read?.error && <div role="alert"><Note tone="error" message={read.error} /></div>}
      {read?.servers?.length ? (
        <>
          {(loading || read.error) && <p className="text-sm text-qn-muted">{t('上次读取的 MCP 状态')}</p>}
          <ul className="divide-y divide-qn-divider">
            {read.servers.map((server) => (
              <McpServerRow key={JSON.stringify([server.name, server.environmentId])} agent={agent} server={server} />
            ))}
          </ul>
        </>
      ) : !loading && !read?.error && (
        <div className="space-y-1 text-sm text-qn-muted">
          <p>{read?.servers ? t('当前对话没有 MCP 服务') : t('请先在此对话中发送一条消息')}</p>
          {read?.servers && <p>{mcpSetupHint(agent)}</p>}
        </div>
      )}
    </Dialog>
  )
}

function McpServerRow({ agent, server }: { agent: AgentKind; server: McpServerView }) {
  const { name, status, toolCount, toolNames, toolsUnavailable, environmentId, pluginId } = server
  const hint = mcpCliHint(agent, status)
  const count = toolCount === undefined ? undefined : t('工具数 {count}', { count: toolCount })
  return (
    <li className="space-y-1 py-2.5 text-sm">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 break-words font-medium">{name}</span>
        <Badge tone={mcpStatusTone(status)}>{mcpStatusLabel(status)}</Badge>
      </div>
      {pluginId && <p className="break-words text-qn-muted">{t('来源插件 {plugin}', { plugin: pluginId })}</p>}
      {environmentId && <p className="break-words text-qn-muted">{t('MCP 环境 {environment}', { environment: environmentId })}</p>}
      {hint && <p className="text-qn-muted">{hint}</p>}
      {toolsUnavailable && <p className="text-qn-danger">{t('无法读取工具列表')}</p>}
      {toolNames?.length ? (
        <details className="group">
          <summary className="flex min-h-11 list-none items-center gap-1 rounded px-1 text-qn-muted focus-visible:outline-qn-accent [&::-webkit-details-marker]:hidden">
            <ChevronDown size={14} className="shrink-0 group-open:rotate-180" aria-hidden />
            {count}
          </summary>
          <ul className="space-y-1 pb-1 pl-6 font-mono">
            {toolNames.map((tool) => <li key={tool} className="break-words">{tool}</li>)}
          </ul>
        </details>
      ) : count && <p className="text-qn-muted">{count}</p>}
    </li>
  )
}
