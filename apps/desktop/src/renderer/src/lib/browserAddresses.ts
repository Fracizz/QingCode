import { parsePreviewAddress } from '../features/browserPreview/previewModel'

const HISTORY_KEY = 'qn.browser.address-history'
const WORKSPACE_KEY = 'qn.browser.workspace-addresses'
const LIMIT = 100

type AddressEntry<K extends string> = Record<K, string> & { url: string }

export function browserAddressForStorage(value: string): string | null {
  const url = parsePreviewAddress(value)
  // 登录回调可能携带凭据，只保存站点和路径。
  return url ? `${url.origin}${url.pathname}` : null
}

function readAddresses<K extends 'target' | 'scope'>(key: string, field: K): AddressEntry<K>[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.flatMap((entry) => {
      if (typeof entry?.[field] !== 'string' || typeof entry.url !== 'string') return []
      const url = browserAddressForStorage(entry.url)
      return url ? [{ [field]: entry[field], url } as AddressEntry<K>] : []
    }).slice(0, LIMIT)
  } catch {
    return []
  }
}

function writeAddresses(key: string, entries: { url: string }[]): void {
  try {
    if (entries.length) localStorage.setItem(key, JSON.stringify(entries.slice(0, LIMIT)))
    else localStorage.removeItem(key)
  } catch {
    // 存储不可用时仍允许浏览网页。
  }
}

export const readBrowserAddressHistory = () => readAddresses(HISTORY_KEY, 'target')
export const writeBrowserAddressHistory = (entries: AddressEntry<'target'>[]) => writeAddresses(HISTORY_KEY, entries)

export function rememberBrowserAddress(target: string, value: string, history = readBrowserAddressHistory()): AddressEntry<'target'>[] {
  const url = browserAddressForStorage(value)
  if (!url) return history
  const entries = [{ target, url }, ...history.filter((entry) => entry.target !== target || entry.url !== url)].slice(0, LIMIT)
  writeBrowserAddressHistory(entries)
  return entries
}

export function readWorkspaceBrowserAddress(scope: string): string | undefined {
  return readAddresses(WORKSPACE_KEY, 'scope').find((entry) => entry.scope === scope)?.url
}

export function rememberWorkspaceBrowserAddress(scope: string, value: string): void {
  const url = browserAddressForStorage(value)
  if (!url) return
  const addresses = readAddresses(WORKSPACE_KEY, 'scope')
  if (addresses[0]?.scope === scope && addresses[0].url === url) return
  writeAddresses(WORKSPACE_KEY, [{ scope, url }, ...addresses.filter((entry) => entry.scope !== scope)])
}
