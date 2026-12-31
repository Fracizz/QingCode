import { createDecipheriv, createECDH, createHmac, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { encryptPush, MobileWebPush, vapidAuthorization, webPushEndpoint } from './gatewayPush'

const ENDPOINT = 'https://web.push.apple.com/QingCode-test'
const ORIGIN = 'https://qingcode.example.test'

function hmac(key: Buffer, body: Buffer): Buffer {
  return createHmac('sha256', key).update(body).digest()
}

function decrypt(record: Uint8Array, receiver: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const body = Buffer.from(record)
  const salt = body.subarray(0, 16)
  const senderKey = body.subarray(21, 21 + body[20]!)
  const ikm = hmac(hmac(authSecret, receiver.computeSecret(senderKey)), Buffer.concat([
    Buffer.from('WebPush: info\0'), receiver.getPublicKey(), senderKey, Buffer.from([1]),
  ]))
  const prk = hmac(salt, ikm)
  const key = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12)
  const decipher = createDecipheriv('aes-128-gcm', key, nonce)
  decipher.setAuthTag(body.subarray(-16))
  return Buffer.concat([decipher.update(body.subarray(21 + senderKey.length, -16)), decipher.final()])
}

async function settingsRequest(push: MobileWebPush, deviceId: string, method: string, body?: unknown, origin = ORIGIN) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  req.method = method
  req.headers = {}
  let result: Record<string, unknown> = {}
  const res = { statusCode: 0, setHeader: vi.fn(), end: (text: string) => { result = JSON.parse(text) } }
  await push.handle(req, res as unknown as ServerResponse, deviceId, origin)
  return { status: res.statusCode, body: result }
}

describe('网页推送', () => {
  it('只允许固定的 HTTPS 推送服务地址', () => {
    expect(webPushEndpoint(ENDPOINT)?.href).toBe(ENDPOINT)
    expect(webPushEndpoint('https://fcm.googleapis.com/fcm/send/token')).not.toBeNull()
    for (const invalid of [
      'http://web.push.apple.com/QingCode-test', 'https://web.push.apple.com.evil.test/QingCode-test',
      'https://evil.test@web.push.apple.com/token', 'https://web.push.apple.com:8443/token',
      'https://web.push.apple.com/#token', 'https://127.0.0.1/token',
    ]) expect(webPushEndpoint(invalid)).toBeNull()
  })

  it('用新密钥和随机 salt 加密，并生成可验证的 VAPID 签名', () => {
    const receiver = createECDH('prime256v1')
    const receiverKey = receiver.generateKeys()
    const auth = randomBytes(16)
    const message = Buffer.from('test payload')
    const encrypted = encryptPush(message, receiverKey, auth)
    expect(encrypted.readUInt32BE(16)).toBe(4096)
    expect(encrypted[20]).toBe(65)
    expect(decrypt(encrypted, receiver, auth)).toEqual(Buffer.concat([message, Buffer.from([2])]))
    expect(encryptPush(message, receiverKey, auth)).not.toEqual(encrypted)

    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const header = vapidAuthorization(keys.privateKey, 'https://web.push.apple.com', ORIGIN, 2000)
    const [, data, signature, publicKey] = /^vapid t=([^.]+\.[^.]+)\.([^,]+), k=(.+)$/.exec(header)!
    expect(Buffer.from(publicKey!, 'base64url')).toHaveLength(65)
    expect(JSON.parse(Buffer.from(data!.split('.')[1]!, 'base64url').toString())).toEqual({ aud: 'https://web.push.apple.com', exp: 302, sub: ORIGIN })
    expect(verify('sha256', Buffer.from(data!), { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true)
  })

  it('保存订阅，重启后只对关注的对话发送无正文通知，撤销后停止', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qn-web-push-'))
    try {
      const receiver = createECDH('prime256v1')
      const p256dh = receiver.generateKeys().toString('base64url')
      const auth = randomBytes(16)
      const subscription = { endpoint: ENDPOINT, keys: { p256dh, auth: auth.toString('base64url') } }
      const isPaired = vi.fn((id: string) => id === 'device')
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }))
      const push = new MobileWebPush({ directory, isPaired, send })
      const watch = { targetId: 'local', agent: 'pi', threadId: 'current-secret-thread' }
      expect((await settingsRequest(push, 'device', 'GET', undefined, 'http://computer.local')).status).toBe(404)
      expect((await settingsRequest(push, 'device', 'POST', { watch })).status).toBe(403)
      expect((await settingsRequest(push, 'device', 'POST', { subscription: { ...subscription, endpoint: 'https://evil.test/push' } })).status).toBe(400)
      expect((await settingsRequest(push, 'device', 'POST', { subscription, watch, language: 'en' })).status).toBe(200)
      const before = await settingsRequest(push, 'device', 'GET')
      expect(before.body).toMatchObject({ enabled: true })
      if (process.platform !== 'win32') expect((await stat(join(directory, 'web-push.json'))).mode & 0o777).toBe(0o600)

      const restarted = new MobileWebPush({ directory, isPaired, send })
      expect(await settingsRequest(restarted, 'device', 'GET')).toEqual(before)
      const payload = {
        targetId: 'local', agent: 'pi', msg: { method: 'turn/completed', params: { threadId: watch.threadId, turn: { id: 'turn' } } },
      }
      restarted.observe('codex.recv', payload, 'https://other.example.test')
      restarted.observe('codex.recv', { ...payload, agent: 'codex' }, ORIGIN)
      restarted.observe('codex.recv', { ...payload, replay: true }, ORIGIN)
      restarted.observe('codex.recv', { ...payload, msg: { method: 'turn/completed',
        params: { threadId: watch.threadId, turn: { id: 'stopped', status: 'interrupted' } } } }, ORIGIN)
      const hub = 'https://hub.example.test'
      restarted.observe('codex.recv', payload, ORIGIN, hub)
      restarted.abortDeliveries(hub)
      await settingsRequest(restarted, 'device', 'GET')
      expect(send).toHaveBeenCalledTimes(1)
      restarted.observe('codex.recv', payload, ORIGIN)
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      const [endpoint, request] = send.mock.calls[0]!
      expect(String(endpoint)).toBe(ENDPOINT)
      expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: { TTL: '300', 'Content-Encoding': 'aes128gcm' } })
      const clear = decrypt(request?.body as Uint8Array, receiver, auth)
      expect(JSON.parse(clear.subarray(0, -1).toString())).toEqual({ kind: 'turn-completed', language: 'en' })

      restarted.revoke('device')
      expect((await settingsRequest(restarted, 'device', 'GET')).body).toMatchObject({ enabled: false })
      restarted.observe('codex.recv', {
        ...payload, msg: { method: 'item/fileChange/requestApproval', id: 'approval', params: { threadId: watch.threadId } },
      }, ORIGIN)
      await settingsRequest(restarted, 'device', 'GET')
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
