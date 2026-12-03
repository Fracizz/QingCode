export type BrowserPreviewBounds = { x: number; y: number; width: number; height: number }

export type BrowserPreviewSelection = {
  url: string
  selector: string
  text: string
  tag: string
  width: number
  height: number
  styles: Record<string, string>
  screenshot?: string
}

// 已批注元素在网页里的编号标记。
export type BrowserPreviewMarker = { selector: string; label: string }

export type BrowserPreviewError = 'invalid-url' | 'navigation-blocked' | 'outside-forwarded-origin' | 'load-failed' | 'renderer-gone'

export type BrowserPreviewEventPayload =
  | { type: 'loading'; loading: true }
  | { type: 'loading'; loading: false; canGoBack: boolean }
  | { type: 'navigation'; url: string; canGoBack: boolean }
  | { type: 'error'; code: BrowserPreviewError }
  | { type: 'selection'; selection: BrowserPreviewSelection }
  | { type: 'selection-cancelled' }
  | { type: 'window-hidden' }

export type BrowserPreviewEvent = { owner: string } & BrowserPreviewEventPayload

export interface BrowserPreviewApi {
  open(owner: string, url: string, options?: { lockOrigin?: boolean }): Promise<boolean>
  setBounds(owner: string, bounds: BrowserPreviewBounds | null): Promise<void>
  goBack(owner: string): Promise<void>
  reload(owner: string): Promise<void>
  // hint 是选取时浮在网页底部的操作提示，由界面按当前语言传入。
  setSelecting(owner: string, selecting: boolean, hint?: string): Promise<boolean>
  setMarkers(owner: string, markers: BrowserPreviewMarker[]): Promise<void>
  close(owner: string): Promise<void>
  onEvent(listener: (event: BrowserPreviewEvent) => void): () => void
}
