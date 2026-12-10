import type { TerminalGpuAcceleration } from '../../../../shared/backendApi'

/** 自动模式判定结果；reason 仅用于诊断日志，不展示给用户。 */
export type TerminalWebglAutoDecision = {
  allowWebgl: boolean
  reason:
    | 'non-linux'
    | 'linux-wayland'
    | 'linux-hardware-renderer'
    | 'linux-webgl2-unavailable'
    | 'linux-renderer-unavailable'
    | 'linux-software-renderer'
}

export type WebglRendererProbe = {
  hasWebgl2: boolean
  renderer: string | null
  vendor: string | null
}

// Linux 上的软件光栅或虚拟显卡用 WebGL 反而更慢，且常见字形花屏，自动模式回退 DOM。
const LINUX_SOFTWARE_RENDERER = /\b(swiftshader|llvmpipe|softpipe|software rasterizer|software adapter|basic render|virgl|svga3d)\b/i

export function resolveTerminalGpuAcceleration(value: unknown): TerminalGpuAcceleration {
  return value === 'on' || value === 'off' ? value : 'auto'
}

/**
 * 自动模式只在 Linux 上保守：Windows 与 macOS 的 Chromium 都走 ANGLE/Metal，WebGL 稳定。
 * Linux Wayland 下创建上下文可能卡住输入且不触发可恢复的 context loss，直接用 DOM。
 */
export function terminalWebglAutoDecision(
  platform: string | undefined,
  displayServer: 'wayland' | 'x11' | undefined,
  probe: () => WebglRendererProbe,
): TerminalWebglAutoDecision {
  if (platform !== 'linux') return { allowWebgl: true, reason: 'non-linux' }
  if (displayServer === 'wayland') return { allowWebgl: false, reason: 'linux-wayland' }
  const info = probe()
  if (!info.hasWebgl2) return { allowWebgl: false, reason: 'linux-webgl2-unavailable' }
  if (!info.renderer && !info.vendor) return { allowWebgl: false, reason: 'linux-renderer-unavailable' }
  if (LINUX_SOFTWARE_RENDERER.test(`${info.vendor ?? ''} ${info.renderer ?? ''}`)) {
    return { allowWebgl: false, reason: 'linux-software-renderer' }
  }
  return { allowWebgl: true, reason: 'linux-hardware-renderer' }
}

/** 开：始终尝试 WebGL；关：DOM；自动：按平台判定，且本次设置下已失败过就不再尝试。 */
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
    // 探测完立即释放，避免占用 Chromium 的活动上下文名额。
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return { hasWebgl2: true, renderer: renderer || null, vendor: vendor || null }
  } catch {
    return none
  }
}
