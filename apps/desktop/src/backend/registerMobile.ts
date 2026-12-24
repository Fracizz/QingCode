import { backendConfig } from './config'
import type { HubService } from './mobile/hubService'
import { MobileService } from './mobile/service'
import { encodePairQr } from './mobile/pairQr'
import { RouterError, type BackendRouter } from './router'
import { defaultSecretCipher } from './secretStore'
import { createWorkbenchSession } from './workbench/session'

let service: MobileService | null = null
let startup: Promise<void> = Promise.resolve()

// T9：手机网关（mobile.* 设置/设备/连接信息，HTTPS 网关生命周期）。
export function registerMobileMethods(router: BackendRouter): { hub(): Promise<HubService> } {
  const previous = service
  const ready = startup.then(async () => {
    if (previous) await previous.dispose().catch(() => undefined)
  })
  const current = new MobileService({
    userData: backendConfig.userData,
    router,
    cipher: defaultSecretCipher(),
    version: backendConfig.appVersion,
    webRoot: backendConfig.mobileWebRoot,
    ...(backendConfig.workbenchRoot ? {
      workbench: { root: backendConfig.workbenchRoot, createSession: () => createWorkbenchSession(router) },
    } : {}),
  })
  service = current

  router.register('mobile.getSettings', () => current.getSettings())
  router.register('mobile.saveSettings', (params) => current.saveSettings(params ?? {}))
  router.register('mobile.connectionInfo', (params) => {
    const address = typeof params?.address === 'string' ? params.address.trim() : ''
    if (!address) throw new RouterError('invalid_params', '请选择连接地址')
    return current.connectionInfo({ address })
  })
  router.register('mobile.pairQr', async (params) => {
    const address = typeof params?.address === 'string' ? params.address.trim() : ''
    if (!address) throw new RouterError('invalid_params', '请选择连接地址')
    const info = await current.connectionInfo({ address })
    return { rows: encodePairQr(info.link) }
  })
  router.register('mobile.webQr', async (params) => {
    const link = params?.link
    const settings = await current.getSettings()
    const external = settings.running && settings.webOrigin ? `${settings.webOrigin}/web/` : undefined
    if (!link || (link !== external && !settings.webHttpAddresses?.includes(link))) {
      throw new RouterError('invalid_params', '请选择已启用的手机网页地址')
    }
    return { rows: encodePairQr(link) }
  })
  router.register('mobile.devices', () => current.devices())
  router.register('mobile.revokeDevice', (params) => {
    const id = typeof params?.id === 'string' ? params.id.trim() : ''
    if (!id) throw new RouterError('invalid_params', '设备 id 无效')
    return current.revokeDevice({ id })
  })
  router.register('mobile.setDeviceWorkbench', (params) => current.setDeviceWorkbench(params))
  router.register('mobile.regenerateCert', () => current.regenerateCert())

  const currentStartup = ready.then(() => current.start()).catch(() => undefined)
  startup = currentStartup
  router.register('mobile.hubStatus', () => currentStartup.then(() => ({ ...current.hub.status(), web: current.hubWeb() ?? undefined })))
  router.register('mobile.hubLogin', (params) => currentStartup.then(() => current.hub.login(params?.code)))
  router.register('mobile.hubDevices', () => currentStartup.then(() => current.hub.devices()))
  router.register('mobile.hubSetEnabled', (params) => currentStartup.then(() => current.hub.setEnabled(params?.enabled)))
  router.register('mobile.hubRevoke', (params) => currentStartup.then(() => current.hub.revoke(params?.id)))
  router.register('mobile.hubLogout', () => currentStartup.then(() => current.hub.logout()))
  router.register('mobile.hubPairingInfo', () => currentStartup.then(() => current.getHubPairingInfo()))
  // 账户互联沿用同一份 Hub 登录，登录信息读完后才可用。
  return { hub: () => currentStartup.then(() => current.hub) }
}
