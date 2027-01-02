import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

// 只记录测试输入，不保留请求头。一个脚本步骤对应一次模型请求，辅助请求不消耗步骤。
export async function loopbackModel(steps = [], { manual = false, delayMs = 0 } = {}) {
  const requests = []
  const blocked = []
  let sequence = 0
  const server = http.createServer(async (req, res) => {
    if (!req.url.startsWith('/')) {
      if (!manual) blocked.push('proxy')
      return res.writeHead(403).end()
    }
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) {
      body += chunk
      if (body.length > 4_000_000) return res.writeHead(413).end()
    }
    const id = 'msg_' + ++sequence
    const api = req.url.split('?')[0]
    if (api.endsWith('/count_tokens')) return res.end('{"input_tokens":12}')
    if (!/\/(messages|responses|chat\/completions)$/.test(api)) return res.writeHead(404).end()
    let query
    try { query = JSON.parse(body) } catch { return res.writeHead(400).end() }
    const input = query.messages ?? query.input
    const last = input?.at(-1)?.content?.[0]?.text
    const auxiliary = typeof last === 'string' && (last.includes('Reply with ONLY the suggestion') ||
      last.startsWith('Generate a concise, single-line task title'))
    const prompt = auxiliary ? [] : JSON.stringify(input ?? []).match(/QN_TEST_[a-z0-9_-]+/gi) ?? []
    // A function picks the step from the input, for chats that run at the same time.
    const step = !prompt.length ? {} : (typeof steps === 'function' ? steps(JSON.stringify(input)) : steps.shift()) ?? {}
    // 常驻联调不积累输入正文。自动测试可以卡住回复，等客户端确认断线后再放行。
    if (!manual) requests.push({ api, input, prompt })
    if (step.wait) await step.wait
    const latency = step.delay ?? delayMs
    if (latency) await delay(latency)
    if (res.destroyed) return
    if (step.error) {
      res.writeHead(step.error, { 'content-type': 'application/json', 'retry-after': '1' })
      return res.end(JSON.stringify({ error: { type: step.error === 429 ? 'rate_limit_error' : 'api_error', message: 'fixture' } }))
    }
    const text = step.text ?? 'fixture ok'
    const model = query.model
    const usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    if (api.endsWith('/messages')) {
      const tool = step.tool
      emit('message_start', { message: { id, type: 'message', role: 'assistant', content: [], model, usage } })
      emit('content_block_start', { index: 0, content_block: tool
        ? { type: 'tool_use', id: 'tool_' + id, name: tool.name, input: {} } : { type: 'text', text: '' } })
      emit('content_block_delta', { index: 0, delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text } })
      emit('content_block_stop', { index: 0 })
      emit('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage })
      emit('message_stop', {})
    } else if (api.endsWith('/responses')) {
      const item = { type: 'message', role: 'assistant', id, content: [] }
      const response = { id: 'resp_' + id, model, object: 'response', output: [] }
      emit('response.created', { response: { ...response, status: 'in_progress' } })
      emit('response.output_item.added', { output_index: 0, item })
      emit('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: text })
      item.content.push({ type: 'output_text', text, annotations: [] })
      emit('response.output_item.done', { output_index: 0, item })
      emit('response.completed', { response: { ...response, output: [item], status: 'completed', usage } })
    } else {
      for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
        id, model, object: 'chat.completion.chunk', created: 1, choices: [{
          index: 0, delta: finish ? {} : { role: 'assistant', content: text }, finish_reason: finish ? 'stop' : null,
        }],
      }) + '\n\n')
      res.write('data: [DONE]\n\n')
    }
    res.end()
  })
  server.on('connect', (req, socket) => { if (!manual) blocked.push(req.url.split(':')[0]); socket.destroy() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { requests, blocked, url: 'http://127.0.0.1:' + server.address().port, close() {
    server.close()
    server.closeAllConnections()
  } }
}
