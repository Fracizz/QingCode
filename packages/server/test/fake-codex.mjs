// 端到端测试用的假 codex app-server：stdin JSONL → stdout JSONL。
// 参数 1 是审批响应日志路径，用来验证「第一个响应生效」。
import fs from 'node:fs'

const logPath = process.argv[2] ?? ''
const email = logPath && fs.existsSync(logPath + '.email') ? fs.readFileSync(logPath + '.email', 'utf8') : 'first@example.test'
const scheduleCwd = process.argv[2] === '--schedule-cwd' ? process.argv[3] : undefined
const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const log = (text) => {
  if (logPath) fs.appendFileSync(logPath, `${text}\n`)
}

let input = ''
let ticks = 0
let translatedItem
let scheduledThreadId
let resetCredit = 'available'

function handle(msg) {
  if (msg.method === 'initialize') {
    write({
      id: msg.id,
      result: {
        codexHome: '/tmp/fake-codex-home',
        platformFamily: 'unix',
        platformOs: 'linux',
        userAgent: 'fake-codex/0.172.0',
      },
    })
    return
  }
  if (msg.method === 'initialized') return
  if (msg.method === 'account/read' && msg.params?.refreshToken === false) {
    write({ id: msg.id, result: { account: { type: 'chatgpt', email } } })
    return
  }
  if (msg.method === 'plugin/installed') {
    write({ id: msg.id, result: {
      marketplaces: [{
        name: 'configured', path: '/fixture/private-marketplace.json', plugins: [{
          id: 'notes@configured', name: 'notes', localVersion: '1.0.0', installed: true, enabled: false,
          source: { type: 'git', url: 'https://user:fixture-secret@example.test/notes' },
        }, { id: 'suggestion@configured', name: 'suggestion', installed: false }],
      }],
      marketplaceLoadErrors: [{ message: 'fixture-secret' }],
    } })
    return
  }
  // 测试 codex 退出：hang 故意不响应，exit 主动结束进程。
  if (msg.method === 'fake/hang') return
  if (msg.method === 'fake/replayBacklog') {
    for (let index = 0; index < 40; index++) {
      write({ method: 'item/commandExecution/outputDelta', params: { itemId: String(index), delta: 'x'.repeat(64 * 1024) } })
    }
    write({ id: msg.id, result: {} })
    return
  }
  // 真实 Codex 应答引导时还没读取正文，由测试另行决定何时回显。
  if (msg.method === 'turn/steer') {
    write({ id: msg.id, result: { turnId: msg.params?.expectedTurnId } })
    return
  }
  if (msg.method === 'fake/item') {
    write({ method: 'item/completed', params: msg.params })
    write({ id: msg.id, result: {} })
    return
  }
  if (msg.method === 'fake/exit') {
    process.exit(3)
    return
  }
  if (scheduleCwd && msg.method === 'account/rateLimits/read') {
    // 一张还剩 45 秒过期的重置卡，已进入「过期前一分钟」。
    write({ id: msg.id, result: { rateLimits: {}, rateLimitResetCredits: { availableCount: 1, credits: [{
      id: 'card-1', resetType: 'codexRateLimits', status: resetCredit, grantedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 45, title: null, description: null,
    }] } } })
    return
  }
  if (scheduleCwd && msg.method === 'account/rateLimitResetCredit/consume') {
    const valid = msg.params?.creditId === 'card-1' && typeof msg.params.idempotencyKey === 'string' && resetCredit === 'available'
    if (valid) resetCredit = 'redeemed'
    write({ id: msg.id, result: { outcome: valid ? 'reset' : 'noCredit' } })
    return
  }
  if (msg.method === 'thread/start' && msg.params?.sandbox === 'read-only') {
    write({ id: msg.id, result: {
      thread: { id: 'scheduled-thread' },
      sandbox: { type: 'readOnly', networkAccess: false },
      approvalPolicy: msg.params.approvalPolicy,
      approvalsReviewer: msg.params.approvalsReviewer,
    } })
    return
  }
  if (scheduleCwd && msg.params?.threadId === 'existing-thread' &&
    ['thread/read', 'thread/resume'].includes(msg.method)) {
    write({ id: msg.id, result: {
      thread: { id: 'existing-thread', cwd: scheduleCwd, ephemeral: false, status: { type: 'idle' } },
      sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'never', approvalsReviewer: 'user',
    } })
    return
  }
  if (msg.method === 'turn/start' && ['scheduled-thread', 'existing-thread'].includes(msg.params?.threadId)) {
    if (msg.params.sandboxPolicy?.type !== 'readOnly' || msg.params.sandboxPolicy?.networkAccess !== false ||
      msg.params.approvalPolicy !== 'on-request' || msg.params.approvalsReviewer !== 'user' || 'qingcodeScheduledContinuation' in msg.params) {
      write({ id: msg.id, error: { code: -32602, message: 'Missing scheduled access settings' } })
      return
    }
    scheduledThreadId = msg.params.threadId
    const params = { threadId: scheduledThreadId, turn: { id: 'scheduled-turn', status: 'inProgress' } }
    write({ id: msg.id, result: { turn: params.turn } })
    write({ method: 'turn/started', params })
    write({ id: 'scheduled-approval', method: 'item/commandExecution/requestApproval', params: {
      threadId: params.threadId, turnId: params.turn.id, command: 'echo hi',
    } })
    return
  }
  if (msg.id === 'scheduled-approval' && msg.result?.decision === 'decline') {
    write({ method: 'turn/completed', params: {
      threadId: scheduledThreadId, turn: { id: 'scheduled-turn', status: 'completed' },
    } })
    return
  }
  if (msg.params?.threadId === 'translation-test') {
    const threadId = msg.params.threadId
    if (msg.method === 'turn/start') {
      translatedItem = { type: 'userMessage', id: 'native', clientId: msg.params.clientUserMessageId, content: msg.params.input }
      const turn = { id: 'translation-turn', status: 'completed', items: [translatedItem] }
      write({ id: msg.id, result: { turn } })
      write({ method: 'item/completed', params: { threadId, turnId: turn.id, item: translatedItem } })
      return
    }
    if (msg.method === 'thread/turns/list') {
      write({ id: msg.id, result: { data: [{ id: 'translation-turn', status: 'completed', items: [translatedItem, { type: 'agentMessage', id: 'answer', text: 'Done.' }] }], nextCursor: null } })
      return
    }
  }
  if (msg.params?.threadId === 'crash-thread') {
    if (msg.method === 'turn/start') {
      const turn = { id: 'crash-turn', status: 'inProgress', items: [] }
      write({ id: msg.id, result: { turn } })
      write({ method: 'turn/started', params: { threadId: 'crash-thread', turn } })
      return
    }
    if (msg.method === 'thread/turns/list') {
      write({ id: msg.id, result: { data: [{ id: 'crash-turn', status: 'interrupted', error: null, items: [] }], nextCursor: null } })
      return
    }
  }
  if (msg.method === 'thread/start') {
    write({ id: msg.id, result: { thread: { id: 'thread-1' } } })
    write({ method: 'turn/started', params: { turn: { id: 'turn-1' } } })
    write({ method: 'item/agentMessage/delta', params: { delta: 'hello' } })
    write({
      id: 'approval-1',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'echo hi' },
    })
    return
  }
  if (msg.id === 'approval-1' && (msg.result !== undefined || msg.error !== undefined)) {
    log(`approval:${JSON.stringify(msg.result ?? msg.error)}`)
    write({ method: 'turn/completed', params: { turn: { id: 'turn-1' } } })
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
  let index
  while ((index = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, index).trim()
    input = input.slice(index + 1)
    if (line) handle(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))

// 断开期间持续产生广播消息，供 codex.attach 回放验证。
setInterval(() => {
  ticks += 1
  write({ method: 'tick', params: { n: ticks } })
}, 50)
