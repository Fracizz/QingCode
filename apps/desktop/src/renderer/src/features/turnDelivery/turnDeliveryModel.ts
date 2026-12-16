import { asyncQuestionAnswerState, isAbsolutePath, joinPath, normalizePath, projectPathKey,
  type ApprovalView, type ItemView, type ThreadView } from '@qn/codex-client'

/** 卡片只用到轮次和条目，终端聊天据此提供等价数据。 */
export type DeliveryView = Pick<ThreadView, 'items' | 'status' | 'activeTurnId' | 'turns'>
/** 等用户处理的审批或提问。 */
export type DeliveryAttention = { key: string; title: string; question: boolean }

type Command = Extract<ItemView, { kind: 'command' }>
type ChangedFile = { path: string; diff?: string }
type Check = { command: Command; label: string; status: 'running' | 'passed' | 'failed' }

const unixShell = /^(?:\S*[/\\])?(?:bash|sh|zsh)(?:\.exe)?\s+-[il]*c\s+/i
const powershell = /^"?(?:(?:[a-z]:)?[/\\][^"'\r\n]*[/\\])?(?:pwsh|powershell)(?:\.exe)?"?\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*-Command\s+/i
const packageManager = /^(?:pnpm|npm|yarn|bun)(?:\.(?:cmd|exe))?(?:\s+(?:(?:--filter|-F|--workspace|-w|--prefix)\s+\S+|-r|--recursive|--workspaces))*(?:\s+(?:run|exec|x))?\s+/
const checkScript = /^(?:checks?|typecheck|lint|build|test)(?=[:\s]|$)/
const checkProgram = /^(?:vitest|jest|pytest|tsc|eslint|mypy|ruff\s+check|cargo\s+(?:check|clippy|test|build)|go\s+(?:test|vet|build)|dotnet\s+(?:test|build)|python(?:3)?\s+-m\s+(?:pytest|unittest)|node\s+--test)(?=\s|$)/
const nonRunningFlags = /(?:^|\s)(?:--help|-h|--version|--dry-run|--listTests|--list-only|--showConfig)(?=\s|$)/

function checkLabel(command: string): string | undefined {
  const trimmed = command.trim()
  const unwrapped = trimmed.replace(unixShell, '').replace(powershell, '')
  const label = unwrapped === trimmed ? trimmed : unwrapped.replace(/^(['"])([\s\S]*)\1$/, '$2').trim()
  // 一条工具结果只有一个退出码，无法把管道或组合命令的状态归到单项检查。
  if (/[&|;<>\n\r`]|\$\(/.test(label) || nonRunningFlags.test(label)) return undefined
  const script = label.replace(packageManager, '')
  if (checkProgram.test(script) || (script !== label && checkScript.test(script))) return label
}

export function turnDelivery(view: DeliveryView | undefined, cwd: string): { files: ChangedFile[]; checks: Check[] } {
  if (!view) return { files: [], checks: [] }
  const turn = view.activeTurnId ? view.turns?.findLast(({ id }) => id === view.activeTurnId)
    : view.status === 'running' ? undefined : view.turns?.at(-1)
  const remaining = new Set(turn?.itemIds)
  const files = new Map<string, ChangedFile>()
  const checks = new Map<string, Check | null>()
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
      // 命令失败也可能已经改了文件。
      if (item.fileChanges) addFiles(item.fileChanges)
      const label = checkLabel(item.command)
      const key = JSON.stringify([projectPathKey(item.cwd || cwd), label])
      if (!label || checks.has(key)) continue
      if (item.status === 'inProgress') checks.set(key, { command: item, label, status: 'running' })
      else if (item.status === 'failed' || (item.status === 'completed' && typeof item.exitCode === 'number')) {
        checks.set(key, { command: item, label, status: item.status === 'failed' || item.exitCode !== 0 ? 'failed' : 'passed' })
      } else checks.set(key, null)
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
