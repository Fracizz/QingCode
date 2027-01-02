import { createHash } from 'node:crypto'
import path from 'node:path'
import { imageDataUrl, isHtmlPath, isRasterImagePath, normalizePath, pathStyle, sandboxImagePath, sandboxRelativePath, SANDBOX_DOWNLOAD_ID, SANDBOX_IMAGE_ROOT } from '@qn/codex-client'
import type { MobileFileMethod } from '@qn/protocol'
import { RouterError } from '../router'
import { mobileThumbnail } from './imageThumbnail'
import { legacyProjectPreview } from './legacyProjectPreview'

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Android 的 HTTP 响应上限为 8 MiB，需为 base64 和 JSON 留出空间。
const MOBILE_IMAGE_BYTES = 5 * 1024 * 1024

export async function mobileSandboxImage(
  invoke: (method: string, params: unknown) => Promise<unknown>,
  raw: unknown,
): Promise<string | { thumbnail: string | null }> {
  const file = isRecord(raw) && typeof raw.path === 'string' ? raw.path : undefined
  if (!isRecord(raw) || typeof raw.targetId !== 'string' || !raw.targetId || (file === undefined && typeof raw.url !== 'string')) {
    throw new RouterError('invalid_params', '图片预览缺少目标或地址')
  }
  const path = file ?? sandboxImagePath(String(raw.url))
  if (!path) throw new RouterError('forbidden', '仅支持沙箱目录中的图片预览')
  if (!isRasterImagePath(path)) throw new RouterError('forbidden', '仅支持预览图片文件')
  // Agent 查看过的图片按路径读取，范围与手机打开文件相同：已添加的项目、沙箱目录和系统临时目录。
  const result = file === undefined ? await invoke('server.req', {
    targetId: raw.targetId, method: 'fs.project.preview',
    params: { root: SANDBOX_IMAGE_ROOT, path, encoding: 'base64', length: MOBILE_IMAGE_BYTES },
  }) : await mobileProjectPreview(invoke, { targetId: raw.targetId, params: { path, encoding: 'base64', length: MOBILE_IMAGE_BYTES } })
  if (isRecord(result) && result.truncated === true) throw new RouterError('too_large', '图片超过手机预览上限')
  if (!isRecord(result) || result.encoding !== 'base64' || result.truncated !== false ||
      typeof result.content !== 'string' || !result.content) {
    throw new RouterError('protocol', '目标机返回的图片内容无效')
  }
  // 小图直接复用原图，既保留透明度和动图，也省去点开时的第二次请求。
  if (raw.thumbnail === true && result.content.length > 64 * 1024) {
    return { thumbnail: await mobileThumbnail(result.content) }
  }
  return imageDataUrl(result.content, path)
}

export async function mobileProject(
  invoke: (method: string, params: unknown) => Promise<unknown>,
  raw: unknown,
): Promise<{ id: string; targetId: string; root: string; params: RecordValue }> {
  if (!isRecord(raw) || typeof raw.projectId !== 'string' || !raw.projectId ||
    typeof raw.targetId !== 'string' || !raw.targetId) {
    throw new RouterError('invalid_params', '缺少项目或目标')
  }
  const targets = await invoke('projects.list', { targetId: raw.targetId })
  const project = Array.isArray(targets) && targets.find((candidate) =>
    isRecord(candidate) && candidate.id === raw.projectId && candidate.targetId === raw.targetId)
  if (!project || typeof project.path !== 'string' || !project.path) {
    throw new RouterError('not_found', '电脑上找不到该项目，请刷新项目列表')
  }
  return { id: raw.projectId, targetId: raw.targetId, root: project.path, params: raw }
}

export async function mobileProjectFiles(
  invoke: (method: string, params: unknown) => Promise<unknown>,
  method: MobileFileMethod,
  raw: unknown,
  deviceId?: string,
): Promise<unknown> {
  // 沙箱复用下载分块与版本校验，但绝不将其注册成可供其他项目操作使用的目录。
  if (isRecord(raw) && raw.projectId === SANDBOX_DOWNLOAD_ID) {
    if (method !== 'mobile.files.read' || typeof raw.targetId !== 'string' || !raw.targetId ||
        typeof raw.path !== 'string' || !sandboxRelativePath(SANDBOX_IMAGE_ROOT + '/' + raw.path)) {
      throw new RouterError('forbidden', '无法访问此路径')
    }
    return invoke('server.req', {
      targetId: raw.targetId, method: 'fs.project.read',
      params: { root: SANDBOX_IMAGE_ROOT, path: raw.path, offset: raw.offset, length: raw.length, version: raw.version },
    })
  }
  const { id, root, targetId, params } = await mobileProject(invoke, raw)
  const cancel = method === 'mobile.files.searchCancel'
  let searchId: string | undefined
  if (cancel || (method === 'mobile.files.search' && params.searchId !== undefined)) {
    if (!deviceId || typeof params.searchId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(params.searchId)) {
      throw new RouterError('invalid_params', 'searchId 无效')
    }
    // 同一个目标连接由手机和桌面共用，取消只能影响发起设备自己的项目搜索。
    searchId = createHash('sha256').update(JSON.stringify([deviceId, targetId, id, params.searchId])).digest('hex')
  }
  if (cancel) return invoke('server.req', { targetId, method: 'fs.project.searchCancel', params: { searchId } })
  const read = method === 'mobile.files.read'
  const list = method === 'mobile.files.list'
  const serverMethod = read ? 'fs.project.read' : list ? 'fs.project.list' : 'fs.project.search'
  const path = params.path ?? ''
  const query = read || list ? undefined : params.query ?? ''
  return invoke('server.req', {
    targetId,
    method: serverMethod,
    params: {
      root,
      path,
      ...(read ? { offset: params.offset, length: params.length, version: params.version } : { hidden: params.hidden === true }),
      ...(query !== undefined ? { query, limit: params.limit } : {}),
      ...(searchId ? { searchId } : {}),
    },
  })
}

/** 找到包含该路径的项目，多个项目嵌套时取最近的一个。 */
function projectScope(projects: unknown, targetId: string, requested: string): { root: string; path: string } | undefined {
  let scope: { root: string; path: string } | undefined
  if (!Array.isArray(projects)) return scope
  for (const project of projects) {
    if (!isRecord(project) || project.targetId !== targetId || typeof project.path !== 'string') continue
    // 在桌面上用目标路径的语义比对。目标机仍用真实路径检查链接和凭据文件。
    const style = /^[A-Za-z]:$/.test(project.path) ? 'windows' : pathStyle(project.path)
    if (style !== pathStyle(requested) || project.path.includes('\0')) continue
    const paths = style === 'windows' ? path.win32 : path.posix
    const root = style === 'windows' ? normalizePath(project.path, style) : project.path
    const absolute = style === 'windows' ? normalizePath(requested, style) : requested
    if (!paths.isAbsolute(root) || !paths.isAbsolute(absolute)) continue
    const relative = paths.relative(root, absolute)
    if (!relative || relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) continue
    if (!scope || relative.length < scope.path.length) scope = { root, path: relative.split(paths.sep).join('/') }
  }
  return scope
}

/**
 * 技能多在用户目录里，不属于任何项目。只放行技能目录中的说明文件，并以其所在目录为根，
 * 目标机照常检查链接和凭据文件，同目录的其他内容仍不可读。
 */
function skillScope(requested: string): { root: string; path: string } | undefined {
  const windows = pathStyle(requested) === 'windows'
  const paths = windows ? path.win32 : path.posix
  const absolute = paths.normalize(requested)
  if (!paths.isAbsolute(absolute)) return
  const parts = (windows ? absolute.toLowerCase() : absolute).split(paths.sep)
  const file = parts.pop()!
  const skill = file.toLowerCase() === 'skill.md' && parts.includes('skills')
  // Claude 的斜杠命令和 pi 的单文件技能也在技能列表里，文件名不固定，限定在 Agent 自己的目录下。
  const agentDir = parts.findIndex((part) => /^\.(?:claude|codex|agents|pi)$/.test(part))
  const command = file.endsWith('.md') && agentDir >= 0 &&
    parts.slice(agentDir + 1).some((part) => part === 'skills' || part === 'commands')
  if (!skill && !command) return
  return { root: paths.dirname(absolute), path: paths.basename(absolute) }
}

export async function mobileProjectPreview(
  invoke: (method: string, params: unknown) => Promise<unknown>,
  raw: RecordValue,
): Promise<unknown> {
  const { targetId, params } = raw
  if (typeof targetId !== 'string' || !targetId || !isRecord(params) ||
      typeof params.path !== 'string' || !params.path || params.path.includes('\0')) {
    throw new RouterError('invalid_params', '文件预览缺少目标或路径')
  }
  const requested = params.path
  if (requested.startsWith(SANDBOX_IMAGE_ROOT + '/')) {
    const relative = sandboxRelativePath(requested)
    if (!relative) throw new RouterError('forbidden', '无法访问此路径')
    const result = await invoke('server.req', {
      targetId, method: 'fs.project.preview',
      params: { root: SANDBOX_IMAGE_ROOT, path: relative, offset: params.offset, length: params.length, encoding: params.encoding, reply: params.reply },
    })
    return isRecord(result) ? { ...result, path: requested } : result
  }
  const projects = await invoke('projects.list', { targetId })
  const project = projectScope(projects, targetId, requested)
  const scope = project ?? (params.encoding === 'base64' ? undefined : skillScope(requested))
  const request = (method: string, params: RecordValue) => invoke('server.req', { targetId, method, params })
  if (!scope) {
    if (/\.css$/i.test(requested) && params.encoding === 'utf8' && typeof params.htmlPath === 'string' &&
        isHtmlPath(params.htmlPath) && params.offset === undefined) {
      const result = await request('fs.temp.stylePreview', { path: requested, htmlPath: params.htmlPath })
      return isRecord(result) ? { ...result, path: requested } : result
    }
    const html = isHtmlPath(requested) && (params.encoding === undefined || params.encoding === 'utf8')
    // 手机的看图页本来就用 base64 请求整张图，旧客户端也能通过这条路径打开。
    const image = params.encoding === 'base64' && (params.offset === undefined || params.offset === 0) &&
      /\.(?:png|jpe?g|gif|webp)$/i.test(requested)
    if (!html && !image) {
      throw new RouterError('forbidden', '手机只能预览已添加项目中的文件')
    }
    try {
      const result = html
        ? await request('fs.temp.htmlPreview', { path: requested, offset: params.offset, length: params.length, reply: params.reply })
        : await request('fs.temp.imagePreview', { path: requested })
      return isRecord(result) ? { ...result, path: requested } : result
    } catch (error) {
      if (!(error instanceof RouterError) || error.code !== 'method') throw error
      throw new RouterError('preview_unsupported', html
        ? '目标机的服务版本不支持临时 HTML 预览，请在电脑上重新连接目标主机'
        : '目标机的服务版本不支持临时图片预览，请在电脑上重新连接目标主机')
    }
  }
  const preview = async (scope: { root: string; path: string }, file: string): Promise<unknown> => {
    try {
      const result = await request('fs.project.preview', {
        ...scope, offset: params.offset, length: params.length, encoding: params.encoding, reply: params.reply,
      })
      // 保留旧客户端用于显示、复制和续读的目标路径。
      return isRecord(result) ? { ...result, path: file } : result
    } catch (error) {
      if (!(error instanceof RouterError) || error.code !== 'method') throw error
      return legacyProjectPreview(request, scope, file, params, pathStyle(file) === 'windows')
    }
  }
  try {
    return await preview(scope, requested)
  } catch (error) {
    // 旧客户端不会更新显示路径，只有声明支持的客户端才到其他工作区查找。
    if (!project || params.searchWorktrees !== true || !(error instanceof RouterError) || error.code !== 'not_found') throw error
    const located = await request('git.worktree.locate', { path: requested }).catch(() => null)
    if (!isRecord(located) || typeof located.path !== 'string') throw error
    const other = projectScope(projects, targetId, located.path)
    // 手机的读取范围仍限于已添加的项目。
    if (!other) throw new RouterError('forbidden', `文件在同一仓库的另一个工作区，请先在电脑上将该目录添加为项目：${String(located.root)}`)
    return preview(other, located.path)
  }
}
