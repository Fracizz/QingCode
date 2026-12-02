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
  setSelecting(owner: string, selecting: boolean): Promise<boolean>
  close(owner: string): Promise<void>
  onEvent(listener: (event: BrowserPreviewEvent) => void): () => void
}
