import { createHash, createPublicKey, verify } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(here, '../../apps/desktop')
const minNode = 18

// 构建 ID 取产物内容哈希：先用占位符构建，再按内容哈希回填，同一份源码的构建 ID 不变。
const BUILD_ID_PLACEHOLDER = 'QN_BUILD_ID_PLACEHOLDER'
// 构建时间在算完哈希后回填，不影响构建 ID；设置 SOURCE_DATE_EPOCH（秒）可得到逐字节一致的产物。
const BUILT_AT_PLACEHOLDER = 'QN_BUILT_AT_PLACEHOLDER'

function buildTime() {
  const epoch = Number(process.env.SOURCE_DATE_EPOCH)
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch * 1000 : Date.now()
}

// 节点网关复用的手机网关按 Vite 的 `?raw` 引入样式文本，这里按同样语义打包。
const rawText = {
  name: 'raw-text',
  setup(context) {
    context.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.slice(0, -'?raw'.length)),
      namespace: 'raw-text',
    }))
    context.onLoad({ filter: /.*/, namespace: 'raw-text' }, async (args) => ({
      contents: await readFile(args.path, 'utf8'),
      loader: 'text',
    }))
  },
}

// 各平台在签名前装入同一份已签名脚本，避免构建机不同导致中转时的摘要不一致。
export async function installSignedServer(source, outDir, version) {
  const envelope = await readFile(path.join(source, 'qn-server-update.json'), 'utf8')
  const { payload, signature } = JSON.parse(envelope)
  const trusted = process.env.QINGCODE_SERVER_UPDATE_PUBLIC_KEY
  const key = createPublicKey({ key: Buffer.from(trusted ?? '', 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('Server 发布签名无效')
  }
  const info = JSON.parse(payload)
  const script = brotliDecompressSync(await readFile(path.join(source, 'qn-server.cjs.br')), { maxOutputLength: 16 * 1024 * 1024 })
  if (info.format !== 'qn-server-v1' || info.version !== version || info.updateKey !== trusted ||
      info.sha256 !== createHash('sha256').update(script).digest('hex') || info.size !== script.length) {
    throw new Error('Server 发行版本或摘要不匹配')
  }
  await mkdir(outDir, { recursive: true })
  await writeFile(path.join(outDir, 'qn-server.cjs'), script)
  await writeFile(path.join(outDir, 'qn-server.json'), payload)
  await writeFile(path.join(outDir, 'qn-server-update.json'), envelope)
}

export async function buildServerBundle(outDir, version) {
  const updateKey = process.env.QINGCODE_SERVER_UPDATE_PUBLIC_KEY?.trim() || undefined
  const outFile = path.join(outDir, 'qn-server.cjs')
  await mkdir(outDir, { recursive: true })
  await build({
    entryPoints: [path.join(here, 'src/main.ts')],
    outfile: outFile,
    // 固定工作目录：pnpm 会在包目录下执行，注释里的相对路径不同会让产物 sha256 漂移。
    absWorkingDir: path.resolve(here, '../..'),
    bundle: true,
    platform: 'node',
    target: 'node' + minNode,
    format: 'cjs',
    // SDK 的 ESM 顶层用了 createRequire(import.meta.url)；CJS 产物没有 import.meta，
    // 用 define + banner 补一个等价的 file URL，否则 qn-server.cjs 一启动就抛错。
    define: {
      'import.meta.url': '__qn_import_meta_url',
      __QN_RELEASE_VERSION__: JSON.stringify(version),
      __QN_UPDATE_PUBLIC_KEY__: JSON.stringify(updateKey ?? ''),
      __QN_BUILD_ID__: JSON.stringify(BUILD_ID_PLACEHOLDER),
      __QN_BUILT_AT__: JSON.stringify(BUILT_AT_PLACEHOLDER),
    },
    banner: {
      js: `/* qingcode-next server v${version} */
/* qn-session-abi=1 */
const __qn_import_meta_url = require('node:url').pathToFileURL(__filename).href;`,
    },
    // 原生 claude 二进制（每平台约 400MB）不打包；始终用目标机已安装的 claude。
    external: ['@anthropic-ai/claude-agent-sdk-*'],
    plugins: [rawText],
    logLevel: 'warning',
  })

  const draft = await readFile(outFile, 'utf8')
  if (!draft.includes(BUILD_ID_PLACEHOLDER)) throw new Error('qn-server.cjs 中缺少构建 ID 占位符')
  if (!draft.includes(BUILT_AT_PLACEHOLDER)) throw new Error('qn-server.cjs 中缺少构建时间占位符')
  const buildId = createHash('sha256').update(draft).digest('hex').slice(0, 12)
  const runtimeVersion = `${version}+${buildId}`
  const builtAt = buildTime()
  await writeFile(
    outFile,
    draft.replaceAll(BUILD_ID_PLACEHOLDER, buildId).replaceAll(BUILT_AT_PLACEHOLDER, String(builtAt)),
    'utf8',
  )

  const bytes = await readFile(outFile)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await writeFile(
    path.join(outDir, 'qn-server.json'),
    `${JSON.stringify({ version, runtimeVersion, builtAt, sha256, updateKey, minNode }, null, 2)}\n`,
    'utf8',
  )
  console.log(`built ${outFile} v${runtimeVersion} (${bytes.byteLength} bytes, sha256 ${sha256.slice(0, 12)})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = JSON.parse(await readFile(path.join(here, 'package.json'), 'utf8'))
  const outDir = path.join(desktopDir, 'resources/server')
  await rm(path.join(outDir, 'qn-server-update.json'), { force: true })
  await buildServerBundle(outDir, pkg.version)

  if (process.platform === 'win32') {
    const destination = path.join(outDir, 'conpty')
    await rm(destination, { recursive: true, force: true })
    const desktopRequire = createRequire(path.join(desktopDir, 'package.json'))
    let addonEntry
    try {
      const entry = desktopRequire.resolve('@lydell/node-pty')
      // 平台包是入口包的 optionalDependency，在 pnpm 下不能从桌面包直接解析。
      addonEntry = createRequire(entry).resolve('@lydell/node-pty-win32-x64')
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err
      console.log('未找到 Windows ConPTY 预编译模块，运行时将使用 Windows PowerShell')
    }
    if (addonEntry) {
      // Electron 的 extraResources 已将整个 server 目录复制到 ASAR 外。
      await cp(path.dirname(path.dirname(addonEntry)), destination, { recursive: true })
    }
  }
}
