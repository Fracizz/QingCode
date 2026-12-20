import { useEffect, useMemo } from 'react'
import type { ChatAddress } from '../../store/codexState'
import { useFiles } from '../files/filesStore'
import type { ReviewFile } from '../workspace/openers'
import { deliveryTurnKey, turnDelivery, type DeliveryView } from './turnDeliveryModel'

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
export function useReviewSync(chat: ChatAddress | null | undefined, view: DeliveryView | undefined, cwd: string): void {
  const turn = chat ? reviewTurn(chat, view) : undefined
  const open = useFiles((state) => !!turn && state.tabs.some((tab) => tab.review?.turn === turn))
  const files = useMemo(() => open ? turnDelivery(view, cwd).files : undefined, [open, view, cwd])
  useEffect(() => {
    if (chat && turn && files?.length) useFiles.getState().updateReview(turn, reviewFiles(chat, files))
    // turn 已包含对话标识。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn, files])
}
