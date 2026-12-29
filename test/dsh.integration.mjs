import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) throw new Error('缺少 DSH_INSTALL_DIR；请通过 pnpm test:integration 在 DSH 会话中运行')

const packages = path.dirname(installDir)
const loadDsh = name => import(pathToFileURL(path.join(packages, `${name}/lib/index.js`)).href)
const { Context } = await loadDsh('cordis')
const { LlmRuntime, LlmAdapter, createUserMessage } = await loadDsh('dsh-llm')
const { default: PersistedSessionData } = await loadDsh('dsh-session-data-persisted')
const { default: SessionStore } = await loadDsh('dsh-session-store')
const { default: SessionProjections } = await loadDsh('dsh-session-projection')
const { default: SystemPrompt } = await loadDsh('dsh-system-prompt')
const { default: Tools } = await loadDsh('dsh-tools')
const ToolRegistry = await loadDsh('dsh-tool-registry-native')
const { default: AgentRegistry } = await loadDsh('dsh-agent')
const { default: AgentLoop } = await loadDsh('dsh-agent-loop')
const { default: Commands } = await loadDsh('dsh-commands')
const LlmRetry = await loadDsh('dsh-llm-retry')
const plugin = await import(new URL('../index.js', import.meta.url).href)

class SlowAdapter extends LlmAdapter {
  active = 0
  maxActive = 0
  seen = []

  constructor(delayMs = 30) {
    super()
    this.delayMs = delayMs
  }

  async *stream(options) {
    this.seen.push(options)
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      await new Promise(resolve => setTimeout(resolve, this.delayMs))
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      this.active -= 1
    }
  }
}

function deferred() {
  let resolve
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

class RetryQueueAdapter extends LlmAdapter {
  active = 0
  maxActive = 0
  calls = 0
  firstAttempt = deferred()
  blocker = deferred()

  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: ['SERVER'],
      initialDelayMs: 60,
      maxDelayMs: 60,
      jitterRatio: 0,
    }
  }

  async *stream() {
    const call = ++this.calls
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      if (call === 1) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        await this.firstAttempt.promise
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: '模拟失败', code: 'SERVER', status: 500 } },
        }
        return
      }
      if (call === 2) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        await this.blocker.promise
        yield { type: 'text-delta', index: 0, text: 'blocker' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'blocker' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      this.active -= 1
    }
  }
}

class GatedAdapter extends LlmAdapter {
  calls = 0
  seen = []
  gates = []

  gate(index) {
    while (this.gates.length <= index) this.gates.push(deferred())
    return this.gates[index]
  }

  async *stream(options) {
    this.calls += 1
    const call = this.calls
    this.seen.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    await this.gate(call - 1).promise
    yield { type: 'text-delta', index: 0, text: `ok:${call}` }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `ok:${call}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class HoldFirstAdapter extends LlmAdapter {
  active = 0
  maxActive = 0
  starts = 0
  releaseFirst

  async *stream() {
    this.starts += 1
    const call = this.starts
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      if (call === 1) {
        await new Promise(resolve => {
          this.releaseFirst = resolve
        })
      }
      yield { type: 'text-delta', index: 0, text: `ok:${call}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `ok:${call}` } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      this.active -= 1
    }
  }
}

class FailOnceAdapter extends LlmAdapter {
  active = 0
  maxActive = 0
  calls = 0

  async *stream() {
    const call = ++this.calls
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      if (call === 1) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: '模拟失败', code: 'SERVER', status: 500 } },
        }
        return
      }
      await new Promise(resolve => setTimeout(resolve, 20))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      this.active -= 1
    }
  }
}

function request(provider = 'fake', signal) {
  return {
    provider,
    model: 'fake-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...(signal === undefined ? {} : { signal }),
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`等待超时：${label}`)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

async function setup(t, config, adapter = new SlowAdapter()) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const llm = ctx.get('llm')
  llm.registerAdapter(['fake'], adapter)
  await ctx.plugin(plugin, config)
  t.after(async () => {
    await ctx.fiber.dispose()
  })
  return { ctx, llm, adapter }
}

async function setupAgent(t, config, adapter) {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionData)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(Commands)
  const llm = ctx.get('llm')
  llm.registerAdapter(['fake'], adapter)
  await ctx.plugin(LlmRetry)
  await ctx.plugin(plugin, config)
  await ctx.plugin(AgentLoop)

  const handles = []
  t.after(async () => {
    for (const handle of handles.reverse()) await handle.dispose()
    await ctx.fiber.dispose()
  })
  return {
    ctx,
    llm,
    adapter,
    async createAgent() {
      const handle = await ctx.agents.create({
        sessionId: `integration-${randomUUID()}`,
        agentOptions: { provider: 'fake', model: 'fake-model' },
      })
      handles.push(handle)
      return handle
    },
  }
}

test('真实 LlmRuntime 的 llm/stream 路径遵守 provider 限额', async t => {
  const { llm, adapter } = await setup(t, { limits: { fake: 1 } })
  await Promise.all(Array.from({ length: 4 }, () => collect(llm.stream(request()))))
  assert.equal(adapter.maxActive, 1)
})

test('Agent 使用的 prepareCall().stream() 路径也经过同一限额', async t => {
  const { llm, adapter } = await setup(t, { limits: { fake: 2 } })
  const run = async () => {
    const prepared = await llm.prepareCall({ provider: 'fake', model: 'fake-model' })
    await collect(prepared.stream(request()))
  }
  await Promise.all(Array.from({ length: 4 }, run))
  assert.equal(adapter.maxActive, 2)
})

test('排队中的真实 llm.stream 请求可被 AbortSignal 取消并释放等待位置', async t => {
  const adapter = new HoldFirstAdapter()
  const { ctx, llm } = await setup(t, { limits: { fake: 1 } }, adapter)
  const snapshot = () => ctx.get('llmConcurrencyLimit').snapshot().providers
    .find(entry => entry.provider === 'fake')

  const first = collect(llm.stream(request()))
  await waitFor(() => adapter.starts === 1, '第一个请求开始')

  const controller = new AbortController()
  const cancelled = collect(llm.stream(request('fake', controller.signal)))
  await waitFor(() => snapshot().queued === 1, '第二个请求进入队列')
  controller.abort(new Error('排队取消'))
  await assert.rejects(cancelled, /排队取消/)
  assert.equal(adapter.starts, 1)
  assert.equal(snapshot().queued, 0)

  adapter.releaseFirst()
  await first
  const third = collect(llm.stream(request()))
  await waitFor(() => adapter.starts === 2, '取消后仍能继续执行新请求')
  await third
  assert.equal(adapter.maxActive, 1)
})

test('未列出的 provider 保持不限流', async t => {
  const { ctx, llm, adapter } = await setup(t, { limits: { other: 1 } })
  await Promise.all(Array.from({ length: 3 }, () => collect(llm.stream(request()))))
  assert.equal(adapter.maxActive, 3)
  assert.equal(ctx.get('llmConcurrencyLimit').snapshot().providers
    .find(entry => entry.provider === 'fake')?.active ?? 0, 0)
})

test('限额路径上已经取消的请求不会进入 provider，也不会占用名额', async t => {
  const { llm, adapter } = await setup(t, { limits: { fake: 1 } })
  const controller = new AbortController()
  controller.abort(new Error('提前取消'))
  await assert.rejects(collect(llm.stream(request('fake', controller.signal))), /提前取消/)
  assert.equal(adapter.maxActive, 0)

  await collect(llm.stream(request()))
  assert.equal(adapter.maxActive, 1)
})

test('失败的终止分片释放名额，后续重试调用仍经过同一排队器', async t => {
  const adapter = new FailOnceAdapter()
  const { llm } = await setup(t, { limits: { fake: 1 } }, adapter)
  const first = await collect(llm.stream(request()))
  assert.equal(first.at(-1).reason.kind, 'error')

  const second = collect(llm.stream(request()))
  const third = collect(llm.stream(request()))
  const [secondChunks, thirdChunks] = await Promise.all([second, third])
  assert.equal(adapter.calls, 3)
  assert.equal(adapter.maxActive, 1)
  assert.equal(secondChunks.at(-1).reason.kind, 'stop')
  assert.equal(thirdChunks.at(-1).reason.kind, 'stop')
})

test('真实 Agent 轮次经过 prepareCall 路径并携带实际 sessionId', async t => {
  const adapter = new SlowAdapter(15)
  const env = await setupAgent(t, { limits: { fake: 1 } }, adapter)
  const handle = await env.createAgent()
  let ended
  const off = env.ctx.on('session/event', (session, event) => {
    if (session.id === handle.agent.id && event.type === 'turn/end') ended = event
  })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user' },
  }))
  await waitFor(() => ended !== undefined, '真实 Agent 轮次结束')
  off()
  await handle.agent.whenIdle()

  assert.equal(ended.data.reason.kind, 'completed')
  assert.equal(adapter.maxActive, 1)
  assert.equal(adapter.seen.length, 1)
  assert.equal(adapter.seen[0].sessionId, handle.agent.id)
  assert.equal(adapter.seen[0].purpose, undefined)
})

test('真实命令服务可以找到 /llm-concurrency 并输出当前快照', async t => {
  const adapter = new SlowAdapter(5)
  const env = await setupAgent(t, { defaultLimit: 2, limits: { fake: 1 } }, adapter)
  const handle = await env.createAgent()
  const { commandId, result } = await env.ctx.commands.execute(
    handle.agent, '/llm-concurrency', [], AbortSignal.timeout(3000),
  )
  const events = (await handle.agent.session.readEvents())
    .filter(event => event.data?.commandId === commandId)
  assert.deepEqual(events.map(event => event.type), ['command/run', 'command/done'])
  assert.equal(events[1].data.text, result.text)
  assert.equal(adapter.seen.length, 0)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /scheduling=fifo, defaultLimit=2|调度=fifo，默认并发上限=2/)
  assert.match(result.text, /fake: limit=1, active=0, queued=0, oldestWait=-|fake　并发上限=1，运行中=0，排队中=0，最长等待=-/)
})

test('真实 Agent 失败后由 dsh-llm-retry 同轮重试，退避期间释放名额并重新排队', async t => {
  const adapter = new RetryQueueAdapter()
  const env = await setupAgent(t, { limits: { fake: 1 } }, adapter)
  const handle = await env.createAgent()
  const snapshot = () => env.ctx.get('llmConcurrencyLimit').snapshot().providers
    .find(entry => entry.provider === 'fake')
  let ended
  const off = env.ctx.on('session/event', (session, event) => {
    if (session.id === handle.agent.id && event.type === 'turn/end') ended = event
  })

  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user' },
  }))
  await waitFor(() => adapter.calls === 1, 'Agent 第一次请求开始')

  const blocker = collect(env.llm.stream(request()))
  await waitFor(() => snapshot().active === 1 && snapshot().queued === 1, '阻塞请求排队')

  adapter.firstAttempt.resolve()
  await waitFor(() => adapter.calls === 2, '阻塞请求在退避期间获得名额')
  await waitFor(() => snapshot().active === 1 && snapshot().queued === 0, '阻塞请求占用名额')
  await waitFor(() => snapshot().queued === 1, '重试请求重新进入队尾')
  assert.equal(adapter.calls, 2, '重试仍在等待被阻塞请求释放的名额')

  const eventsDuringBackoff = await handle.agent.session.readEvents()
  assert.equal(eventsDuringBackoff.filter(event => event.type === 'llm/retry').length, 1)

  adapter.blocker.resolve()
  await blocker
  await waitFor(() => ended !== undefined, '重试后的 Agent 轮次结束')
  off()
  await handle.agent.whenIdle()

  assert.equal(ended.data.reason.kind, 'completed')
  assert.equal(adapter.calls, 3)
  assert.equal(adapter.maxActive, 1)
  const events = await handle.agent.session.readEvents()
  assert.equal(events.filter(event => event.type === 'llm/retry').length, 1)
  assert.equal(events.filter(event => event.type === 'llm/retry-started').length, 1)
})

test('fair 调度在真实 LlmRuntime 上优先交互请求并按 sessionId 轮转', async t => {
  const adapter = new GatedAdapter()
  const { ctx, llm } = await setup(t, { limits: { fake: 1 }, scheduling: 'fair' }, adapter)
  const queuedOptions = (sessionId, purpose) => ({
    ...request(),
    sessionId,
    ...(purpose === undefined ? {} : { purpose }),
  })

  const active = collect(llm.stream(queuedOptions('session-a')))
  await waitFor(() => adapter.calls === 1, '当前会话的请求开始')
  const background = collect(llm.stream(queuedOptions('session-b', 'compaction')))
  const secondA = collect(llm.stream(queuedOptions('session-a')))
  const firstB = collect(llm.stream(queuedOptions('session-b')))
  await waitFor(() => ctx.get('llmConcurrencyLimit').snapshot().providers[0].queued === 3, '排队三点')

  adapter.gate(0).resolve()
  await waitFor(() => adapter.calls === 2, '第二个请求开始')
  assert.equal(adapter.seen[1].sessionId, 'session-b')
  assert.equal(adapter.seen[1].purpose, undefined)

  adapter.gate(1).resolve()
  await waitFor(() => adapter.calls === 3, '第三个请求开始')
  assert.equal(adapter.seen[2].sessionId, 'session-a')

  adapter.gate(2).resolve()
  await waitFor(() => adapter.calls === 4, '后台请求最后开始')
  assert.equal(adapter.seen[3].sessionId, 'session-b')
  assert.equal(adapter.seen[3].purpose, 'compaction')

  adapter.gate(3).resolve()
  await Promise.all([active, background, secondA, firstB])
})

test('真实 LlmRuntime 在上次请求结束后仍受 RPM 限制', async t => {
  const { ctx, llm, adapter } = await setup(t, { rpmLimits: { fake: 1 } })
  await collect(llm.stream(request()))
  const controller = new AbortController()
  const second = collect(llm.stream(request('fake', controller.signal)))
  const snapshot = () => ctx.get('llmConcurrencyLimit').snapshot().providers[0]
  await waitFor(() => snapshot().queued === 1, 'RPM 队列')
  assert.equal(snapshot().active, 0)
  assert.equal(snapshot().rpmUsed, 1)
  assert.equal(adapter.seen.length, 1)
  controller.abort(new Error('取消等待'))
  await assert.rejects(second, /取消等待/)
})

test('真实 LlmRuntime 透传 usage，TPM 结算后阻止下一次调用', async t => {
  class UsageAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const { ctx, llm } = await setup(t, { tpmLimits: { fake: 5000 } }, new UsageAdapter())
  const chunks = await collect(llm.stream(request()))
  assert.equal(chunks[0].usage.inputTokens, 1000)
  const status = () => ctx.get('llmConcurrencyLimit').snapshot().providers[0]
  assert.equal(status().tpmUsed, 1100)
  const controller = new AbortController()
  const waiting = collect(llm.stream(request('fake', controller.signal)))
  await waitFor(() => status().queued === 1, 'TPM 队列')
  controller.abort(new Error('取消等待'))
  await assert.rejects(waiting, /取消等待/)
  assert.equal(status().tpmUsed, 1100)
})

test('真实 llm.stream 按模型分配独立并发、RPM 和 TPM', async t => {
  const { ctx, llm, adapter } = await setup(t, {
    perModel: { fake: true }, defaultLimit: 1, defaultRpm: 2, defaultTpm: 10000,
  })
  await Promise.all(['flash', 'flash', 'pro', 'pro'].map(model => collect(llm.stream({ ...request(), model }))))
  assert.equal(adapter.maxActive, 2)
  const provider = ctx.get('llmConcurrencyLimit').snapshot().providers[0]
  assert.equal(provider.rpmUsed, 4)
  assert.deepEqual(provider.models.map(item => item.model).sort(), ['flash', 'pro'])
  for (const item of provider.models) {
    assert.equal(item.rpmUsed, 2)
    assert.ok(item.tpmUsed >= 8192 && item.tpmUsed < 10000)
    assert.equal(item.tpmReserved, 0)
  }
})
