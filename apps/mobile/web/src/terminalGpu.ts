import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'

/** 终端 GPU 加速：自动按显卡判定，开始终尝试 WebGL，关用 DOM。 */
export type TerminalGpuAcceleration = 'auto' | 'on' | 'off'
export const TERMINAL_GPU_MODES: readonly TerminalGpuAcceleration[] = ['auto', 'on', 'off']

export type WebglRendererProbe = { hasWebgl2: boolean; renderer: string | null; vendor: string | null }

// 软件光栅（SwiftShader、llvmpipe 等）跑 WebGL 比 DOM 更慢、更耗电，自动模式回退 DOM。
const SOFTWARE_RENDERER = /\b(swiftshader|llvmpipe|softpipe|software rasterizer|software adapter|basic render|virgl|svga3d)\b/i

export function parseTerminalGpu(value: unknown): TerminalGpuAcceleration {
  return value === 'on' || value === 'off' ? value : 'auto'
}

/**
 * 手机自动模式比电脑保守：必须有 WebGL2 且能读出硬件渲染器名称才启用。
 * WebView 不暴露渲染器名称时无法排除软件光栅，宁可用 DOM。
 */
export function mobileTerminalWebglAllowed(info: WebglRendererProbe): boolean {
  if (!info.hasWebgl2 || (!info.renderer && !info.vendor)) return false
  return !SOFTWARE_RENDERER.test(`${info.vendor ?? ''} ${info.renderer ?? ''}`)
}

/** 开：始终尝试；关：DOM；自动：按显卡判定，本次设置下失败过就不再尝试。 */
export function shouldUseTerminalWebgl(mode: TerminalGpuAcceleration, autoAllowed: () => boolean, autoFailed: boolean): boolean {
  if (mode === 'on') return true
  if (mode === 'off' || autoFailed) return false
  return autoAllowed()
}

/** 用一次性画布读取 GPU 渲染器名称；任何异常都当作不可用。 */
export function probeWebglRenderer(): WebglRendererProbe {
  const none = { hasWebgl2: false, renderer: null, vendor: null }
  if (typeof document === 'undefined') return none
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return none
    const debug = gl.getExtension('WEBGL_debug_renderer_info')
    const renderer = debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? '') : ''
    const vendor = debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) ?? '') : ''
    // 探测完立即释放，手机 WebView 的活动上下文名额更少。
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return { hasWebgl2: true, renderer: renderer || null, vendor: vendor || null }
  } catch {
    return none
  }
}

type WebglModule = typeof import('./terminalWebglAddon')

// GPU 能力是整机属性：判定结果与自动模式的失败记录在所有终端间共享，改设置后重新评估。
let autoAllowedCache: boolean | undefined
let autoFailed = false
let lastMode: TerminalGpuAcceleration | undefined
let webglModule: Promise<WebglModule> | undefined

function noteMode(mode: TerminalGpuAcceleration): void {
  if (lastMode !== undefined && lastMode !== mode) {
    autoAllowedCache = undefined
    autoFailed = false
    webglModule = undefined
  }
  lastMode = mode
}

// 插件按需加载，默认 DOM 渲染的用户不必下载解析这部分代码。
function loadWebglModule(): Promise<WebglModule> {
  webglModule ??= import('./terminalWebglAddon').catch((error: unknown) => {
    webglModule = undefined
    throw error
  })
  return webglModule
}

type WebglInternals = { _renderer?: { _gl?: { getExtension(name: 'WEBGL_lose_context'): WEBGL_lose_context | null }; _canvas?: HTMLCanvasElement } }

/** 主动释放上下文：WebView 回收不及时，切换终端多次后会触到上下文上限。 */
function releaseWebglContext(addon: WebglAddon): void {
  try {
    const renderer = (addon as unknown as WebglInternals)._renderer
    renderer?._gl?.getExtension('WEBGL_lose_context')?.loseContext()
    if (renderer?._canvas) {
      renderer._canvas.width = 0
      renderer._canvas.height = 0
    }
  } catch { /* 释放失败不影响回退到 DOM。 */ }
  try { addon.dispose() } catch { /* xterm 已销毁时插件可能已随之释放。 */ }
}

export type TerminalWebglDeps = {
  /** 渲染器切换后单元格尺寸会变，调用方据此重新适配行列数。 */
  onRendererChange: (renderer: 'webgl' | 'dom') => void
  probe?: () => WebglRendererProbe
  load?: () => Promise<WebglModule>
}

export function createTerminalWebgl(terminal: Terminal, deps: TerminalWebglDeps) {
  const probe = deps.probe ?? probeWebglRenderer
  const load = deps.load ?? loadWebglModule
  let mode: TerminalGpuAcceleration | undefined
  let addon: WebglAddon | undefined
  let contextLost = false
  let disposed = false
  let version = 0

  const autoAllowed = () => {
    autoAllowedCache ??= mobileTerminalWebglAllowed(probe())
    return autoAllowedCache
  }

  const detach = () => {
    if (!addon) return
    const current = addon
    addon = undefined
    releaseWebglContext(current)
    if (!disposed) deps.onRendererChange('dom')
  }

  const attach = (module: WebglModule) => {
    let next: WebglAddon | undefined
    try {
      next = new module.WebglAddon()
      const created = next
      created.onContextLoss(() => {
        // 切到后台或内存紧张时 WebView 会回收上下文；本终端留在 DOM，重开终端或改设置后再试。
        console.warn('[terminal] WebGL context lost, falling back to DOM rendering')
        contextLost = true
        if (addon === created) detach()
      })
      terminal.loadAddon(created)
      addon = created
      terminal.refresh(0, terminal.rows - 1)
      deps.onRendererChange('webgl')
    } catch (error) {
      if (mode === 'auto') autoFailed = true
      console.warn('[terminal] WebGL unavailable, using DOM rendering', error)
      if (next) releaseWebglContext(next)
    }
  }

  const apply = () => {
    version += 1
    if (disposed || !mode) return
    if (contextLost || !shouldUseTerminalWebgl(mode, autoAllowed, autoFailed)) {
      detach()
      return
    }
    if (addon) return
    const requested = version
    void load().then((module) => {
      if (!disposed && requested === version && !addon) attach(module)
    }, (error: unknown) => {
      if (mode === 'auto') autoFailed = true
      console.warn('[terminal] Failed to load the WebGL addon, using DOM rendering', error)
    })
  }

  return {
    setMode(next: TerminalGpuAcceleration) {
      if (next !== mode) {
        noteMode(next)
        contextLost = false
        mode = next
      }
      apply()
    },
    renderer: (): 'webgl' | 'dom' => addon ? 'webgl' : 'dom',
    dispose() {
      disposed = true
      version += 1
      detach()
    },
  }
}

/** 仅供测试：重置跨终端共享的判定状态。 */
export function resetTerminalWebglStateForTest(): void {
  autoAllowedCache = undefined
  autoFailed = false
  lastMode = undefined
  webglModule = undefined
}
