import { useSyncExternalStore } from 'react'
import { useUi } from '../store/ui'

function subscribeWindowResize(onResize: () => void) {
  window.addEventListener('resize', onResize)
  return () => window.removeEventListener('resize', onResize)
}

export function useWorkspaceWidth() {
  const windowWidth = useSyncExternalStore(subscribeWindowResize, () => window.innerWidth)
  const sidebarWidth = useUi((s) => s.sidebarCollapsed ? 0 : s.sidebarWidth)
  return windowWidth - sidebarWidth
}
