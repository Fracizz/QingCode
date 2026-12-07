// Server 版本形如 `0.0.6-beta.2+ecee98f188f6`：`+` 后是构建哈希，只用于区分同一发行号的不同构建。
// 纯逻辑，供 daemon、ensure 与桌面 backend 共用。

interface ParsedVersion {
  core: [number, number, number]
  pre: string[]
}

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parse(version: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(version.trim())
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  }
}

function comparePre(a: string[], b: string[]): number {
  // 按 SemVer：无预发布标识的版本更新。
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i]!
    const right = b[i]!
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right)
      if (diff !== 0) return Math.sign(diff)
    } else if (leftNum !== rightNum) {
      return leftNum ? -1 : 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return Math.sign(a.length - b.length)
}

/** 比较发行版本（忽略构建哈希）。任一方无法解析时返回 null。 */
export function compareReleaseVersions(a: string, b: string): number | null {
  const left = parse(a)
  const right = parse(b)
  if (!left || !right) return null
  for (let i = 0; i < 3; i++) {
    const diff = left.core[i]! - right.core[i]!
    if (diff !== 0) return Math.sign(diff)
  }
  return comparePre(left.pre, right.pre)
}

/** Server 构建标识：版本号加构建时间（毫秒时间戳，旧构建没有）。 */
export interface BuildInfo {
  version: string
  builtAt?: number
}

/**
 * keep：保持运行中的版本；upgrade：携带的版本更新；
 * unordered：同一发行号的不同构建但缺少构建时间，或版本号无法解析，分不出先后。
 */
export type ReplaceDecision = 'keep' | 'upgrade' | 'unordered'

const hasTime = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value)

/** 只升不降：多台电脑版本不同时，各自降级会让目标机 daemon 来回重启。 */
export function replaceDecision(running: BuildInfo, bundled: BuildInfo): ReplaceDecision {
  if (running.version === bundled.version) return 'keep'
  const order = compareReleaseVersions(running.version, bundled.version)
  if (order === null) return 'unordered'
  if (order !== 0) return order < 0 ? 'upgrade' : 'keep'
  // 构建哈希没有先后，同一发行号的不同构建按构建时间比较。
  if (hasTime(running.builtAt) && hasTime(bundled.builtAt) && running.builtAt !== bundled.builtAt) {
    return bundled.builtAt > running.builtAt ? 'upgrade' : 'keep'
  }
  return 'unordered'
}

/** 运行中的 Server 是否可能需要替换；分不出先后的情况由调用方决定是否冷却。 */
export function serverNeedsReplace(running: BuildInfo, bundled: BuildInfo): boolean {
  return replaceDecision(running, bundled) !== 'keep'
}

/** 请求方是否确定旧于当前 Server，用于拒绝降级替换。分不出先后时不拒绝。 */
export function isOlderBuild(candidate: BuildInfo, current: BuildInfo): boolean {
  return candidate.version !== current.version && replaceDecision(current, candidate) === 'keep'
}
