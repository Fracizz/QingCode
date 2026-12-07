type TargetAvailability = { kind: 'local' } | { kind: 'ssh' | 'direct'; enabled?: boolean }

export function isTargetDisabled(target: TargetAvailability | undefined): boolean {
  return target !== undefined && target.kind !== 'local' && target.enabled === false
}
