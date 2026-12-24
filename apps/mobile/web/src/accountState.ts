import { create } from 'zustand'

/** 界面用的账户状态。密钥和令牌不放在这里。 */
export type AccountUiState = {
  accountId: string | null
  memberId: string | null
  /** 本机已被移出账户，机器不再可用，重新加入后恢复 */
  removed: boolean
  /** 扫码、粘贴或深链得到的加入链接，等用户确认 */
  invite: string | null
  /** 当前电脑通知账户已可用的次数，变化时尝试经配对加入 */
  ready: number
}

export const useAccount = create<AccountUiState>(() => ({
  accountId: null, memberId: null, removed: false, invite: null, ready: 0,
}))

export function announceAccountReady(): void {
  useAccount.setState((state) => ({ ready: state.ready + 1 }))
}

export function offerAccountInvite(link: string): void {
  useAccount.setState({ invite: link })
}
