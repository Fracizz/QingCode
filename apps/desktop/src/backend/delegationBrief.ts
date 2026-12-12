// 派给执行方的任务说明：执行方看不到主控对话，也不知道自己在分工里的身份。
// 多个执行方收到同一份正文时，要点明「你是谁、只做哪部分、不要再编排」，
// 否则执行方会把分工里写给别人的部分也揽过来，甚至调用本机装的其他编排工具去找别的 Agent。
import { DELEGATION_VERIFICATION_INSTRUCTION, type AgentKind } from '@qn/protocol'

const PROMPT_LIMIT = 32000
const TITLE_LIMIT = 40
const AGENT_NAMES: Record<AgentKind, string> = { codex: 'Codex', claude: 'Claude', pi: 'pi' }

export type WorkerBriefInput = {
  prompt: string
  agent: AgentKind
  /** 执行方在分工里的称呼，与派发对话框模板里的名字一致。 */
  worker: string
  /** 同组其他执行方的称呼；为空表示只有这一个执行方。 */
  peers?: readonly string[]
  worktree: boolean
  /** 派发对话框附带的图片，已写到执行方机器上的绝对路径。 */
  images?: readonly string[]
}

/** 发给 Agent 的固定英文说明，任务正文原样附在后面。 */
export function workerBrief({ prompt, agent, worker, peers = [], worktree, images = [] }: WorkerBriefInput): string {
  const others = peers.filter((name) => name !== worker)
  const header = [
    '[QingCode delegated task]',
    `You are the worker "${worker}" (${AGENT_NAMES[agent]}). You cannot see the conversation that created this task.`,
    others.length
      ? `Other workers (${others.map((name) => `"${name}"`).join(', ')}) received the same text. If it splits the work, do only the part assigned to "${worker}" and leave the rest to them.`
      : 'You are the only worker on this task.',
    'Do the work yourself. Do not delegate, start other agents or CLIs, or use orchestration skills or tools.',
    worktree
      ? 'You are in an isolated git worktree. Edit files here; the user reviews and applies the changes. Do not push.'
      : 'You are in the shared project directory. Keep changes to what the task needs.',
    'When done, reply with a short report: what you changed or found, how you verified it, and anything left open.',
    DELEGATION_VERIFICATION_INSTRUCTION,
    ...(images.length ? ['', 'Images attached to this task (files on your machine; open them before you start):', ...images.map((path) => `- ${path}`)] : []),
    '',
    'Task:',
  ].join('\n')
  const room = PROMPT_LIMIT - header.length - 1
  return `${header}\n${prompt.length > room ? prompt.slice(0, room) : prompt}`
}

/** 执行方会话名：取正文第一行有内容的文字，去掉模板里的「任务：」前缀。 */
export function workerThreadTitle(prompt: string): string {
  const text = prompt.split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:任务|Task)\s*[:：]\s*/i, '').trim())
    .find(Boolean) ?? ''
  const chars = Array.from(text)
  return `派发：${chars.length > TITLE_LIMIT ? `${chars.slice(0, TITLE_LIMIT).join('')}…` : text}` // i18n-ignore: 写进会话记录的名称，与执行方 daemon 的默认名一致
}
