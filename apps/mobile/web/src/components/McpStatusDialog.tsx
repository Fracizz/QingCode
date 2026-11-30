import { RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  listMcpStatus, mcpCliHint, mcpSetupHint, mcpStatusError, mcpStatusLabel, mcpStatusTone, t,
  type AgentKind, type CodexRpcLike, type McpServerView,
} from '@qn/codex-client'
import { Badge, Button, Dialog, LoadingIcon } from './ui'

export function McpStatusDialog({ agent, threadId, rpc, onClose }: {
  agent: AgentKind; threadId: string; rpc?: CodexRpcLike; onClose: () => void
}) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ revision: number; servers?: McpServerView[] | null; error?: string }>()
  const loading = !!rpc && result?.revision !== revision
  useEffect(() => {
    if (!rpc) return
    let watching = true
    void listMcpStatus(rpc, agent, threadId).then(
      (servers) => { if (watching) setResult({ revision, servers }) },
      (error) => { if (watching) setResult((old) => ({ revision, servers: old?.servers, error: mcpStatusError(error) })) },
    )
    return () => { watching = false }
  }, [rpc, agent, threadId, revision])

  return <Dialog title={t('MCP 服务状态')} onClose={onClose} headerActions={(
    <Button variant="ghost" className="qn-icon-button" aria-label={t('刷新 MCP 状态')} disabled={!rpc || loading}
      onClick={() => setRevision((value) => value + 1)}><RotateCw size={16} aria-hidden /></Button>
  )}>
    {loading && <p role="status" className="mb-2 flex items-center gap-2 text-sm text-qn-muted"><LoadingIcon />{t('正在读取 MCP 服务状态…')}</p>}
    {!rpc && <p className="mb-2 text-sm text-qn-muted">{t('请先连接当前 Agent')}</p>}
    {!loading && result?.error && <p role="alert" className="mb-2 text-sm text-qn-danger">{result.error}</p>}
    {result?.servers?.length ? <ul className="divide-y divide-qn-divider">
      {result.servers.map((server) => {
        const hint = mcpCliHint(agent, server.status)
        return <li key={JSON.stringify([server.name, server.environmentId])} className="space-y-1 py-2 text-sm">
          <div className="flex items-start justify-between gap-2">
            <span className="min-w-0 wrap-anywhere font-medium">{server.name}</span>
            <Badge tone={mcpStatusTone(server.status)}>{mcpStatusLabel(server.status)}</Badge>
          </div>
          {server.pluginId && <p className="wrap-anywhere text-xs text-qn-muted">{t('来源插件 {plugin}', { plugin: server.pluginId })}</p>}
          {server.source && <p className="wrap-anywhere text-xs text-qn-muted">{t('来源 {source}', { source: server.source })}</p>}
          {hint && <p className="text-xs text-qn-muted">{hint}</p>}
          {server.toolsUnavailable && <p className="text-xs text-qn-danger">{t('无法读取工具列表')}</p>}
          {server.toolNames?.length ? <details className="qn-details text-xs text-qn-muted">
            <summary className="py-1">{t('工具数 {count}', { count: server.toolNames.length })}</summary>
            <ul className="space-y-1 py-1 pl-4 font-mono">
              {server.toolNames.map((name) => <li key={name} className="wrap-anywhere">{name}</li>)}
            </ul>
          </details> : server.toolCount !== undefined && <p className="text-xs text-qn-muted">{t('工具数 {count}', { count: server.toolCount })}</p>}
        </li>
      })}
    </ul> : rpc && !loading && !result?.error && <div className="space-y-1 text-sm text-qn-muted">
      <p>{result?.servers ? t('当前对话没有 MCP 服务') : t('请先在此对话中发送一条消息')}</p>
      {result?.servers && <p>{mcpSetupHint(agent)}</p>}
    </div>}
  </Dialog>
}
