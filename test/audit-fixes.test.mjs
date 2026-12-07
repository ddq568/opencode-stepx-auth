import test from 'node:test'
import assert from 'node:assert/strict'
import { makeGateway, runNonStream, tick, waitFor, jsonResponse } from './helpers.mjs'
import { createAccountRuntime } from '../src/session.mjs'
import { createTransport } from '../src/transport.mjs'

const post = (g, body) => g.session.fetch('http://local/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) })

test('audit-fix: deleteProject 500 queues into _pendingCleanup and retries on next trimPool', { timeout: 10_000 }, async () => {
  let deleteAttempts = 0
  let failDeletes = true
  let projSeq = 0
  const baseFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith('/chat-models')) return jsonResponse({ items: [{ id: 'auto', name: 'Auto', isDefault: true }] })
    if (/\/projects$/.test(u) && init.method === 'POST') return jsonResponse({ project: { id: `p-${++projSeq}` } })
    if (/\/projects\/[^/]+$/.test(u) && init.method === 'DELETE') {
      deleteAttempts++
      if (failDeletes) return new Response('err', { status: 500 })
      return jsonResponse({ ok: true })
    }
    return new Response('not found', { status: 404 })
  }

  const sockets = []
  class WS {
    constructor() {
      this.readyState = 0
      this.sent = []
      this.onopen = this.onmessage = this.onerror = this.onclose = null
      sockets.push(this)
    }
    send(d) {
      this.sent.push(d)
    }
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    recv(o) {
      this.onmessage?.({ data: JSON.stringify(o) })
    }
  }
  const tr = createTransport({
    fetch: baseFetch,
    WebSocket: WS,
    timers: { sendDelayMs: 5, retryDelayMs: 5, apiTimeoutMs: 2000, pingMs: 5000, idleMs: 5000, hardMs: 5000 },
  })
  const rt = createAccountRuntime({ transport: tr, cookie: 'c=1', options: { maxProjects: 1 } })

  const driveOne = async (msg) => {
    const p = rt.handle('http://local/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: msg }] }),
    })
    await tick()
    const ws = sockets.at(-1)
    ws.open()
    const send = await waitFor(() => ws.sent.map((s) => JSON.parse(s)).find((f) => f.type === 'chat.send'))
    ws.recv({ type: 'ack', turnId: send.turnId, sessionId: 's1' })
    ws.recv({ type: 'message.append', turnId: send.turnId, sessionId: 's1', seq: 1, payload: { messageAppend: { kind: 'text', delta: 'ok' } } })
    ws.recv({ type: 'turn.completed', turnId: send.turnId, sessionId: 's1' })
    const res = await p
    assert.equal(res.status, 200)
  }

  await driveOne('first')
  await driveOne('second') // triggers trimPool() -> DELETE fails (2 attempts) -> queued in _pendingCleanup
  await waitFor(() => rt._pendingCleanup.length === 1, { what: 'pendingCleanup queued' })
  assert.ok(deleteAttempts >= 2)

  failDeletes = false
  await driveOne('third') // triggers trimPool() -> retries pendingCleanup + deletes second -> both succeed
  await waitFor(() => rt._pendingCleanup.length === 0, { what: 'pendingCleanup cleared after retry' })
})

test('audit-fix: mid-<fn:invoke> upstream WS error returns 502 upstream_error, not 422 unterminated_call', { timeout: 10_000 }, async () => {
  const g = await makeGateway()
  const p = post(g, {
    model: 'auto',
    stream: false,
    tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
    messages: [{ role: 'user', content: 'run ping' }],
  })
  await tick()
  const ws = g.lastSocket()
  ws.open()
  const send = await waitFor(() => ws.chatSend(), { what: 'chat.send' })
  ws.recv({ type: 'ack', turnId: send.turnId, sessionId: 's1' })
  ws.recv({
    type: 'message.append',
    turnId: send.turnId,
    sessionId: 's1',
    seq: 1,
    payload: { messageAppend: { kind: 'text', delta: '<fn:invoke>{"name":"m_ping"' } },
  })
  ws.fail(new Error('mid-tag disconnect'))

  const res = await p
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.error.type, 'upstream_error')
})

test('audit-fix: normal turn.completed with unterminated <fn:invoke> still returns 422 unterminated_call', { timeout: 10_000 }, async () => {
  const g = await makeGateway()
  const resObj = await runNonStream(
    g,
    {
      model: 'auto',
      stream: false,
      tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
      messages: [{ role: 'user', content: 'run ping' }],
    },
    { text: '<fn:invoke>{"name":"m_ping"' },
  )
  assert.equal(resObj.res.status, 422)
  const body = await resObj.res.json()
  assert.equal(body.error.code, 'unterminated_call')
})

test('audit-fix: trimPool evicts unusable idle session before older healthy idle session', { timeout: 10_000 }, async () => {
  const g = await makeGateway({ pluginOptions: { maxProjects: 2 } })
  // 1. Healthy session A (older)
  const rA = await runNonStream(g, { model: 'auto', stream: false, messages: [{ role: 'user', content: 'healthy A' }] }, { text: 'ok A' })
  assert.equal(rA.res.status, 200)
  const projA = rA.info.send.projectId

  // 2. Failed session B (newer, marked unusable)
  const rB = await runNonStream(g, { model: 'auto', stream: false, messages: [{ role: 'user', content: 'failed B' }] }, { failWith: 'boom' })
  assert.equal(rB.res.status, 502)
  const projB = rB.info.send.projectId

  // 3. New session C -> pool exceeds maxProjects=2 -> must evict unusable B, keeping healthy A
  const rC = await runNonStream(g, { model: 'auto', stream: false, messages: [{ role: 'user', content: 'new C' }] }, { text: 'ok C' })
  assert.equal(rC.res.status, 200)
  assert.equal(g.http.projectDeletes(), 1)
  assert.ok(g.http.calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/${projB}`)), 'evicted unusable project B')
  assert.ok(!g.http.calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/${projA}`)), 'kept healthy project A')
})
