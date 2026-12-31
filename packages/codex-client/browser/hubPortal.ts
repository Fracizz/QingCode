// The shared Hub owns selection and credentials. Leave the old workbench before
// switching its route so its reconnect loop cannot race the new connection.
export type HubView = 'auto' | 'mobile' | 'desktop'
export type HubMenuData = {
  account: string
  suffix: string
  devices: { id: string; name: string; online: boolean }[]
}

export const hubChooser = '/web/hub/'
const viewKey = 'qn-hub-view'

export function hubView(): HubView {
  try {
    const view = localStorage.getItem(viewKey)
    if (view === 'desktop' || view === 'mobile') return view
  } catch { /* Storage may be unavailable in private browsing. */ }
  return 'auto'
}

export function openHubDevice(id: string, view?: HubView) {
  const params = new URLSearchParams({ device: id })
  if (view) {
    try { localStorage.setItem(viewKey, view) } catch { /* Apply to this visit only. */ }
    params.set('view', view)
  }
  location.replace('/web/?' + params)
}

export async function loadHubMenu(signal: AbortSignal): Promise<HubMenuData> {
  const response = await fetch(hubChooser + 'devices', { cache: 'no-store', signal })
  if (response.status === 401) location.replace(hubChooser)
  if (!response.ok) throw new Error('Hub unavailable')
  const data: HubMenuData = await response.json()
  data.devices.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return data
}

export async function signOutHub() {
  const response = await fetch(hubChooser + 'logout', { method: 'POST' })
  if (!response.ok && response.status !== 401) throw new Error('Hub sign-out failed')
  location.replace(hubChooser)
}
