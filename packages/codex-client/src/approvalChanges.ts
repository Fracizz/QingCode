import { t, translateMessage } from '../../protocol/src/i18n'
import { asRecord, scalarText } from './conversationPayload'
import { PATCH_OUTPUT_KIND } from './conversationItems'
import type { ApprovalView, ThreadView } from './conversationState'
import { wholeFileDiff } from './fileDiff'
import { isAbsolutePath } from './fileLocations'

/** 等用户批准的一处文件改动。kind 沿用条目里的取值，另有 overwrite 表示整份改写已有文件。 */
export type ApprovalChange = { path: string; kind: string; diff?: string }

function requestedChange(path: string, value: unknown): ApprovalChange {
  const change = asRecord(value)
  const type = scalarText(change?.type) || 'update'
  const text = type === 'update' ? scalarText(change?.unified_diff) : wholeFileDiff(type, scalarText(change?.content))
  return { path, kind: type === 'add' && change?.overwrite === true ? 'overwrite' : type, ...(text ? { diff: text } : {}) }
}

/**
 * 审批对应的文件改动，供卡片直接显示。Claude 的请求自带内容，Codex 只给条目 ID，内容在对应的改动条目里。
 * 两处都取不到时只有路径，卡片退回文字说明。
 */
export function approvalChanges(view: Pick<ThreadView, 'items'> | undefined, approval: ApprovalView): ApprovalChange[] {
  if (approval.kind !== 'fileChange') return []
  const requested = Object.entries(asRecord(asRecord(asRecord(approval.raw)?.params)?.fileChanges) ?? {})
    .map(([path, change]) => requestedChange(path, change))
  if (requested.some((change) => change.diff)) return requested
  const item = approval.itemId ? view?.items.find(({ id }) => id === approval.itemId) : undefined
  const recorded = item?.kind === 'fileChange' ? item.changes.filter(({ kind }) => kind !== PATCH_OUTPUT_KIND) : []
  // 清空已有文件时请求里没有内容，条目只知道是写入，覆盖标记要从请求带过来。
  const overwritten = new Set(requested.flatMap(({ path, kind }) => kind === 'overwrite' ? [path] : []))
  return recorded.length ? recorded.map(({ path, kind, diff }) => (
    { path, kind: overwritten.has(path) ? 'overwrite' : kind, ...(diff ? { diff } : {}) })) : requested
}

/** 改动之外需要用户看到的说明：请求原因，以及要求放开写入的目录。 */
export function approvalNote(approval: ApprovalView): string {
  const params = asRecord(asRecord(approval.raw)?.params)
  const reason = scalarText(params?.reason)
  const root = scalarText(params?.grantRoot)
  // Codex 在 grantRoot 里放目录，Claude 放的是和 reason 相同的一段原因，原因也可能以路径开头。
  return [
    translateMessage(reason),
    root === reason ? '' : isAbsolutePath(root) ? t('同时请求写入目录 {path}', { path: root }) : translateMessage(root),
  ].filter(Boolean).join('\n')
}
