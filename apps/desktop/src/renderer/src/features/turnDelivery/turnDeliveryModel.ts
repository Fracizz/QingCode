import { asyncQuestionAnswerState, isAbsolutePath, joinPath, normalizePath, projectPathKey, replyListFiles,
  type ApprovalView, type ItemView, type ThreadView } from '@qn/codex-client'
import type { GitStatusResult } from '@qn/protocol'
import type { ReviewFile } from '../workspace/openers'
import { commandActivity } from './commandActivity'

/** 卡片只用到轮次和条目，终端聊天据此提供等价数据。 */
export type DeliveryView = Pick<ThreadView, 'items' | 'status' | 'activeTurnId' | 'turns'>
/** 等用户处理的审批或提问。 */
export type DeliveryAttention = { key: string; title: string; question: boolean }

type Command = Extract<ItemView, { kind: 'command' }>
type Change = { path: string; kind?: string; diff?: string; authoritativeDiff?: true }
type Check = { command: Command; label: string; status: 'running' | 'passed' | 'failed' }

function deliveredTurn(view: DeliveryView | undefined) {
  return view?.activeTurnId ? view.turns?.findLast(({ id }) => id === view.activeTurnId)
    : view?.status === 'running' ? undefined : view?.turns?.at(-1)
}

/** 当前交付所属的轮次，取开启它的消息。终端记录的轮次没有自己的 ID。 */
export function deliveryTurnKey(view: DeliveryView | undefined): string | undefined {
  return deliveredTurn(view)?.itemIds[0]
}

const created = (kind?: string) => kind === 'add' || kind === 'create'
const deleted = (kind?: string) => kind === 'delete' || kind === 'remove'

/** 汇总一个文件在本轮的全部改动。本轮新建又删掉的文件不算交付。 */
function deliveredFile(path: string, changes: readonly Change[]): ReviewFile[] {
  const first = changes[0]
  const last = changes.at(-1)
  if (created(first?.kind) && deleted(last?.kind)) return []
  const kind = deleted(last?.kind) ? 'delete' : created(first?.kind) ? 'add' : changes.every((change) => change.kind) ? 'update' : undefined
  const recorded = changes.flatMap(({ diff }) => diff ? [diff] : []).join('\n')
  const complete = changes.every(({ diff }) => diff)
  // 新建的文件从第 1 行开始，行号总是对的。
  const numbered = changes.every((change) => change.authoritativeDiff || created(change.kind))
  return [{
    path,
    ...(kind ? { kind } : {}),
    ...(complete ? { diff: recorded } : { changes: changes.length, ...(recorded ? { partialDiff: recorded } : {}) }),
    ...(recorded && numbered ? { numbered } : {}),
  }]
}

export type DeliverySummary = { files: ReviewFile[]; listed: string[]; checks: Check[] }

export function turnDelivery(view: DeliveryView | undefined, cwd: string): DeliverySummary {
  if (!view) return { files: [], listed: [], checks: [] }
  const remaining = new Set(deliveredTurn(view)?.itemIds)
  const files = new Map<string, { path: string; changes: Change[] }>()
  const checks = new Map<string, Check | null>()
  const removed = new Set<string>()
  const listed = new Map<string, string>()
  // 条目从后往前看，后面的文件先列出，同一文件更早的改动插到前面。
  const addFiles = (changes: readonly Change[]) => {
    const groups = new Map<string, { path: string; changes: Change[] }>()
    for (const change of changes) {
      const path = isAbsolutePath(change.path) ? normalizePath(change.path) : cwd ? joinPath(cwd, change.path) : change.path
      const key = projectPathKey(path)
      if (!key) continue
      const group = groups.get(key)
      if (group) group.changes.push(change)
      else groups.set(key, { path, changes: [change] })
    }
    for (const [key, group] of groups) {
      const file = files.get(key)
      if (file) file.changes.unshift(...group.changes)
      // 之后的命令又删掉了它。
      else files.set(key, removed.has(key) ? { ...group, changes: [...group.changes, { path: group.path, kind: 'delete' }] } : group)
    }
  }
  for (let index = view.items.length - 1; index >= 0 && remaining.size; index--) {
    const item = view.items[index]!
    if (!remaining.delete(item.id)) continue
    if (item.kind === 'fileChange' && item.status === 'completed') {
      addFiles(item.changes)
    } else if (item.kind === 'agent' && !item.streaming) {
      // 目录清单只提供候选路径，桌面端再用工作区状态补齐缺失的改动记录。
      for (const path of replyListFiles(item.text, cwd).values()) listed.set(projectPathKey(path), path)
    } else if (item.kind === 'command') {
      const activity = commandActivity(item, cwd)
      // 命令失败也可能已经改了文件。CLI 比对工作区得出的改动比命令文本准确，有记录时只用记录。
      if (item.fileChanges) addFiles(item.fileChanges)
      else addFiles(activity.written.filter((path) => !removed.has(projectPathKey(path))).reverse().map((path) => ({ path })))
      for (const path of activity.removed) removed.add(projectPathKey(path))
      const failed = activity.checks.filter(({ status }) => status === 'failed')
      const keys = activity.checks.map((check) => JSON.stringify([projectPathKey(check.cwd), check.label]))
      // 一串验证失败时无法判断是哪一项，合并成一行；各项之后都重跑过就不再显示。
      if (failed.length > 1 && keys.some((key) => !checks.has(key))) {
        checks.set(item.id, { command: item, label: failed.map(({ label }) => label).join(' && '), status: 'failed' })
      }
      for (let check = keys.length - 1; check >= 0; check--) {
        if (checks.has(keys[check]!)) continue
        const { label, status } = activity.checks[check]!
        checks.set(keys[check]!, status && (status !== 'failed' || failed.length === 1) ? { command: item, label, status } : null)
      }
    }
  }
  // 同一目录的同一条命令只保留最近一次结果，优先露出失败的检查。
  return {
    files: [...files.values()].flatMap(({ path, changes }) => deliveredFile(path, changes)),
    listed: [...listed].flatMap(([key, path]) =>
      removed.has(key) || files.get(key)?.changes.some((change) => change.kind) ? [] : [path]),
    checks: [...checks.values()].filter((check) => check !== null).sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed')),
  }
}

export function approvalAttentionKey(requestId: ApprovalView['requestId']): string {
  return `approval:${JSON.stringify(requestId)}`
}

export function approvalAttention(approvals: readonly ApprovalView[]): DeliveryAttention[] {
  return approvals.map(({ requestId, title, questions }) => ({ key: approvalAttentionKey(requestId), title, question: !!questions }))
}

export function unansweredDeliveryQuestions(
  items: readonly ItemView[], queue?: readonly { text: string }[], dismissed?: readonly string[],
) {
  if (!items.some((item) => item.kind === 'agent' && item.asyncQuestions?.length)) return []
  const { answered, pending } = asyncQuestionAnswerState(items, queue, dismissed)
  const questions: { itemId: string; text: string }[] = []
  for (const item of items) {
    if (item.kind !== 'agent') continue
    const question = item.asyncQuestions?.find(({ id }) => !answered.has(id) && !pending.has(id))
    if (question) questions.push({ itemId: item.id, text: question.question })
  }
  return questions
}

/** 只补回复中列出的文件。仓库根可能是会话目录的上级，Windows 路径还可能大小写不同。 */
export function listedChanges(listed: readonly string[], status: Pick<GitStatusResult, 'root' | 'files'>): ReviewFile[] {
  const paths = new Set(listed.map(projectPathKey))
  const kinds = new Map<string, ReviewFile['kind']>()
  for (const { path, index, worktree, conflict } of status.files) {
    const key = projectPathKey(joinPath(status.root, path))
    if (!paths.has(key) || conflict || index === '!' || worktree === '!') continue
    if (worktree === 'D' || index === 'D') kinds.set(key, 'delete')
    else if (index === '?' || index === 'A' || worktree === 'A' || index === 'C') kinds.set(key, 'add')
    else if (index !== '.' || worktree !== '.') kinds.set(key, 'update')
  }
  return listed.flatMap((path) => {
    const kind = kinds.get(projectPathKey(path))
    return kind ? [{ path, kind }] : []
  })
}
