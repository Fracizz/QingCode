import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { PluginPackages, unpackToolPlugin } from './pluginPackages'

it.each(['rg', 'ccusage'] as const)('%s 独立打包、校验发版附件及纯离线导入往返', async (tool) => {
  const root = await mkdtemp(join(tmpdir(), 'qn-plugin-pack-'))
  try {
    const binary = join(root, 'rg')
    const license = join(root, 'LICENSE')
    await Promise.all([writeFile(binary, 'sample bytes'), writeFile(license, 'fixture license')])
    const output = execFileSync(process.execPath, [
      '--experimental-strip-types', 'scripts/package-rg-plugin.mjs',
      ...(tool === 'ccusage' ? ['--tool', tool] : []),
      '--binary', binary, '--license', license, '--platform', 'linux-x64', '--version', '16.0.0',
      '--release', '0.0.3-beta.7', '--out', root,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\r?\n/)
    const [artifact, checksum] = output as [string, string]
    const archive = await readFile(artifact)
    const hash = createHash('sha256').update(archive).digest('hex')
    expect((await readFile(checksum, 'utf8')).trim().split(/\s+/)[0]).toBe(hash)
    const checkRelease = () => execFileSync(process.execPath, [
      '--experimental-strip-types', 'scripts/upload-release-plugins.mjs', 'next-v0.0.5', '--dir', root, '--check',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    expect(checkRelease()).toContain(basename(artifact))
    const library = new PluginPackages(root)
    const { tool: detected, ...info } = await library.import(artifact)
    expect(detected).toBe(tool)
    expect(info).toMatchObject({ platform: 'linux-x64', version: '16.0.0' })
    expect(await library.list(tool)).toEqual([info])
    expect(await library.read(tool, 'linux-x64')).toEqual({ info, binary: Buffer.from('sample bytes').toString('base64') })

    const tampered = JSON.parse(gunzipSync(archive).toString('utf8'))
    tampered.binary = Buffer.from('changed bytes').toString('base64')
    const tamperedArchive = gzipSync(JSON.stringify(tampered))
    await expect(unpackToolPlugin(tamperedArchive, tool)).rejects.toThrow('SHA-256')
    await writeFile(artifact, tamperedArchive)
    expect(checkRelease).toThrow('插件附件 SHA-256 校验失败')
    const tamperedHash = createHash('sha256').update(tamperedArchive).digest('hex')
    await writeFile(checksum, `${tamperedHash}  ${basename(artifact)}\n`)
    expect(checkRelease).toThrow('插件包内二进制 SHA-256 校验失败')
    const other = tool === 'ccusage' ? 'rg' : 'ccusage'
    await expect(unpackToolPlugin(archive, other)).rejects.toThrow('插件包格式无效')
    expect(await library.list(other)).toEqual([])
    await library.remove(tool, 'linux-x64')
    expect(await library.list(tool)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
