import { pathToFileURL } from 'node:url'

// Rust 最后一个正式版为 0.1.23。过渡版本必须可直接覆盖该版本。
export const minimumReleaseBase = '0.2.0'

function parts(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?$/.exec(version)
  if (!match) throw new Error(`无效的 QingCode 发布版本：${version}`)
  return match.slice(1).map(Number)
}

export function releaseBase(version) {
  const [major, minor, patch] = parts(version)
  const [minMajor, minMinor, minPatch] = parts(minimumReleaseBase)
  if (major < minMajor || (major === minMajor &&
    (minor < minMinor || (minor === minMinor && patch < minPatch)))) return minimumReleaseBase
  return `${major}.${minor}.${patch}`
}

export function androidVersionCode(version) {
  const [major, minor, patch, beta] = parts(version)
  if (version.split('-')[0] !== releaseBase(version) ||
    major > 209 || minor > 99 || patch > 99 || beta > 998) {
    throw new Error(`Android 发布版本超出范围：${version}`)
  }
  // 延续 Rust APK 的主版本权重，正式版排在同号的所有测试版之后。
  return major * 10_000_000 + minor * 100_000 + patch * 1000 + (Number.isNaN(beta) ? 999 : beta)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, version] = process.argv.slice(2)
  if (mode === 'base') process.stdout.write(releaseBase(version))
  else if (mode === 'android') process.stdout.write(String(androidVersionCode(version)))
  else throw new Error('用法：node scripts/qn-release-version.mjs <base|android> <version>')
}
