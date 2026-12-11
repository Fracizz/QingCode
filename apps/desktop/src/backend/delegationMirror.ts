import { posix, win32 } from 'node:path'
import type { GitRemoteAddress } from '@qn/protocol'

/**
 * 远端地址归一化，用于判断两台机器上的仓库是不是同一个远端：
 * 去掉协议、用户名、端口和 `.git` 后缀与末尾 `/`，主机名不区分大小写。
 * `git@host:a/b`、`ssh://git@host/a/b`、`https://host/a/b.git` 归一为同一个 `host/a/b`。
 * 本地路径没有主机，不能跨机器比较，返回 undefined。
 */
export function normalizeRemoteUrl(url: string): string | undefined {
  const text = url.trim()
  let host: string
  let path: string
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)(.*)$/i.exec(text)
  if (scheme) {
    // file:// 没有主机部分。
    if (/^file:/i.test(text) || !scheme[1]) return
    host = scheme[1]
    path = scheme[2] ?? ''
  } else {
    // scp 写法 user@host:path；盘符（C:\x）和本地路径不是远端。
    const scp = /^(?:[^@/\\:]+@)?([^@/\\:[\]]+):(?!\/\/)(.*)$/.exec(text)
    if (!scp || /^[a-z]$/i.test(scp[1]!)) return
    host = scp[1]!
    path = scp[2] ?? ''
  }
  host = host.replace(/^[^@]*@/, '').replace(/^\[(.*)\]/, '$1').replace(/:\d*$/, '').toLowerCase()
  path = path.split(/[?#]/, 1)[0]!.replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/g, '')
  return host && path ? `${host}/${path}` : undefined
}

export function remotesMatch(a: readonly GitRemoteAddress[], b: readonly GitRemoteAddress[]): boolean {
  const left = new Set(a.flatMap(({ url }) => normalizeRemoteUrl(url) ?? []))
  return b.some(({ url }) => {
    const key = normalizeRemoteUrl(url)
    return key !== undefined && left.has(key)
  })
}

/** 把源仓库内的子目录（用 / 分隔的相对路径）映射到镜像仓库根下，按镜像所在平台选路径风格。 */
export function mirrorPath(root: string, prefix: string, windows: boolean): string {
  if (!prefix) return root
  return (windows ? win32 : posix).join(root, ...prefix.split('/').filter(Boolean))
}

export type MirrorProject = { name: string; path: string; root: string; windows: boolean; remotes: readonly GitRemoteAddress[] }

/**
 * 在执行方的受信任项目里找与源仓库同一远端的那个，并映射子目录。
 * 映射结果必须仍在该项目目录内，否则（项目只是仓库的某个子目录）不能当镜像。
 */
export function pickMirror(
  source: { remotes: readonly GitRemoteAddress[]; prefix: string },
  projects: readonly MirrorProject[],
  within: (project: MirrorProject, path: string) => boolean,
): { path: string; projectName: string; project: MirrorProject } | undefined {
  for (const project of projects) {
    if (!remotesMatch(source.remotes, project.remotes)) continue
    const path = mirrorPath(project.root, source.prefix, project.windows)
    if (within(project, path)) return { path, projectName: project.name, project }
  }
}
