import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { PluginPackages } from './pluginPackages'

// 最小 ustar 归档，覆盖上游 tar.gz 的解包路径。
function tar(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write('0000644\0', 100)
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('0', 156)
    header.write('ustar\0', 257)
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

// 最小 deflate zip 归档，覆盖 Windows 上游 zip 的解包路径。
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const packed = deflateRawSync(data)
    const fileName = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(fileName.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(fileName.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, fileName, packed)
    centrals.push(central, fileName)
    offset += local.length + fileName.length + packed.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

const hash = (bytes: Buffer, algorithm = 'sha256', encoding: 'hex' | 'base64' = 'hex') =>
  createHash(algorithm).update(bytes).digest(encoding)

it('批量制作 rg 与 ccusage 插件，重复执行复用本地产物并拒绝摘要不符的上游归档', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-release-plugins-'))
  try {
    const rgLinux = tar({
      'ripgrep-16.0.0-x86_64-unknown-linux-musl/rg': 'linux rg',
      'ripgrep-16.0.0-x86_64-unknown-linux-musl/LICENSE-MIT': 'MIT text',
      'ripgrep-16.0.0-x86_64-unknown-linux-musl/UNLICENSE': 'Unlicense text',
      'ripgrep-16.0.0-x86_64-unknown-linux-musl/doc/rg': 'not the binary',
    })
    const rgWindows = zip({
      'ripgrep-16.0.0-x86_64-pc-windows-msvc/rg.exe': 'windows rg',
      'ripgrep-16.0.0-x86_64-pc-windows-msvc/LICENSE-MIT': 'MIT text',
      'ripgrep-16.0.0-x86_64-pc-windows-msvc/UNLICENSE': 'Unlicense text',
    })
    const ccusage = tar({ 'package/bin/ccusage': 'linux ccusage', 'package/LICENSE': 'ccusage MIT' })
    const files = { rgLinux, rgWindows, ccusage }
    for (const [name, bytes] of Object.entries(files)) await writeFile(join(root, name), bytes)
    const url = (name: string) => pathToFileURL(join(root, name)).href
    const manifest = (rgLinuxHash: string) => ({
      rg: { version: '16.0.0', verified: [], sources: {
        'linux-x64': { url: url('rgLinux'), sha256: rgLinuxHash, format: 'tar.gz' },
        'win32-x64': { url: url('rgWindows'), sha256: hash(rgWindows), format: 'zip' },
      } },
      ccusage: { version: '20.1.2', verified: [], sources: {
        'linux-x64': { url: url('ccusage'), integrity: `sha512-${hash(ccusage, 'sha512', 'base64')}`, format: 'tgz' },
      } },
    })
    const sources = join(root, 'sources.json')
    const output = join(root, 'out')
    const run = (...platforms: string[]) => execFileSync(process.execPath, [
      '--experimental-strip-types', 'scripts/release-plugins.mjs', '--offline', '--sources', sources, '--root', output,
      ...platforms.flatMap((platform) => ['--platform', platform]),
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

    await writeFile(sources, JSON.stringify({ rg: manifest(hash(rgLinux)).rg }))
    expect(run('linux-x64', 'win32-x64')).toMatch(/制作 QingCode-Next-plugin-rg-16\.0\.0-linux-x64[\s\S]*制作 .*win32-x64/)
    expect(run('linux-x64', 'win32-x64')).toMatch(/复用本地 .*linux-x64[\s\S]*复用本地 .*win32-x64/)
    await writeFile(sources, JSON.stringify({ ccusage: manifest(hash(rgLinux)).ccusage }))
    expect(run('linux-x64')).toContain('制作 QingCode-Next-plugin-ccusage-20.1.2-linux-x64.qnplugin')

    const library = new PluginPackages(join(root, 'library'))
    for (const [tool, directory, platform, binary] of [
      ['rg', 'rg-16.0.0', 'linux-x64', 'linux rg'],
      ['rg', 'rg-16.0.0', 'win32-x64', 'windows rg'],
      ['ccusage', 'ccusage-20.1.2', 'linux-x64', 'linux ccusage'],
    ] as const) {
      const imported = await library.import(join(output, directory, `QingCode-Next-plugin-${tool}-${directory.split('-')[1]}-${platform}.qnplugin`))
      expect(imported).toMatchObject({ tool, platform })
      expect((await library.read(tool, platform))?.binary).toBe(Buffer.from(binary).toString('base64'))
    }
    expect(execFileSync(process.execPath, [
      '--experimental-strip-types', 'scripts/release-plugins.mjs', '--check', '--dir', join(output, 'rg-16.0.0'),
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toContain('本地校验通过')

    await rm(join(output, 'rg-16.0.0'), { recursive: true })
    await writeFile(sources, JSON.stringify({ rg: manifest('0'.repeat(64)).rg }))
    expect(() => run('linux-x64')).toThrow('SHA-256 与清单固定值不符')
    expect(await readdir(join(output, 'rg-16.0.0')).catch(() => [])).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
