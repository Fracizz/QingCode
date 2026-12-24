import { create } from 'zustand'

/** 界面用的账户状态。密钥和令牌不放在这里。 */
export type AccountUiState = {
  accountId: string | null
  memberId: string | null
  /** 本机已被移出账户，机器不再可用，重新加入后恢复 */
  removed: boolean
  /** 扫码、粘贴或深链得到的加入链接，等用户确认 */
  invite: string | null
}

export const useAccount = create<AccountUiState>(() => ({
  accountId: null, memberId: null, removed: false, invite: null,
}))

export function offerAccountInvite(link: string): void {
  useAccount.setState({ invite: link })
}
