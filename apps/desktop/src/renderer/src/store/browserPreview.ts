import { create } from 'zustand'
import { toWorkspaceRoot } from '../features/explorer/treeModel'
import { useDock } from './dock'

export type BrowserPreviewRequest = {
  id: number
  scope: string
  targetId: string | null
  canAnnotate: boolean
  initialUrl?: string
  lastUrl?: string
}

export type BrowserPreviewContext = { targetId: string; cwd: string }

export const useBrowserPreview = create<{ request: BrowserPreviewRequest | null }>(() => ({ request: null }))
let nextPreviewId = 0

export function browserPreviewScope(targetId: string | null, cwd: string | null): string {
  return JSON.stringify([targetId, cwd ? toWorkspaceRoot(cwd) : null])
}

export function openBrowserPreview(
  targetId: string | null, cwd: string | null, initialUrl?: string, source?: BrowserPreviewContext | null,
): void {
  const scope = browserPreviewScope(targetId, cwd)
  useBrowserPreview.setState({ request: {
    id: ++nextPreviewId,
    scope,
    initialUrl,
    targetId: source?.targetId ?? targetId,
    canAnnotate: !!cwd && (!source || browserPreviewScope(source.targetId, source.cwd) === scope),
  } })
  useDock.getState().setView('preview')
}

export function closeBrowserPreview(): void {
  useBrowserPreview.setState({ request: null })
  if (useDock.getState().view === 'preview') useDock.getState().setView('chat')
}

export function rememberBrowserPreviewUrl(id: number, url: string): void {
  const { request } = useBrowserPreview.getState()
  if (request?.id === id && request.lastUrl !== url) useBrowserPreview.setState({ request: { ...request, lastUrl: url } })
}

export function restoreBrowserPreview(request: BrowserPreviewRequest): void {
  useBrowserPreview.setState({ request: { ...request, id: ++nextPreviewId, initialUrl: request.lastUrl ?? request.initialUrl } })
  useDock.getState().setView('preview')
}
