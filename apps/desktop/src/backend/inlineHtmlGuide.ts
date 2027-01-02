import { AGENT_TOOL_GUIDE_END, AGENT_TOOL_GUIDE_START, type AgentKind } from '@qn/protocol'
import { projectToolTurn } from './agentProjects'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const GUIDE = [
  AGENT_TOOL_GUIDE_START,
  'QingCode can show an HTML page inside your reply. Use it when a chart, diagram, comparison or interactive mockup is clearer than text, or when the user asks for one. Most replies do not need it.',
  'Write one self-contained file with a new name in a temporary directory: inline CSS and JavaScript, no network, no vh units, no page background or outer card. For colors use the CSS variables --foreground, --muted-foreground, --card, --border, --primary, --success, --warning and --destructive.',
  'Then put this on a line of its own in the reply, with the absolute path and forward slashes:',
  '[Short title](</absolute/path/page.html> "inline")',
  AGENT_TOOL_GUIDE_END,
].join('\n')

/** 每个对话只说明一次。压缩或回退可能去掉这段说明，之后的下一条消息重新附上。 */
export class InlineHtmlGuide {
  private readonly told = new Set<string>()

  constructor(private readonly enabled: () => boolean) {}

  apply(targetId: string, agent: AgentKind, msg: Record<string, unknown>): Record<string, unknown> {
    const { params } = msg
    if (!this.enabled() || msg.method !== 'turn/start' || !projectToolTurn(msg) || !isRecord(params) ||
        typeof params.threadId !== 'string' || !Array.isArray(params.input)) return msg
    const key = this.key(targetId, agent, params.threadId)
    if (this.told.has(key)) return msg
    this.told.add(key)
    const index = params.input.findIndex((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
    // 附在同一段文字后面，消息翻译只处理单段文字。界面显示时会去掉这段说明。
    const input = params.input.map((item, at) => at === index ? { ...item, text: `${item.text}\n${GUIDE}` } : item)
    return { ...msg, params: { ...params, input } }
  }

  observe(targetId: string, agent: AgentKind, msg: unknown): void {
    if (!isRecord(msg) || !isRecord(msg.params) || typeof msg.params.threadId !== 'string') return
    const { item, threadId } = msg.params
    if (msg.method === 'thread/reverted' ||
        (msg.method === 'item/completed' && isRecord(item) && item.type === 'contextCompaction')) {
      this.told.delete(this.key(targetId, agent, threadId))
    }
  }

  private key(targetId: string, agent: AgentKind, threadId: string): string {
    return JSON.stringify([targetId, agent, threadId])
  }
}
