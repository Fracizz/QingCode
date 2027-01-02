import { watch, type FSWatcher } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import type { FsChangedEvt } from '@qn/protocol'
import type { WorkspaceContext } from '../registry'
import { dedupePaths, isPathInside, normalizePathForCompare } from '../paths'
import { MAX_WATCH_PATHS, parseWatchPaths, watchChangedPath } from './logic'

const DEBOUNCE_MS = 200
// Linux 的 fs.watch 不支持 recursive；Windows/macOS 用递归监听项目根减少句柄。
const RECURSIVE_PLATFORMS = new Set(['win32', 'darwin'])

type WatchListener = (event: string, filename: string | Buffer | null) => void

interface CreatedWatcher {
  watcher: FSWatcher
  recursive: boolean
}

interface WatchState {
  watchers: FSWatcher[]
  pending: Map<string, string>
  generation: number
  closed: boolean
  timer?: ReturnType<typeof setTimeout>
}

const states = new WeakMap<WorkspaceContext, WatchState>()

function closeAll(state: WatchState): void {
  if (state.timer !== undefined) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  state.pending.clear()
  for (const watcher of state.watchers.splice(0)) {
    try {
      watcher.close()
    } catch {
      // 已关闭的 watcher 再次 close 无需处理。
    }
  }
}

function stateFor(ctx: WorkspaceContext): WatchState {
  const existing = states.get(ctx)
  if (existing) return existing
  const state: WatchState = { watchers: [], pending: new Map(), generation: 0, closed: false }
  states.set(ctx, state)
  ctx.onClose(() => {
    state.closed = true
    closeAll(state)
  })
  return state
}

/** recursive 不被支持或被系统拒绝时退回单目录监听，至少保留基础刷新能力。 */
function createWatcher(
  target: string,
  wantRecursive: boolean,
  listener: WatchListener,
): CreatedWatcher {
  const plain = { persistent: false }
  if (!wantRecursive) return { watcher: watch(target, plain, listener), recursive: false }
  try {
    return { watcher: watch(target, { ...plain, recursive: true }, listener), recursive: true }
  } catch {
    return { watcher: watch(target, plain, listener), recursive: false }
  }
}

/**
 * 文件改为监听所在目录，按文件名认领事件。直接监听文件在 Linux/macOS 上跟随 inode，
 * 文件被原子替换或删除后重建，就再也收不到变化。返回「目录 → 比较用路径 → 要上报的路径」。
 */
async function filesByDirectory(files: string[]): Promise<Map<string, Map<string, Set<string>>>> {
  const directories = new Map<string, Map<string, Set<string>>>()
  const add = (location: string, target: string): void => {
    const directory = path.dirname(location)
    const entries = directories.get(directory) ?? new Map<string, Set<string>>()
    const key = normalizePathForCompare(path.join(directory, path.basename(location)))
    // 符号链接和它指向的文件可能同时打开，两个路径都要上报。
    entries.set(key, (entries.get(key) ?? new Set()).add(target))
    directories.set(directory, entries)
  }
  // 符号链接的内容变化发生在实际文件所在目录，也要监听。
  const realPaths = await Promise.all(files.map((file) => fsp.realpath(file).catch(() => file)))
  files.forEach((file, index) => {
    add(file, file)
    if (realPaths[index] !== file) add(realPaths[index]!, file)
  })
  return directories
}

/** 每次调用全量替换本连接的监听集合；变化 200ms 去抖后合并推送。 */
export async function fsWatch(
  p: Record<string, unknown>,
  ctx: WorkspaceContext,
): Promise<Record<string, never>> {
  const paths = parseWatchPaths(p)
  const state = stateFor(ctx)
  if (state.closed) return {}
  const generation = ++state.generation
  closeAll(state)

  const unique = dedupePaths(paths)
  if (unique.length > MAX_WATCH_PATHS) {
    ctx.log(`fs.watch 路径数 ${unique.length} 超过上限 ${MAX_WATCH_PATHS}，已截断`) // i18n-ignore: 仅进日志
  }
  const targets = unique.slice(0, MAX_WATCH_PATHS)
  // 并发判类型：500 个路径逐个 await stat 会让 fs.watch 迟迟不返回。
  const dirFlags = await Promise.all(
    targets.map(async (target) => {
      try {
        return (await fsp.stat(target)).isDirectory()
      } catch {
        return null
      }
    }),
  )
  const wantRecursive = RECURSIVE_PLATFORMS.has(process.platform)
  const recursiveRoots: string[] = []
  // 暂不存在的文件也按所在目录监听，创建后即可收到变化。
  const directories = await filesByDirectory(targets.filter((_, index) => dirFlags[index] !== true))
  // 等待文件系统期间，新的替换请求或断连可能已经取消了本次监听。
  if (state.closed || state.generation !== generation) return {}

  const report = (changed: string): void => {
    const key = normalizePathForCompare(changed)
    if (!state.pending.has(key)) state.pending.set(key, changed)
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = undefined
      if (state.pending.size === 0) return
      const changedPaths = [...state.pending.values()]
      state.pending.clear()
      const payload: FsChangedEvt = { paths: changedPaths }
      ctx.emit('fs.changed', payload)
    }, DEBOUNCE_MS)
  }
  const open = (directory: string, recursive: boolean, onChange: (filename: string | Buffer | null) => void): void => {
    try {
      const created = createWatcher(directory, recursive, (_event, filename) => {
        if (state.closed || state.generation !== generation) return
        onChange(filename)
      })
      created.watcher.on('error', () => {
        ctx.log('fs.watch 监听出错，已关闭该监听') // i18n-ignore: 仅进日志
        created.watcher.close()
      })
      state.watchers.push(created.watcher)
      if (created.recursive) recursiveRoots.push(directory)
    } catch (err) {
      ctx.log(`fs.watch 无法监听: ${err instanceof Error ? err.message : String(err)}`) // i18n-ignore: 仅进日志
    }
  }

  // 已被上层递归监听覆盖的路径不必再开一个句柄。
  const covered = (target: string): boolean => recursiveRoots.some((root) => isPathInside(root, target))
  targets.forEach((target, index) => {
    if (dirFlags[index] !== true || covered(target)) return
    open(target, wantRecursive, (filename) => report(watchChangedPath(target, filename, true)))
  })
  for (const [directory, entries] of directories) {
    // 实际文件位于递归根内时，递归监听上报的是实际路径，符号链接仍需单独监听。
    if ([...entries].every(([key, files]) =>
      [...files].every((file) => covered(file) && key === normalizePathForCompare(file)))) continue
    open(directory, false, (filename) => {
      // 系统没有给出文件名时无法判断是哪个文件，全部上报。
      if (filename === null) {
        for (const files of entries.values()) files.forEach(report)
        return
      }
      entries.get(normalizePathForCompare(path.join(directory, String(filename))))?.forEach(report)
    })
  }
  return {}
}
