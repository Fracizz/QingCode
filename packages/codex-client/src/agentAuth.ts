import { t } from '../../protocol/src/i18n'
import { isRecord } from '../../protocol/src/guards'
import type { AgentAuthStatus } from '../../protocol/src/messages'

export type { AgentAuthStatus } from '../../protocol/src/messages'

const statuses: readonly AgentAuthStatus[] = ['loggedIn', 'apiKey', 'configured', 'required', 'notRequired', 'providerRequired', 'unknown']

export async function readAgentAuthStatus(request: () => Promise<unknown>): Promise<AgentAuthStatus> {
  try {
    const result = await request()
    if (isRecord(result)) return statuses.find((status) => status === result.status) ?? 'unknown'
  } catch {
    // 旧目标、断线和不支持的 CLI 均无法确认。
  }
  return 'unknown'
}

export function agentAuthStatusLabel(status: AgentAuthStatus): string {
  switch (status) {
    case 'loggedIn': return t('已登录')
    case 'apiKey': return t('已配置 API key')
    case 'configured': return t('已配置认证')
    case 'required': return t('需要认证')
    case 'notRequired': return t('无需 OpenAI 认证')
    case 'providerRequired': return t('指定 pi 提供方后可检测认证')
    case 'unknown': return t('无法确认认证状态')
  }
}

export function piModelProvider(model: string | undefined): string | undefined {
  const separator = model?.indexOf('/') ?? -1
  return separator > 0 ? model?.slice(0, separator) : undefined
}
