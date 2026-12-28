// 由 simulation.test.ts 在一次性命名空间内调用。两个端口分别模拟 Hub 和模型。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { parseNetworks, startNetwork } from './network.mjs'

async function listen() {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let bytes = 0
    socket.on('data', (chunk) => { bytes += chunk.length })
    socket.on('end', () => socket.end(Buffer.alloc(bytes === 1 ? 32_768 : 1)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function transfer(port, localAddress, bytes) {
  const start = performance.now()
  const socket = connect({ port, localAddress, host: '127.0.0.1' })
  socket.end(Buffer.alloc(bytes))
  let total = 0
  for await (const data of socket) total += data.length
  assert.equal(total, bytes === 1 ? 32_768 : 1)
  return Math.round(performance.now() - start)
}

const hub = await listen()
const model = await listen()
try {
  const port = hub.address().port
  const network = parseNetworks({
    phone: 'normal,rtt=120', desktop: 'normal', model: 'normal,rtt=0,up=256,down=512',
  })
  const driver = startNetwork({ port, network, hostNet: process.argv[2] }, model.address().port)
  const phoneMs = await transfer(port, driver.phoneAddress, 2)
  const first = driver.snapshot().traffic
  assert.ok(first.phone.up.packets > 0 && first.phone.down.packets > 0)
  assert.equal(first.desktop.up.packets + first.desktop.down.packets, 0)
  await transfer(port, '127.0.0.1', 2)
  const second = driver.snapshot().traffic
  assert.ok(second.desktop.up.packets > 0 && second.desktop.down.packets > 0)
  assert.equal(second.model.up.packets + second.model.down.packets, 0)
  const upMs = await transfer(model.address().port, '127.0.0.1', 32_768)
  const downMs = await transfer(model.address().port, '127.0.0.1', 1)
  console.log(JSON.stringify({ phoneMs, upMs, downMs }))
} finally {
  hub.close()
  model.close()
}
