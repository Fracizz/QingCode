import { create } from 'zustand'
import { toWorkspaceRoot } from '../features/explorer/treeModel'
import { readWorkspaceBrowserAddress, rememberBrowserAddress, rememberWorkspaceBrowserAddress } from '../lib/browserAddresses'
import { useDock } from './dock'

export type BrowserPreviewRequest = {
  id: number
  scope: string
  sourceScope?: string
  targetId: string | null
  initialUrl?: string
  lastUrl?: string
  // 从文件面板打开的 HTML 文件，存在时预览加载这份内容而不是网址。
  document?: BrowserPreviewDocument
}

export type BrowserPreviewDocument = { name: string; html: string }

export type BrowserPreviewContext = { targetId: string; cwd: string }

export const useBrowserPreview = create<{ request: BrowserPreviewRequest | null }>(() => ({ request: null }))
let nextPreviewId = 0

export function browserPreviewScope(targetId: string | null, cwd: string | null): string {
  return JSON.stringify([targetId, cwd ? toWorkspaceRoot(cwd) : null])
}

export function openBrowserPreview(
  targetId: string | null, cwd: string | null, initialUrl?: string, source?: BrowserPreviewContext | null,
  document?: BrowserPreviewDocument,
): void {
  const scope = browserPreviewScope(targetId, cwd)
  const sourceScope = source ? browserPreviewScope(source.targetId, source.cwd) : undefined
  const previewTarget = source?.targetId ?? targetId
  if (initialUrl && !document) rememberBrowserAddress(previewTarget ?? 'local', initialUrl)
  useBrowserPreview.setState({ request: {
    id: ++nextPreviewId,
    scope,
    sourceScope,
    initialUrl: document ? undefined : initialUrl ?? readWorkspaceBrowserAddress(sourceScope ?? scope),
    document,
    targetId: previewTarget,
  } })
  useDock.getState().setView('preview')
}

export function closeBrowserPreview(): void {
  useBrowserPreview.setState({ request: null })
  if (useDock.getState().view === 'preview') useDock.getState().setView('chat')
}

export function rememberBrowserPreviewUrl(id: number, url: string): void {
  const { request } = useBrowserPreview.getState()
  if (request?.id !== id || request.document || request.lastUrl === url) return
  rememberWorkspaceBrowserAddress(request.sourceScope ?? request.scope, url)
  useBrowserPreview.setState({ request: { ...request, lastUrl: url } })
}

export function restoreBrowserPreview(request: BrowserPreviewRequest): void {
  useBrowserPreview.setState({ request: { ...request, id: ++nextPreviewId, initialUrl: request.lastUrl ?? request.initialUrl } })
  useDock.getState().setView('preview')
}
