import type { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'
import type { TerminalGpuAcceleration } from '../../../../shared/backendApi'
import {
  probeWebglRenderer,
  shouldUseTerminalWebgl,
  terminalWebglAutoDecision,
  type TerminalWebglAutoDecision,
} from './terminalGpu'

type WebglModule = typeof import('@xterm/addon-webgl')

// 以下状态在所有终端间共享：GPU 能力是整机属性，一个终端自动模式失败后其余终端也不再尝试。
let autoDecision: TerminalWebglAutoDecision | undefined
let autoFailed = false
let lastMode: TerminalGpuAcceleration | undefined
let webglModule: Promise<WebglModule> | undefined

/** 用户改了 GPU 设置即视为恢复时机：清掉自动判定缓存与失败记录，重新评估。 */
function noteMode(mode: TerminalGpuAcceleration): void {
  if (lastMode !== undefined && lastMode !== mode) {
    autoDecision = undefined
    autoFailed = false
    webglModule = undefined
  }
  lastMode = mode
}

// WebGL 插件按需加载，选择「关」的用户不必解析这部分代码。
function loadWebglModule(): Promise<WebglModule> {
  webglModule ??= import('@xterm/addon-webgl').catch((error: unknown) => {
    webglModule = undefined
    throw error
  })
  return webglModule
}

type WebglInternals = { _renderer?: { _gl?: { getExtension(name: 'WEBGL_lose_context'): WEBGL_lose_context | null }; _canvas?: HTMLCanvasElement } }

/** Windows 的 ANGLE 在画布移除后仍可能占着驱动上下文，主动释放以免触到 Chromium 的上下文上限。 */
function releaseWebglContext(addon: WebglAddon): void {
  try {
    const renderer = (addon as unknown as WebglInternals)._renderer
    renderer?._gl?.getExtension('WEBGL_lose_context')?.loseContext()
    if (renderer?._canvas) {
      renderer._canvas.width = 0
      renderer._canvas.height = 0
    }
  } catch {
    // 释放失败不影响回退到 DOM。
  }
  try {
    addon.dispose()
  } catch {
    // xterm 已销毁时插件可能已随之释放。
  }
}

export type TerminalWebglEnv = {
  platform: string | undefined
  displayServer: () => 'wayland' | 'x11' | undefined
  /** 渲染器切换后单元格尺寸会变，调用方据此重新适配行列数。 */
  onRendererChange: (renderer: 'webgl' | 'dom') => void
}

export function createTerminalWebgl(terminal: Terminal, env: TerminalWebglEnv) {
  let mode: TerminalGpuAcceleration | undefined
  let addon: WebglAddon | undefined
  let contextLost = false
  let disposed = false
  let version = 0

  const autoAllowed = () => {
    autoDecision ??= terminalWebglAutoDecision(env.platform, env.displayServer(), probeWebglRenderer)
    return autoDecision.allowWebgl
  }

  const detach = () => {
    if (!addon) return
    const current = addon
    addon = undefined
    releaseWebglContext(current)
    if (!disposed) env.onRendererChange('dom')
  }

  const attach = (module: WebglModule) => {
    let next: WebglAddon | undefined
    try {
      next = new module.WebglAddon()
      const created = next
      created.onContextLoss(() => {
        // 上下文丢失后本终端留在 DOM，直到用户改设置或重新打开终端，避免反复重建不稳定的上下文。
        console.warn('[terminal] WebGL context lost, falling back to DOM rendering')
        contextLost = true
        if (addon === created) detach()
      })
      terminal.loadAddon(created)
      addon = created
      // 新画布是空的，立即重绘可见区域，不等下一次输出。
      terminal.refresh(0, terminal.rows - 1)
      env.onRendererChange('webgl')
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
    void loadWebglModule().then((module) => {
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
  autoDecision = undefined
  autoFailed = false
  lastMode = undefined
  webglModule = undefined
}
