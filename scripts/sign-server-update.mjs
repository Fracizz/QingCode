// 只在独立签名步骤中读取私钥。签名覆盖原始脚本，桌面端中转时允许重新压缩。
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'

const [input, output] = process.argv.slice(2)
const key = createPrivateKey({
  key: Buffer.from(process.env.QINGCODE_SERVER_SIGNING_KEY ?? '', 'base64'), type: 'pkcs8', format: 'der',
})
const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
if (key.asymmetricKeyType !== 'ed25519' || publicKey !== process.env.QINGCODE_SERVER_UPDATE_PUBLIC_KEY) {
  throw new Error('Server 签名密钥与发布公钥不匹配')
}
const info = JSON.parse(await readFile(join(input, 'qn-server.json'), 'utf8'))
const bytes = await readFile(join(input, 'qn-server.cjs'))
if (info.updateKey !== publicKey || info.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
  throw new Error('Server 构建摘要或内置公钥不匹配')
}
if (!Number.isSafeInteger(info.minNode) || info.minNode < 18) throw new Error('缺少有效的最低 Node 版本')
const payload = JSON.stringify({ format: 'qn-server-v1', ...info, size: bytes.length })
const signature = sign(null, Buffer.from(payload), key).toString('base64')
const compressed = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
if (compressed.length > 6 * 1024 * 1024 || bytes.length > 16 * 1024 * 1024) throw new Error('Server 更新包超出传输限制')
await mkdir(output, { recursive: true })
await writeFile(join(output, 'qn-server.cjs.br'), compressed)
await writeFile(join(output, 'qn-server-update.json'), JSON.stringify({ payload, signature }))
