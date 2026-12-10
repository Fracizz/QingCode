import type { AppInfo } from '../shared/backendApi'

type DisplayServerEnv = Readonly<Record<string, string | undefined>>

/**
 * 判定 Linux 图形会话类型：Wayland 下终端自动 GPU 模式回退 DOM，避免 WebGL 上下文卡住输入。
 * 平台与环境变量都作为入参传入，便于单测覆盖不同主机；非 Linux 一律不填。
 */
export function detectDisplayServer(platform: string, env: DisplayServerEnv): AppInfo['displayServer'] {
  if (platform !== 'linux') return undefined
  // XDG_SESSION_TYPE 忽略大小写；WAYLAND_DISPLAY 非空即视为 Wayland 会话，优先于 DISPLAY。
  if (env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || env.WAYLAND_DISPLAY) return 'wayland'
  return env.DISPLAY ? 'x11' : undefined
}
