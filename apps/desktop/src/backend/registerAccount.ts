import { hostname } from 'node:os'
import { AccountService } from './account/service'
import type { AccountHubAccess, AccountPairings, AccountTargets } from './account/core'
import { createNodeHttp } from './account/nodeClient'
import { backendConfig } from './config'
import { RouterError, type BackendRouter } from './router'
import { defaultSecretCipher } from './secretStore'

function textParam(params: unknown, field: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[field]
  if (typeof value !== 'string' || !value) throw new RouterError('invalid_params', '参数无效')
  return value
}

function pathsParam(params: unknown, field: string): string[] {
  const value = (params as Record<string, unknown> | undefined)?.[field]
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item)) throw new RouterError('invalid_params', '参数无效')
  return value as string[]
}

const flag = (params: unknown, field: string): boolean =>
  (params as Record<string, unknown> | undefined)?.[field] === true

// T61：账户互联（account.*）。只面向桌面渲染进程，网页工作台不开放。手机网关只经 mobile.account.enroll 加入。
export function registerAccountMethods(
  router: BackendRouter,
  options: { targets: AccountTargets; hub(): Promise<AccountHubAccess>; pairings: AccountPairings },
): AccountService {
  const service = new AccountService({
    ...options,
    userData: backendConfig.userData,
    cipher: defaultSecretCipher(),
    router,
    http: createNodeHttp(),
    hostname,
    now: Date.now,
  })
  router.register('account.status', (params) => {
    if (flag(params, 'live')) service.watch()
    return service.status()
  })
  router.register('account.create', (params) => service.create(flag(params, 'autostart')))
  router.register('account.autoCreate', (params) => service.autoCreate(flag(params, 'autostart')))
  router.register('account.join', (params) => service.join(textParam(params, 'code'), flag(params, 'autostart')))
  router.register('account.requestJoin', () => service.requestJoin())
  router.register('account.confirmJoin', (params) => service.confirmJoin(flag(params, 'autostart')))
  router.register('account.cancelJoin', () => service.cancelJoin())
  router.register('account.answerJoin', (params) => service.answerJoin(textParam(params, 'id'), flag(params, 'allow')))
  router.register('account.leave', () => service.leave())
  router.register('account.recoveryCode', () => service.recoveryCode())
  router.register('account.invite', (params) => service.invite(flag(params, 'renew')))
  router.register('account.addMachine', (params) => service.addMachine(textParam(params, 'targetId'), flag(params, 'autostart')))
  router.register('account.removeMember', (params) => service.removeMember(textParam(params, 'memberId')))
  router.register('account.rename', (params) => service.rename(textParam(params, 'memberId'), textParam(params, 'name')))
  router.register('account.chooseProjects', (params) => service.chooseProjects(textParam(params, 'memberId'), {
    add: pathsParam(params, 'add'),
    forget: pathsParam(params, 'forget'),
    syncAll: flag(params, 'syncAll'),
  }))
  router.register('account.setAutostart', (params) => service.setAutostart(textParam(params, 'targetId'), flag(params, 'enabled')))
  service.start()
  return service
}
