import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { AUTO_INSTALL_PLUGINS, offlinePluginAssetName } from '@qn/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { downloadPluginPackage } from './pluginDownload'

vi.mock(import('../../../../packages/protocol/src/appUpdates'), async (importOriginal) => ({
  ...await importOriginal(),
  giteeReleaseRepository: 'example/qingcode',
}))

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const { version } = AUTO_INSTALL_PLUGINS.ccusage
const pinned = AUTO_INSTALL_PLUGINS.ccusage.binarySha256 as Record<string, string>
const binary = Buffer.from('ccusage binary')

function makePackage(content = binary) {
  const info = { platform: 'linux-x64' as const, version, sha256: sha(content) }
  const archive = gzipSync(JSON.stringify({ format: 1, tool: 'ccusage', info, binary: content.toString('base64'), license: 'MIT' }))
  return { archive, name: offlinePluginAssetName('ccusage', info), info }
}

const registered = pinned['linux-x64']
// 恢复清单里真实登记的哈希，避免用例之间互相影响。
afterEach(() => { if (registered) pinned['linux-x64'] = registered; else delete pinned['linux-x64'] })

type Reply = { status?: number; body?: Uint8Array | string; location?: string }
function fakeFetch(routes: Record<string, Reply | undefined>) {
  return vi.fn(async (url: string) => {
    const key = Object.keys(routes).find((item) => url.startsWith(item) || url.endsWith(item))
    const reply = key ? routes[key] : undefined
    if (!reply) return new Response('missing', { status: 404 })
    if (reply.location) return new Response(null, { status: reply.status ?? 302, headers: { location: reply.location } })
    return new Response(reply.body as BodyInit, { status: reply.status ?? 200 })
  })
}

it('清单没有登记的平台不能自动安装', async () => {
  const fetch = fakeFetch({})
  await expect(downloadPluginPackage('ccusage', 'darwin-arm64', fetch)).rejects.toMatchObject({ code: 'not_found' })
  await expect(downloadPluginPackage('ccusage', null, fetch)).rejects.toMatchObject({ code: 'not_found' })
  expect(fetch).not.toHaveBeenCalled()
})

it('Gitee 失败时回退 GitHub，并要求压缩包与内置清单的哈希都匹配', async () => {
  const pack = makePackage()
  pinned['linux-x64'] = pack.info.sha256
  const checksum = `${sha(pack.archive)}  ${pack.name}\n`
  const routes = fakeFetch({
    'https://gitee.com/': { status: 500, body: 'down' },
    [`github.com/Fracizz/QingCode/releases/download/plugin-ccusage-${version}/${pack.name}.sha256`]: { body: checksum },
    [`github.com/Fracizz/QingCode/releases/download/plugin-ccusage-${version}/${pack.name}`]: { body: pack.archive },
  })
  await expect(downloadPluginPackage('ccusage', 'linux-x64', routes)).resolves.toEqual(pack.archive)
  expect(routes.mock.calls[0]![0]).toContain('gitee.com')
})

it('哈希与应用清单不符、校验文件不符或重定向到未知域名时拒绝', async () => {
  const pack = makePackage()
  const url = (suffix = '') => `github.com/Fracizz/QingCode/releases/download/plugin-ccusage-${version}/${pack.name}${suffix}`
  const checksum = `${sha(pack.archive)}  ${pack.name}\n`

  pinned['linux-x64'] = sha('another binary')
  await expect(downloadPluginPackage('ccusage', 'linux-x64', fakeFetch({
    'https://gitee.com/': { status: 404 }, [url('.sha256')]: { body: checksum }, [url()]: { body: pack.archive },
  }))).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('内置清单') })

  pinned['linux-x64'] = pack.info.sha256
  await expect(downloadPluginPackage('ccusage', 'linux-x64', fakeFetch({
    'https://gitee.com/': { status: 404 }, [url('.sha256')]: { body: `${'0'.repeat(64)}  ${pack.name}\n` }, [url()]: { body: pack.archive },
  }))).rejects.toMatchObject({ message: expect.stringContaining('校验失败') })

  await expect(downloadPluginPackage('ccusage', 'linux-x64', fakeFetch({
    'https://gitee.com/': { status: 404 }, [url('.sha256')]: { body: checksum }, [url()]: { location: 'https://evil.example/pack' },
  }))).rejects.toMatchObject({ message: expect.stringContaining('不受信任') })
})

it('取消后立即停止，不回退到下一个来源', async () => {
  const pack = makePackage()
  pinned['linux-x64'] = pack.info.sha256
  const control = new AbortController()
  const fetch = vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
    control.abort()
    init.signal.throwIfAborted()
    return new Response('unreachable')
  })
  await expect(downloadPluginPackage('ccusage', 'linux-x64', fetch as never, control.signal)).rejects.toMatchObject({ code: 'cancelled' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
