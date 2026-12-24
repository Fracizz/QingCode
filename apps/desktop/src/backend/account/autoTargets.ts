// 账户里没有现成连接的节点自动成为直连目标；撤销、离开账户或认出是同一台机器后移除。
import { isDeepStrictEqual } from 'node:util'
import type { AccountMember } from '@qn/protocol'
import type { DirectTarget, Target } from '../../shared/backendApi'
import { withTargetMutation } from '../targetStore'
import type { AccountCore } from './core'

export const autoTargetId = (memberId: string): string => `node-${memberId}`

const isAuto = (target: Target): target is DirectTarget => target.kind === 'direct' && target.node !== undefined

/** 节点与直连监听共用证书，指纹相同就是同一台机器。 */
export function fingerprintOf(target: Target): string | undefined {
  if (target.kind === 'direct') return target.node ? undefined : target.fingerprint
  return target.kind === 'ssh' ? target.direct?.fingerprint : undefined
}

export function desiredNodes(
  nodes: readonly AccountMember[],
  input: { targets: readonly Target[]; mapping: Record<string, string>; localNodeId?: string; desktopId: string },
): AccountMember[] {
  const existing = new Set(input.targets.map((target) => target.id))
  const known = new Set(Object.entries(input.mapping).filter(([id]) => existing.has(id)).map(([, memberId]) => memberId))
  const fingerprints = new Set(input.targets.map(fingerprintOf))
  return nodes.filter((member) => member.kind === 'node' && member.id !== input.localNodeId &&
    member.desktopId !== input.desktopId && !known.has(member.id) &&
    !fingerprints.has(member.fingerprint) && member.fingerprint !== undefined && member.routes?.[0] !== undefined)
}

export async function reconcileAutoTargets(core: AccountCore): Promise<void> {
  const account = await core.current()
  const targets = await core.targets()
  const desired = new Map((account ? desiredNodes(account.roster.members, {
    targets: targets.filter((target) => !isAuto(target)),
    mapping: account.state.targets,
    localNodeId: account.state.localNodeId,
    desktopId: account.keys.member.id,
  }) : []).map((member) => [autoTargetId(member.id), member]))

  for (const target of targets) {
    // 走统一的删除流程，项目、令牌和会话一起清掉。
    if (isAuto(target) && !desired.has(target.id)) await core.deps.router.invoke('targets.remove', { id: target.id })
  }
  if (!account || desired.size === 0) return
  await withTargetMutation(core.deps.userData, async (current, write) => {
    let changed = false
    const list = [...current]
    for (const [id, member] of desired) {
      const at = list.findIndex((target) => target.id === id)
      const previous = list[at]
      const route = member.routes![0]!
      const lan = (previous?.kind === 'direct' ? previous.node?.lan : undefined) ?? account.state.nodes[member.id]?.lan
      const saved = previous?.kind === 'direct' ? previous : undefined
      // 名称跟随名单，用户在本机单独改过的保留。
      const custom = saved && saved.name !== (saved.node?.name ?? member.name)
      const next: DirectTarget = {
        ...(saved ?? { id, kind: 'direct' as const }),
        name: custom ? saved.name : member.name,
        host: route.host, port: route.port, fingerprint: member.fingerprint!,
        node: { memberId: member.id, name: member.name, ...(lan?.length ? { lan } : {}) },
      }
      if (isDeepStrictEqual(previous, next)) continue
      changed = true
      if (at >= 0) {
        list[at] = next
        core.deps.targets.updateTarget(next)
      } else list.push(next)
    }
    if (changed) await write(list)
  })
}
