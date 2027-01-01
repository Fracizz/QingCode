import type { HubMenuData } from '@qn/codex-client/browser/hubPortal'
import { create } from 'zustand'
import { useApp } from './store'

const severalKey = 'qn-hub-several'
const tabKey = 'qn-hub-tab'

/**
 * Whether the Hub account opened in this browser has more computers than the open one.
 * The last answer is kept, so the switcher neither flashes nor pops in on the next visit.
 */
export const useHubComputers = create<{ several: boolean | undefined; checked: boolean }>(() => ({ several: savedSeveral(), checked: false }))

function savedSeveral(): boolean | undefined {
  try {
    const value = localStorage.getItem(severalKey)
    return value === null ? undefined : value === '1'
  } catch { return undefined }
}

export function rememberHubComputers(devices: HubMenuData['devices']) {
  const { connections, activeId } = useApp.getState()
  const open = connections.find((conn) => conn.id === activeId)?.hubDeviceId
  const several = devices.some((device) => device.id !== open)
  useHubComputers.setState({ several, checked: true })
  try { localStorage.setItem(severalKey, several ? '1' : '0') } catch { /* Ask the Hub again on the next visit. */ }
}

/** Opening another computer through the Hub reloads the page. This carries the open list across that reload. */
export function keepHubTab(tab: string) {
  try { sessionStorage.setItem(tabKey, tab) } catch { /* The next computer opens on its chats. */ }
}

export function takeHubTab(): string | null {
  try {
    const tab = sessionStorage.getItem(tabKey)
    sessionStorage.removeItem(tabKey)
    return tab
  } catch { return null }
}
