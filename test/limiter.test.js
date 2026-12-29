import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function deferred() {
  let resolve
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve))
}

function volatileCell(initial) {
  let value = initial
  return {
    get() {
      return value
    },
    set(next) {
      value = next
    },
  }
}

async function until(predicate, label = '条件') {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await nextTurn()
  }
  assert.fail(`等待超时：${label}`)
}

function setup(config = {}, locale = { preference: 'en' }) {
  let listener
  let volatileListener
  let service
  const cleanups = []
  const logs = []
  const commands = []
  const ctx = {
    get(name) {
      assert.equal(name, 'settings')
      return { describe: () => [{ ns: 'locale', value: locale }] }
    },
    on(event, candidate) {
      if (event === 'llm/stream') listener = candidate
      else if (event === 'loader/volatile-update') volatileListener = candidate
      else assert.fail(`意外的监听事件：${event}`)
      return () => {
        if (listener === candidate) listener = undefined
        if (volatileListener === candidate) volatileListener = undefined
      }
    },
    effect(create) {
      const cleanup = create()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    provide(name, value) {
      assert.equal(name, 'llmConcurrencyLimit')
      service = value
      return () => {
        service = undefined
      }
    },
    logger: {
      debug(message) {
        logs.push(String(message))
      },
    },
    inject(names, callback) {
      if (names.length === 1 && names[0] === 'commands') {
        callback({
          commands: {
            register(definition) {
              commands.push(definition)
              return () => {}
            },
          },
        })
      }
      return () => {}
    },
  }
  apply(ctx, config)
  return {
    stream(options, next) {
      assert.ok(listener, '插件应已注册 llm/stream 监听器')
      return listener(options, next)
    },
    dispose() {
      for (const cleanup of cleanups.splice(0).reverse()) cleanup()
      listener = undefined
      volatileListener = undefined
      service = undefined
    },
    get listening() {
      return listener !== undefined
    },
    emitConfigChange() {
      assert.ok(volatileListener, '插件应监听 volatile 配置更新')
      volatileListener()
    },
    snapshot() {
      assert.ok(service, '插件应提供只读快照服务')
      return service.snapshot()
    },
    commands,
    logs,
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function gatedStream(label, log, gate) {
  return (async function* () {
    log.push(`start:${label}`)
    try {
      yield `chunk:${label}`
      await gate.promise
      yield `end:${label}`
    } finally {
      log.push(`done:${label}`)
    }
  })()
}

test('同一 provider 按 FIFO 限制并发，其他 provider 互不影响', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const gates = {
    a1: deferred(), a2: deferred(), a3: deferred(), b1: deferred(),
  }

  const a1 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gates.a1)))
  await until(() => log.includes('start:a1'))

  const b1 = collect(harness.stream({ provider: 'beta' }, () => gatedStream('b1', log, gates.b1)))
  await until(() => log.includes('start:b1'))

  const a2 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a2', log, gates.a2)))
  const a3 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a3', log, gates.a3)))
  await nextTurn()
  assert.equal(log.includes('start:a2'), false)
  assert.equal(log.includes('start:a3'), false)

  gates.a1.resolve()
  await a1
  await until(() => log.includes('start:a2'))
  assert.equal(log.includes('start:a3'), false)

  gates.a2.resolve()
  await a2
  await until(() => log.includes('start:a3'))
  assert.equal(log.includes('start:a3'), true)

  gates.a3.resolve()
  gates.b1.resolve()
  await Promise.all([a3, b1])
  assert.deepEqual(
    log.filter(line => line.startsWith('start:')),
    ['start:a1', 'start:b1', 'start:a2', 'start:a3'],
  )
})

test('defaultLimit 用于未列出的 provider，显式 limits 覆盖默认值', async () => {
  const harness = setup({ defaultLimit: 1, limits: { alpha: 2 } })
  const log = []
  const gates = {
    a1: deferred(), a2: deferred(), a3: deferred(), b1: deferred(), b2: deferred(),
  }

  const a1 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gates.a1)))
  const a2 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a2', log, gates.a2)))
  await until(() => log.includes('start:a1') && log.includes('start:a2'))

  const a3 = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a3', log, gates.a3)))
  const b1 = collect(harness.stream({ provider: 'beta' }, () => gatedStream('b1', log, gates.b1)))
  await until(() => log.includes('start:b1'))
  const b2 = collect(harness.stream({ provider: 'beta' }, () => gatedStream('b2', log, gates.b2)))
  await nextTurn()
  assert.equal(log.includes('start:a3'), false)
  assert.equal(log.includes('start:b2'), false)

  gates.a1.resolve()
  await a1
  await until(() => log.includes('start:a3'))
  gates.b1.resolve()
  await b1
  await until(() => log.includes('start:b2'))

  gates.a2.resolve()
  gates.a3.resolve()
  gates.b2.resolve()
  await Promise.all([a2, a3, b2])
})

test('未列出且没有 defaultLimit 的 provider 不受限制', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const gate = deferred()
  const next = async function* () {
    log.push('start')
    await gate.promise
    yield 'done'
  }
  const first = collect(harness.stream({ provider: 'beta' }, next))
  const second = collect(harness.stream({ provider: 'beta' }, next))
  await until(() => log.length === 2)
  gate.resolve()
  assert.deepEqual(await Promise.all([first, second]), [['done'], ['done']])
})

test('可选上限显式为 null 时按未设置处理', async () => {
  const harness = setup({ defaultLimit: null, limits: { alpha: null } })
  const log = []
  const gate = deferred()
  const next = async function* () {
    log.push('start')
    await gate.promise
    yield 'done'
  }
  const first = collect(harness.stream({ provider: 'alpha' }, next))
  const second = collect(harness.stream({ provider: 'alpha' }, next))
  await until(() => log.length === 2)
  gate.resolve()
  await Promise.all([first, second])
})

test('排队时取消会移出队列，已经取消的请求不会启动 provider 调用', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const gate = deferred()
  const first = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gate)))
  await until(() => log.includes('start:a1'))

  const queuedController = new AbortController()
  const queued = collect(harness.stream(
    { provider: 'alpha', signal: queuedController.signal },
    () => gatedStream('a2', log, deferred()),
  ))
  await nextTurn()
  queuedController.abort(new Error('排队取消'))
  await assert.rejects(queued, /排队取消/)

  const readyController = new AbortController()
  readyController.abort(new Error('提前取消'))
  const alreadyAborted = collect(harness.stream(
    { provider: 'alpha', signal: readyController.signal },
    () => gatedStream('a4', log, deferred()),
  ))
  await assert.rejects(alreadyAborted, /提前取消/)

  const nextGate = deferred()
  const nextRequest = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('a3', log, nextGate),
  ))
  await nextTurn()
  assert.deepEqual(log.filter(line => line.startsWith('start:')), ['start:a1'])

  gate.resolve()
  await first
  await until(() => log.includes('start:a3'))
  nextGate.resolve()
  await nextRequest
  assert.equal(log.includes('start:a2'), false)
  assert.equal(log.includes('start:a4'), false)
})

test('流抛错或同步失败后仍会释放名额', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const failureGate = deferred()
  const failing = collect(harness.stream({ provider: 'alpha' }, async function* () {
    log.push('start:fail')
    await failureGate.promise
    throw new Error('boom')
  }))
  await until(() => log.includes('start:fail'))
  failureGate.resolve()
  await assert.rejects(failing, /boom/)

  const syncFailure = collect(harness.stream({ provider: 'alpha' }, () => {
    log.push('start:sync')
    throw new Error('sync boom')
  }))
  await assert.rejects(syncFailure, /sync boom/)

  const gate = deferred()
  const ok = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('ok', log, gate)))
  await until(() => log.includes('start:ok'))
  gate.resolve()
  assert.deepEqual(await ok, ['chunk:ok', 'end:ok'])
  assert.deepEqual(
    log.filter(line => line.startsWith('start:')),
    ['start:fail', 'start:sync', 'start:ok'],
  )
})

test('消费者提前关闭流会释放名额', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const firstGate = deferred()
  const iterator = harness.stream(
    { provider: 'alpha' },
    () => gatedStream('first', log, firstGate),
  )[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value, 'chunk:first')

  const secondGate = deferred()
  const second = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('second', log, secondGate),
  ))
  await nextTurn()
  assert.equal(log.includes('start:second'), false)

  await iterator.return()
  await until(() => log.includes('start:second'))
  secondGate.resolve()
  await second
})

test('收到 finish 分片但流尚未结束时不会提前释放名额', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const tail = deferred()
  const first = harness.stream({ provider: 'alpha' }, async function* () {
    log.push('start:first')
    yield 'finish'
    await tail.promise
  })[Symbol.asyncIterator]()
  assert.equal((await first.next()).value, 'finish')

  const secondGate = deferred()
  const second = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('second', log, secondGate),
  ))
  await nextTurn()
  assert.equal(log.includes('start:second'), false)

  tail.resolve()
  assert.deepEqual(await first.next(), { value: undefined, done: true })
  await until(() => log.includes('start:second'))
  secondGate.resolve()
  await second
})

test('只读快照和 debug 日志反映当前占用、排队数与限额', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const gates = { a1: deferred(), a2: deferred(), a3: deferred() }
  assert.deepEqual(harness.snapshot(), {
    scheduling: 'fifo',
    defaultLimit: null,
    defaultRpm: null,
    defaultTpm: null,
    providers: [{ provider: 'alpha', limit: 1, rpmLimit: null, rpmUsed: 0, tpmLimit: null, tpmUsed: 0, tpmReserved: 0, active: 0, queued: 0, oldestWaitMs: null }],
  })

  const first = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('a1', log, gates.a1),
  ))
  await until(() => log.includes('start:a1'))
  assert.equal(harness.snapshot().providers[0].active, 1)

  const second = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('a2', log, gates.a2),
  ))
  const third = collect(harness.stream(
    { provider: 'alpha' },
    () => gatedStream('a3', log, gates.a3),
  ))
  await until(() => harness.snapshot().providers[0].queued === 2)
  const snapshot = harness.snapshot().providers[0]
  assert.equal(snapshot.limit, 1)
  assert.equal(snapshot.active, 1)
  assert.equal(snapshot.queued, 2)
  assert.ok(snapshot.oldestWaitMs >= 0)

  gates.a1.resolve()
  await first
  await until(() => log.includes('start:a2'))
  gates.a2.resolve()
  await second
  await until(() => log.includes('start:a3'))
  gates.a3.resolve()
  await third
  assert.deepEqual(harness.snapshot().providers[0], {
    provider: 'alpha', limit: 1, rpmLimit: null, rpmUsed: 0, tpmLimit: null, tpmUsed: 0, tpmReserved: 0, active: 0, queued: 0, oldestWaitMs: null,
  })

  assert.ok(harness.logs.some(line => line.includes('queued provider=alpha')))
  assert.ok(harness.logs.some(line => line.includes('acquired provider=alpha')))
  assert.ok(harness.logs.some(line => line.includes('released provider=alpha')))
})

test('volatile 限额更新会立即唤醒排队请求，并阻止降低上限后的超额启动', async () => {
  const defaultLimit = volatileCell(1)
  const limits = volatileCell({})
  const harness = setup({ defaultLimit, limits })
  const log = []
  const gates = {
    a1: deferred(), a2: deferred(), a3: deferred(), a4: deferred(),
  }

  const first = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gates.a1)))
  await until(() => log.includes('start:a1'))
  const second = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a2', log, gates.a2)))
  const third = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a3', log, gates.a3)))
  await until(() => harness.snapshot().providers[0].queued === 2)

  defaultLimit.set(2)
  harness.emitConfigChange()
  await until(() => log.includes('start:a2'))
  assert.equal(harness.snapshot().providers[0].active, 2)
  assert.equal(harness.snapshot().providers[0].queued, 1)
  assert.equal(harness.snapshot().providers[0].limit, 2)

  defaultLimit.set(undefined)
  harness.emitConfigChange()
  await until(() => log.includes('start:a3'))
  assert.equal(harness.snapshot().providers[0].active, 3)
  assert.equal(harness.snapshot().providers[0].limit, null)

  defaultLimit.set(1)
  harness.emitConfigChange()
  const fourth = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a4', log, gates.a4)))
  await until(() => harness.snapshot().providers[0].queued === 1)
  assert.equal(log.includes('start:a4'), false)

  gates.a1.resolve()
  await first
  await nextTurn()
  assert.equal(log.includes('start:a4'), false)
  gates.a2.resolve()
  await second
  await nextTurn()
  assert.equal(log.includes('start:a4'), false)

  gates.a3.resolve()
  await third
  await until(() => log.includes('start:a4'))
  gates.a4.resolve()
  await fourth
  assert.equal(harness.snapshot().providers[0].active, 0)
  assert.equal(harness.snapshot().providers[0].queued, 0)
})

test('fair 模式优先交互请求并按会话轮转', async () => {
  const harness = setup({ limits: { alpha: 1 }, scheduling: 'fair' })
  const log = []
  const gates = {
    a1: deferred(), a2: deferred(), a3: deferred(), b1: deferred(), bg: deferred(),
  }
  const start = (label, sessionId, extra = {}) => collect(harness.stream(
    { provider: 'alpha', sessionId, ...extra },
    () => gatedStream(label, log, gates[label]),
  ))

  const a1 = start('a1', 'A')
  await until(() => log.includes('start:a1'))
  const bg = start('bg', 'B', { purpose: 'compaction' })
  const a2 = start('a2', 'A')
  const a3 = start('a3', 'A')
  const b1 = start('b1', 'B')
  await until(() => harness.snapshot().providers[0].queued === 4)

  gates.a1.resolve()
  await a1
  await until(() => log.includes('start:b1'))
  assert.equal(log.includes('start:bg'), false)
  assert.equal(log.includes('start:a2'), false)

  gates.b1.resolve()
  await b1
  await until(() => log.includes('start:a2'))
  assert.equal(log.includes('start:bg'), false)
  assert.equal(log.includes('start:a3'), false)

  gates.a2.resolve()
  await a2
  await until(() => log.includes('start:a3'))
  assert.equal(log.includes('start:bg'), false)

  gates.a3.resolve()
  await a3
  await until(() => log.includes('start:bg'))
  gates.bg.resolve()
  await bg
})

test('/llm-concurrency 命令返回当前调度、限额与排队状态', async () => {
  const harness = setup({ defaultLimit: 2, limits: { alpha: 1 } })
  const [command] = harness.commands
  assert.ok(command, '存在 commands 服务时应注册 /llm-concurrency')
  assert.equal(command.name, 'llm-concurrency')

  let result = command.handler({})
  assert.equal(result.kind, 'success')
  assert.match(result.text, /scheduling=fifo/)
  assert.match(result.text, /defaultLimit=2/)
  assert.match(result.text, /alpha: limit=1, active=0, queued=0, oldestWait=-/)

  const log = []
  const gates = { a1: deferred(), a2: deferred() }
  const first = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gates.a1)))
  await until(() => log.includes('start:a1'))
  const second = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a2', log, gates.a2)))
  await until(() => harness.snapshot().providers[0].queued === 1)

  result = command.handler({})
  assert.match(result.text, /alpha: limit=1, active=1, queued=1, oldestWait=\d+ms/)

  gates.a1.resolve()
  await first
  await until(() => log.includes('start:a2'))
  gates.a2.resolve()
  await second
})

test('插件卸载时放行排队请求，活跃请求继续，之后的流不再等待旧队列', async () => {
  const harness = setup({ limits: { alpha: 1 } })
  const log = []
  const gates = { a1: deferred(), a2: deferred(), a3: deferred(), late: deferred() }
  const first = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a1', log, gates.a1)))
  await until(() => log.includes('start:a1'))
  const second = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a2', log, gates.a2)))
  const third = collect(harness.stream({ provider: 'alpha' }, () => gatedStream('a3', log, gates.a3)))
  await until(() => harness.snapshot().providers[0].queued === 2)

  const lateIterable = harness.stream({ provider: 'alpha' }, () => gatedStream('late', log, gates.late))
  harness.dispose()
  assert.equal(harness.listening, false)

  await until(() => log.includes('start:a2') && log.includes('start:a3'))
  const late = collect(lateIterable)
  await until(() => log.includes('start:late'))

  gates.a1.resolve()
  gates.a2.resolve()
  gates.a3.resolve()
  gates.late.resolve()
  await Promise.all([first, second, third, late])
})

test('配置非法时插件在注册监听前失败', () => {
  const invalid = [
    { limits: { alpha: 0 } },
    { limits: { alpha: 1.5 } },
    { limits: { alpha: Number.POSITIVE_INFINITY } },
    { limits: { alpha: '2' } },
    { limits: [] },
    { limits: { ' ': 1 } },
    { defaultLimit: -1 },
    { defaultTpm: -1 },
    { tpmLimits: { alpha: 1.5 } },
    { defaultRpm: 0 },
    { rpmLimits: { alpha: 1.5 } },
    { rpmLimits: { ' ': 1 } },
    { rpmLimits: [] },
    { perModel: { alpha: 'true' } },
    { perModel: { alpha: null } },
    { perModel: { ' ': true } },
    { scheduling: 'lifo' },
    { unknown: true },
  ]
  for (const config of invalid) {
    assert.throws(() => setup(config, { preference: 'zh-CN' }), /正整数|必须|不能为空|未知配置字段/)
  }
})

test('插件卸载时撤销 llm/stream 监听', () => {
  const harness = setup({ limits: { alpha: 1 } })
  assert.equal(harness.listening, true)
  harness.dispose()
  assert.equal(harness.listening, false)
})

test('RPM 按 provider 滚动计数，流结束不退还额度，错开的请求分别到期', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const harness = setup({ defaultRpm: 1, rpmLimits: { alpha: 2 } })
  const run = provider => collect(harness.stream({ provider }, () => ['ok']))
  await run('alpha')
  t.mock.timers.tick(10_000)
  await Promise.all([run('alpha'), run('beta')])
  const waiting = [run('alpha'), run('alpha'), run('beta')]
  const status = () => harness.snapshot().providers.map(p => [p.provider, p.rpmUsed, p.queued])
  assert.match(harness.commands[0].handler().text, /defaultRpm=1[\s\S]*rpm=2\/2/)
  t.mock.timers.tick(49_999)
  await nextTurn()
  assert.deepEqual(status(), [['alpha', 2, 2], ['beta', 1, 1]])
  t.mock.timers.tick(1)
  await nextTurn()
  assert.deepEqual(status(), [['alpha', 2, 1], ['beta', 1, 1]])
  t.mock.timers.tick(10_000)
  await Promise.all(waiting)
  t.mock.timers.tick(60_000)
  assert.deepEqual(status(), [['alpha', 0, 0], ['beta', 0, 0]])
})

test('并发和 RPM 同时满足才启动，排队或放行后启动前取消不计次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const harness = setup({ defaultLimit: 1, defaultRpm: 1 })
  const hold = deferred()
  const run = signal => collect(harness.stream({ provider: 'a', signal }, () => gatedStream('a', [], hold)))
  const aborted = new AbortController()
  const cancelled = run(aborted.signal)
  aborted.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const first = run()
  const controller = new AbortController()
  const queued = run(controller.signal)
  const second = run()
  controller.abort()
  await assert.rejects(queued, { name: 'AbortError' })
  assert.equal(harness.snapshot().providers[0].rpmUsed, 1)
  t.mock.timers.tick(60_000)
  assert.equal(harness.snapshot().providers[0].queued, 1)
  hold.resolve()
  await Promise.all([first, second])
  assert.equal(harness.snapshot().providers[0].rpmUsed, 1)
})

test('同时到达的请求预留 RPM，失败计次，热更新和卸载唤醒队列', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const defaultRpm = volatileCell(1)
  const rpmLimits = volatileCell({})
  const harness = setup({ defaultRpm, rpmLimits })
  const run = () => collect(harness.stream({ provider: 'a' }, () => ['ok']))
  const failure = collect(harness.stream({ provider: 'a' }, () => { throw new Error('failed') }))
  const second = run()
  const third = run()
  await assert.rejects(failure, /failed/)
  assert.equal(harness.snapshot().providers[0].queued, 2)
  t.mock.timers.tick(1000)
  rpmLimits.set({ a: 2 })
  harness.emitConfigChange()
  await second
  rpmLimits.set({})
  harness.emitConfigChange()
  t.mock.timers.tick(59_000)
  assert.equal(harness.snapshot().providers[0].queued, 1)
  defaultRpm.set(undefined)
  harness.emitConfigChange()
  await third
  defaultRpm.set(1)
  harness.emitConfigChange()
  await run()
  const waiting = run()
  assert.equal(harness.snapshot().providers[0].queued, 1)
  harness.dispose()
  await waiting
})

test('TPM 同步预留，长流结束后按最后一份 usage 结算，超额满 60 秒后恢复', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const harness = setup({ defaultTpm: 5000, tpmLimits: { b: 8000 } })
  const status = () => harness.snapshot().providers[0]
  const end = deferred()
  const first = collect(harness.stream({ provider: 'a' }, async function* () {
    yield { type: 'usage', usage: { totalTokens: 100 } }
    await end.promise
    yield { type: 'usage', usage: { inputTokens: 2000, outputTokens: 1000, reasoningTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 100 } }
  }))
  const second = collect(harness.stream({ provider: 'a' }, () => [{ type: 'usage', usage: { totalTokens: 42 } }]))
  await collect(harness.stream({ provider: 'b', maxTokens: 10 }, () => []))
  assert.equal(harness.snapshot().providers[1].tpmLimit, 8000)
  assert.equal(status().queued, 1)
  assert.equal(status().tpmReserved, 4097)
  t.mock.timers.tick(70_000)
  assert.equal(status().tpmReserved, 4097)
  end.resolve()
  await first
  assert.match(harness.commands[0].handler().text, /tpm=5100\/5000, used=5100, reserved=0, available=0/)
  t.mock.timers.tick(59_999)
  assert.equal(status().queued, 1)
  t.mock.timers.tick(1)
  await second
  assert.equal(status().tpmUsed, 42)
})

test('TPM 校正立即唤醒队列，失败无 usage 时保留预估，取消队首后重试下一项', async () => {
  const harness = setup({ defaultTpm: 5000 })
  const status = () => harness.snapshot().providers[0]
  const first = collect(harness.stream({ provider: 'a' }, () => [{ type: 'usage', usage: { totalTokens: 100 } }]))
  const failed = collect(harness.stream({ provider: 'a' }, () => { throw new Error('offline') }))
  assert.equal(status().queued, 1)
  await Promise.all([first, assert.rejects(failed, /offline/)])
  assert.equal(status().tpmUsed, 4197)
  const controller = new AbortController()
  const big = collect(harness.stream({ provider: 'a', signal: controller.signal }, () => []))
  const small = collect(harness.stream({ provider: 'a', maxTokens: 10 }, () => []))
  assert.equal(status().queued, 2)
  controller.abort()
  await assert.rejects(big, /abort/i)
  await small
  assert.equal(status().tpmUsed, 4208)
})

test('TPM 拒绝超大请求，不阻塞后续请求，热更新保留用量，关闭清零', async () => {
  const defaultTpm = volatileCell(5000)
  const harness = setup({ defaultTpm, defaultLimit: 1, defaultRpm: 2 })
  const run = options => collect(harness.stream({ provider: 'a', ...options }, () => []))
  const status = () => harness.snapshot().providers[0]
  await assert.rejects(run({ system: '中'.repeat(1000) }), /exceed TPM/)
  const controller = new AbortController()
  const cancelled = run({ signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, /abort/i)
  assert.equal(status().tpmReserved, 0)
  assert.equal(status().tpmUsed, 0)
  await run()
  const waiting = run()
  assert.equal(status().queued, 1)
  defaultTpm.set(9000)
  harness.emitConfigChange()
  await waiting
  assert.equal(status().tpmUsed, 8194)
  assert.equal(status().rpmUsed, 2)
  defaultTpm.set(undefined)
  harness.emitConfigChange()
  assert.equal(status().tpmUsed, 0)
})

test('命令和错误跟随 DSH 语言偏好，未知语言回退英文', async () => {
  const locale = { preference: 'zh-Hans' }
  const harness = setup({ defaultTpm: 10 }, locale)
  const command = harness.commands[0]
  assert.match(command.description, /排队状态/)
  assert.match(command.handler().text, /默认 TPM=10.*\n当前进程/)
  const run = () => collect(harness.stream({ provider: 'a' }, () => []))
  await assert.rejects(run(), /超过 TPM 上限 10/)
  assert.match(command.handler().text, /已结算=0，已预留=0，可用=10/)
  locale.preference = 'fr'
  assert.match(command.handler().text, /defaultTpm=10/)
  await assert.rejects(run(), /exceed TPM limit 10/)
  assert.throws(() => setup({ defaultLimit: 0 }), /positive integer/)
})

test('切换模式保留在途、待启动、排队和取消信息，合并后按到达顺序放行', async () => {
  const perModel = volatileCell({})
  const h = setup({ defaultLimit: 1, defaultRpm: 10, defaultTpm: 50000, perModel })
  const status = () => h.snapshot().providers[0]
  const toggle = enabled => {
    perModel.set({ p: enabled })
    h.emitConfigChange()
  }
  const log = []
  const hold = deferred()
  const run = (model, id, signal) => collect(h.stream({ provider: 'p', model, signal }, async function* () {
    log.push(id)
    await hold.promise
    yield { type: 'usage', usage: { totalTokens: 100 } }
  }))
  const a = run('a', 1)
  const b = run('b', 2)
  const controller = new AbortController()
  const cancelled = run('a', 3, controller.signal)
  const b2 = run('b', 4)
  const a2 = run('a', 5)
  assert.equal(status().queued, 4)
  toggle(true)
  assert.equal(status().active, 2)
  assert.equal(status().queued, 3)
  await nextTurn()
  assert.deepEqual(log, [1, 2])
  assert.deepEqual(status().models.map(m => [m.model, m.rpmUsed, m.tpmReserved]), [['a', 1, 4097], ['b', 1, 4097]])
  toggle(false)
  controller.abort(new Error('cancel'))
  await assert.rejects(cancelled, /cancel/)
  assert.equal(status().queued, 2)
  assert.equal(status().tpmReserved, 8194)
  hold.resolve()
  await Promise.all([a, b, a2, b2])
  assert.deepEqual(log, [1, 2, 4, 5])
  assert.equal(status().active, 0)
  assert.equal(status().tpmReserved, 0)
  toggle(true)
  assert.deepEqual(status().models.map(m => [m.rpmUsed, m.tpmUsed]), [[2, 200], [2, 200]])
  assert.match(h.commands[0].handler().text, /p \[per model\][\s\S]*a: limit=1[\s\S]*b: limit=1/)
  perModel.set({ p: 1 })
  assert.throws(() => h.emitConfigChange(), /boolean/)
  assert.equal(status().perModel, true)
})

for (const dimension of ['defaultRpm', 'defaultTpm']) {
  test(`${dimension} 独立额度耗尽不影响其他模型，合并后等待所有超额记录到期`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    const perModel = volatileCell({ p: true })
    const h = setup({ perModel, [dimension]: dimension === 'defaultRpm' ? 1 : 5000 })
    const run = model => collect(h.stream({ provider: 'p', model }, () => ['ok']))
    await run('a')
    const second = run('a')
    t.mock.timers.tick(10000)
    await run('b')
    perModel.set({})
    h.emitConfigChange()
    t.mock.timers.tick(59999)
    await nextTurn()
    assert.equal(h.snapshot().providers[0].queued, 1)
    t.mock.timers.tick(1)
    await second
    assert.equal(h.snapshot().providers[0].queued, 0)
  })
}

test('fair 独立队列区分未知模型和同名字符串，其他供应商仍共享', async () => {
  const h = setup({ defaultLimit: 1, scheduling: 'fair', perModel: { p: true, q: false } })
  const hold = deferred()
  const log = []
  const run = (provider, model, id, purpose) => collect(h.stream(
    { provider, model, sessionId: id, purpose }, () => gatedStream(id, log, hold),
  ))
  const jobs = [
    run('p', undefined, 'first'), run('p', '', 'bg', 'title'), run('p', null, 'interactive'),
    run('p', 'null', 'named'), run('q', 'null', 'other'), run('q', 'b', 'shared'),
  ]
  await nextTurn()
  assert.deepEqual(h.snapshot().providers.map(p => [p.active, p.queued]), [[2, 2], [1, 1]])
  assert.match(h.commands[0].handler().text, /Unknown model/)
  hold.resolve()
  await Promise.all(jobs)
  assert.ok(log.indexOf('start:interactive') < log.indexOf('start:bg'))
})
