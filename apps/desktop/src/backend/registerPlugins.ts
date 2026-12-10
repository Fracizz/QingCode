import { extname, isAbsolute } from 'node:path'
import { isOfflinePluginTool, isRgPluginPlatform, parseRgPluginInfo, type OfflinePluginTool, type RgPluginStatus } from '@qn/protocol'
import { downloadPluginPackage } from './pluginDownload'
import { PluginPackages } from './pluginPackages'
import { RouterError, type BackendRouter } from './router'
import type { TargetManager } from './targets'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object'
  ? value as Record<string, unknown>
  : {}

function targetId(params: unknown): string {
  const { id } = record(params)
  if (typeof id !== 'string' || !id) throw new RouterError('invalid_params', '目标 id 无效')
  return id
}

function pluginTool(params: unknown): OfflinePluginTool {
  const { tool = 'rg' } = record(params)
  if (!isOfflinePluginTool(tool)) throw new RouterError('invalid_params', '插件包格式无效')
  return tool
}

export function registerPluginMethods(
  router: BackendRouter, manager: TargetManager, userData: string, download = downloadPluginPackage,
): void {
  const packages = new PluginPackages(userData)
  router.register('plugins.list', () => packages.list('rg'))
  router.register('plugins.ccusageList', () => packages.list('ccusage'))
  router.register('plugins.import', (params) => {
    const { path } = record(params)
    if (typeof path !== 'string' || !isAbsolute(path) || extname(path).toLowerCase() !== '.qnplugin') {
      throw new RouterError('invalid_params', '请选择 .qnplugin 文件')
    }
    return packages.import(path)
  })
  router.register('plugins.forget', (params) => {
    const { platform } = record(params)
    if (!isRgPluginPlatform(platform)) throw new RouterError('invalid_params', '插件包格式无效')
    return packages.remove(pluginTool(params), platform)
  })
  router.register('plugins.status', async (params) => {
    try {
      return await manager.request(targetId(params), `plugins.${pluginTool(params)}Status`) as RgPluginStatus
    } catch (error) {
      if (error instanceof RouterError && error.code === 'method') {
        throw new RouterError('method', '请先更新目标 Server 再管理插件')
      }
      throw error
    }
  })
  router.register('plugins.install', async (params) => {
    const id = targetId(params)
    const tool = pluginTool(params)
    const requested = parseRgPluginInfo(record(params).info)
    if (!requested) throw new RouterError('invalid_params', '插件包格式无效')
    const pack = await packages.read(tool, requested.platform)
    if (pack.info.sha256 !== requested.sha256 || pack.info.platform !== requested.platform || pack.info.version !== requested.version) {
      throw new RouterError('conflict', '离线插件包已更改，请刷新后再安装')
    }
    return await manager.manageToolPlugin(id, `plugins.${tool}Install`, pack) as RgPluginStatus
  })
  // 一键安装：按目标平台下载应用清单登记的 ccusage 包，校验后沿用手动安装的同一条链路。
  // 每个目标同时只允许一次；下载阶段可取消，开始写入目标后由 daemon 自检并原子切换，不再中断。
  const installs = new Map<string, { control: AbortController; committed: boolean }>()
  router.register('plugins.installCcusage', async (params) => {
    const id = targetId(params)
    if (installs.has(id)) throw new RouterError('busy', '正在安装 ccusage')
    const job = { control: new AbortController(), committed: false }
    installs.set(id, job)
    try {
      const status = await manager.request(id, 'plugins.ccusageStatus') as RgPluginStatus
      const pack = await packages.save(await download('ccusage', status.platform, undefined, job.control.signal))
      if (job.control.signal.aborted) throw new RouterError('cancelled', '已取消安装')
      job.committed = true
      return await manager.manageToolPlugin(id, 'plugins.ccusageInstall', await packages.read('ccusage', pack.platform)) as RgPluginStatus
    } finally {
      installs.delete(id)
    }
  })
  router.register('plugins.cancelInstall', (params) => {
    const job = installs.get(targetId(params))
    if (!job || job.committed) return { cancelled: false }
    job.control.abort()
    return { cancelled: true }
  })
  router.register('plugins.remove', async (params) =>
    await manager.manageToolPlugin(targetId(params), `plugins.${pluginTool(params)}Remove`) as RgPluginStatus)
}
