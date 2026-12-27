import { create } from 'zustand'

// 只影响本机任务栏，不随连接或配置导出到另一台电脑。
const KEY = 'qn-chat-badge'

function readEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

export const useChatBadgePreference = create<{ enabled: boolean; setEnabled(enabled: boolean): void }>((set) => ({
  enabled: readEnabled(),
  setEnabled(enabled) {
    set({ enabled })
    try {
      localStorage.setItem(KEY, enabled ? 'on' : 'off')
    } catch {
      // 存储不可写时仍允许关闭本次运行的角标。
    }
  },
}))
