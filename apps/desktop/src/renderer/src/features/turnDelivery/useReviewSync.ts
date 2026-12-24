import { useEffect, useMemo, useState } from 'react'
import { projectPathKey } from '@qn/codex-client'
import { serverCall } from '../workspace/serverCall'
import type { ChatAddress } from '../../store/codexState'
import { useFiles } from '../files/filesStore'
import type { ReviewFile } from '../workspace/openers'
import { createConversationDelivery, listedChanges, type DeliveryView } from './turnDeliveryModel'

/** 审阅标签属于哪个对话。 */
export function reviewChat({ targetId, agent, threadId }: ChatAddress): string {
  return JSON.stringify([targetId, agent, threadId])
}

/** Codex 报告的补丁行号都来自真实文件，其他 Agent 按每处改动的标记判断。 */
export function reviewFiles({ agent }: ChatAddress, files: readonly ReviewFile[]): readonly ReviewFile[] {
  return agent === 'codex' ? files.map((file) => ({ ...file, numbered: true })) : files
}

/**
 * 汇总整个对话的改动。打开审阅后，Agent 的新改动继续补进去。打开文件面板会让对话变窄、概览卡片隐藏，所以放在卡片之外。
 */
export function useReviewSync(chat: ChatAddress | null | undefined, view: DeliveryView | undefined, cwd: string, showCard = false) {
  const source = chat ? reviewChat(chat) : undefined
  const open = useFiles((state) => !!source && state.tabs.some((tab) => tab.review?.chat === source))
  const enabled = open || showCard
  const [summarize] = useState(createConversationDelivery)
  const delivery = useMemo(() => summarize(enabled ? view : undefined, cwd), [summarize, enabled, view, cwd])
  const targetId = chat?.targetId
  const scope = source && JSON.stringify([source, cwd])
  // 清单变化、每轮开始和结束时各请求一次。后续流式事件、展开卡片或转入审阅时复用结果。
  const key = scope && delivery.listed.length
    ? JSON.stringify([scope, view?.turns?.length, view?.status === 'running', delivery.listed]) : undefined
  const [extra, setExtra] = useState<{ scope: string; files: ReviewFile[] }>()
  useEffect(() => {
    if (!key || !scope || !targetId) return
    let active = true
    void serverCall(targetId, 'git.status', { cwd }).then((status) => {
      if (active) setExtra({ scope, files: listedChanges(delivery.listed, status) })
    }).catch(() => { /* 非 Git 项目仍展示 Agent 实际记录的改动。 */ })
    return () => { active = false }
    // key 已包含清单内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId, cwd, key])
  const files = useMemo(() => {
    if (!extra || extra.scope !== scope) return delivery.files
    // 重新读取期间沿用上次的结果，只去掉已不在清单里的文件，避免行数来回跳动。
    const listed = new Set(delivery.listed.map(projectPathKey))
    const remaining = new Map(extra.files.map((file) => [projectPathKey(file.path), file] as const).filter(([id]) => listed.has(id)))
    const recorded = delivery.files.map((file) => {
      const id = projectPathKey(file.path)
      const match = remaining.get(id)
      remaining.delete(id)
      return !file.kind && match ? { ...file, kind: match.kind } : file
    })
    return [...recorded, ...remaining.values()]
  }, [delivery, extra, scope])
  useEffect(() => {
    if (open && chat && source && files.length) useFiles.getState().updateReview(source, reviewFiles(chat, files))
    // source 已包含对话标识。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, source, files])
  return { ...delivery, files }
}
