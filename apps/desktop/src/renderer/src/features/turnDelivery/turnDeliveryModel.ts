import { asyncQuestionAnswerState, isAbsolutePath, joinPath, normalizePath, projectPathKey,
  type ApprovalView, type ItemView, type ThreadView } from '@qn/codex-client'
import { commandActivity } from './commandActivity'

/** 卡片只用到轮次和条目，终端聊天据此提供等价数据。 */
export type DeliveryView = Pick<ThreadView, 'items' | 'status' | 'activeTurnId' | 'turns'>
/** 等用户处理的审批或提问。 */
export type DeliveryAttention = { key: string; title: string; question: boolean }

type Command = Extract<ItemView, { kind: 'command' }>
type ChangedFile = { path: string; diff?: string }
type Check = { command: Command; label: string; status: 'running' | 'passed' | 'failed' }

export function turnDelivery(view: DeliveryView | undefined, cwd: string): { files: ChangedFile[]; checks: Check[] } {
  if (!view) return { files: [], checks: [] }
  const turn = view.activeTurnId ? view.turns?.findLast(({ id }) => id === view.activeTurnId)
    : view.status === 'running' ? undefined : view.turns?.at(-1)
  const remaining = new Set(turn?.itemIds)
  const files = new Map<string, ChangedFile>()
  const checks = new Map<string, Check | null>()
  // 之后又删掉的临时文件不算交付。
  const removed = new Set<string>()
  const addFiles = (changes: readonly ChangedFile[]) => {
    for (const change of changes) {
      const path = isAbsolutePath(change.path) ? normalizePath(change.path) : cwd ? joinPath(cwd, change.path) : change.path
      const key = projectPathKey(path)
      if (key && !files.has(key)) files.set(key, { path, diff: change.diff })
    }
  }
  for (let index = view.items.length - 1; index >= 0 && remaining.size; index--) {
    const item = view.items[index]!
    if (!remaining.delete(item.id)) continue
    if (item.kind === 'fileChange' && item.status === 'completed') {
      addFiles(item.changes)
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
    files: [...files.values()],
    checks: [...checks.values()].filter((check) => check !== null).sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed')),
  }
}

export function approvalAttentionKey(requestId: ApprovalView['requestId']): string {
  return `approval:${JSON.stringify(requestId)}`
}

export function approvalAttention(approvals: readonly ApprovalView[]): DeliveryAttention[] {
  return approvals.map(({ requestId, title, questions }) => ({ key: approvalAttentionKey(requestId), title, question: !!questions }))
}

export function unansweredDeliveryQuestions(items: readonly ItemView[], queue?: readonly { text: string }[]) {
  if (!items.some((item) => item.kind === 'agent' && item.asyncQuestions?.length)) return []
  const { answered, pending } = asyncQuestionAnswerState(items, queue)
  const questions: { itemId: string; text: string }[] = []
  for (const item of items) {
    if (item.kind !== 'agent') continue
    const question = item.asyncQuestions?.find(({ id }) => !answered.has(id) && !pending.has(id))
    if (question) questions.push({ itemId: item.id, text: question.question })
  }
  return questions
}
