import { useEffect, useMemo, useState } from 'react'
import { projectPathKey } from '@qn/codex-client'
import { serverCall } from '../workspace/serverCall'
import type { ChatAddress } from '../../store/codexState'
import { useFiles } from '../files/filesStore'
import type { ReviewFile } from '../workspace/openers'
import { deliveryTurnKey, listedChanges, turnDelivery, type DeliveryView } from './turnDeliveryModel'

/** 审阅标签属于哪个对话的哪一轮。 */
export function reviewTurn({ targetId, agent, threadId }: ChatAddress, view: DeliveryView | undefined): string | undefined {
  const turn = deliveryTurnKey(view)
  return turn && JSON.stringify([targetId, agent, threadId, turn])
}

/** Codex 报告的补丁行号都来自真实文件，其他 Agent 按每处改动的标记判断。 */
export function reviewFiles({ agent }: ChatAddress, files: readonly ReviewFile[]): readonly ReviewFile[] {
  return agent === 'codex' ? files.map((file) => ({ ...file, numbered: true })) : files
}

/**
 * 打开审阅后，Agent 在同一轮里的新改动继续补进去。打开文件面板会让对话变窄、交付卡片隐藏，所以放在卡片之外。
 * 进入下一轮后不再更新，正在看的内容不会被换掉。
 */
export function useReviewSync(chat: ChatAddress | null | undefined, view: DeliveryView | undefined, cwd: string, showCard = false) {
  const turn = chat ? reviewTurn(chat, view) : undefined
  const open = useFiles((state) => !!turn && state.tabs.some((tab) => tab.review?.turn === turn))
  const enabled = open || showCard
  const delivery = useMemo(() => turnDelivery(enabled ? view : undefined, cwd), [enabled, view, cwd])
  const targetId = chat?.targetId
  // 按轮次和清单请求一次。后续流式事件、展开卡片或转入审阅时复用结果。
  const key = turn && delivery.listed.length ? JSON.stringify([turn, cwd, delivery.listed]) : undefined
  const [extra, setExtra] = useState<{ key: string; files: ReviewFile[] }>()
  useEffect(() => {
    if (!key || !targetId) return
    let active = true
    void serverCall(targetId, 'git.status', { cwd }).then((status) => {
      if (active) setExtra({ key, files: listedChanges(delivery.listed, status) })
    }).catch(() => { /* 非 Git 项目仍展示 Agent 实际记录的改动。 */ })
    return () => { active = false }
    // key 已包含清单内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId, cwd, key])
  const files = useMemo(() => {
    if (!extra || extra.key !== key) return delivery.files
    const remaining = new Map(extra.files.map((file) => [projectPathKey(file.path), file]))
    const recorded = delivery.files.map((file) => {
      const id = projectPathKey(file.path)
      const match = remaining.get(id)
      remaining.delete(id)
      return !file.kind && match ? { ...file, kind: match.kind } : file
    })
    return [...recorded, ...remaining.values()]
  }, [delivery.files, extra, key])
  useEffect(() => {
    if (open && chat && turn && files.length) useFiles.getState().updateReview(turn, reviewFiles(chat, files))
    // turn 已包含对话标识。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, turn, files])
  return { ...delivery, files }
}
