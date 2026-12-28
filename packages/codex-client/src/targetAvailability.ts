type TargetAvailability = { kind: 'local' | 'ssh' | 'direct'; enabled?: boolean }

export function isTargetDisabled(target: TargetAvailability | undefined): boolean {
  return target?.enabled === false
}
