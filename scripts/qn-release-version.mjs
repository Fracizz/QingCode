import { pathToFileURL } from 'node:url'

export const minimumReleaseBase = '0.0.3'

// Next 沿用自己的发行版本号。Android 安装号从高于 Rust 的区间开始。
const androidVersionOffset = 200_000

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
  const serial = Number.isNaN(beta) ? 999 : beta
  const code = androidVersionOffset + major * 10_000_000 + minor * 100_000 + patch * 1000 + serial
  if (version.split('-')[0] !== releaseBase(version) ||
    code > 2_100_000_000 || minor > 99 || patch > 99 || beta > 998) {
    throw new Error(`Android 发布版本超出范围：${version}`)
  }
  return code
}

// 发布清单与构建矩阵共用同一组文件名，Beta 不分配集成版 runner。
export function releasePackages(version) {
  const beta = !Number.isNaN(parts(version)[3])
  const desktop = [
    { platform: 'windows-x64', runner: 'windows-2025', name: 'x64', ext: 'exe' },
    { platform: 'linux-x64', runner: 'ubuntu-24.04', name: 'linux-x64', ext: 'tar.gz' },
    { platform: 'macos-arm64', runner: 'macos-26', name: 'macos-arm64', arch: 'arm64', ext: 'dmg' },
    { platform: 'macos-x64', runner: 'macos-15-intel', name: 'macos-x64', arch: 'x64', ext: 'dmg' },
  ]
  const packages = desktop.flatMap(({ name, ext, ...platform }) => {
    const standard = { ...platform, variant: 'standard', suffix: `${name}.${ext}` }
    return beta ? [standard] : [standard, { ...platform, variant: 'offline', suffix: `${name}-offline.${ext}` }]
  })
  return [...packages, { platform: 'android', runner: 'windows-2025', variant: 'standard', suffix: 'android.apk' }]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, version] = process.argv.slice(2)
  if (mode === 'base') process.stdout.write(releaseBase(version))
  else if (mode === 'android') process.stdout.write(String(androidVersionCode(version)))
  else if (mode === 'packages') process.stdout.write(JSON.stringify(releasePackages(version)))
  else throw new Error('用法：node scripts/qn-release-version.mjs <base|android|packages> <version>')
}
