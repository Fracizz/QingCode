import { normalizePath, pathStyle } from './fileLocations'

/** cwd 等于未信任项目根或位于其子目录时都算未信任。 */
export function isPathUntrusted(untrusted: readonly string[], cwd: string | null | undefined): boolean {
  if (!cwd) return false
  const style = pathStyle(cwd)
  const normalize = (path: string) => {
    const value = normalizePath(path, style)
    return style === 'windows' ? value.replaceAll('\\', '/').toLowerCase() : value
  }
  const current = normalize(cwd)
  return untrusted.some((root) => {
    const base = normalize(root)
    return !!base && (current === base || current.startsWith(base.endsWith('/') ? base : base + '/'))
  })
}
