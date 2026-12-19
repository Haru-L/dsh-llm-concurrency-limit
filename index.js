/**
 * 按 DSH provider 路由限制同时进行的模型请求。超过上限的请求在 provider
 * 自己的 FIFO 队列中等待；失败重试由 DSH 的 llm-retry 插件负责。
 */

import z from '@deepseek-ai/schemastery'

export const name = 'llm-concurrency-limit'
export const inject = ['llm']

const createPositiveLimit = () => z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)

export const Config = z.object({
  defaultLimit: createPositiveLimit().volatile(),
  limits: z.dict(createPositiveLimit()).default({}).volatile(),
  scheduling: z.union(['fifo', 'fair']).default('fifo').volatile(),
})

function readLimit(label, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} 必须是正整数`)
  }
  return value
}

function unwrapConfigValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
}

function resolveConfig(input) {
  const config = input ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('配置必须是对象')
  }
  for (const key of Object.keys(config)) {
    if (key !== 'limits' && key !== 'defaultLimit' && key !== 'scheduling') {
      throw new TypeError(`未知配置字段 "${key}"`)
    }
  }

  const defaultLimit = unwrapConfigValue(config.defaultLimit)
  const rawLimits = unwrapConfigValue(config.limits) ?? {}
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    throw new TypeError('limits 必须是以 provider ID 为键的对象')
  }

  const limits = new Map()
  for (const [provider, rawValue] of Object.entries(rawLimits)) {
    if (provider.trim() === '') {
      throw new TypeError('limits 的 provider ID 不能为空')
    }
    if (rawValue == null) continue
    limits.set(provider, readLimit(`limits[${JSON.stringify(provider)}]`, rawValue))
  }
  const scheduling = unwrapConfigValue(config.scheduling) ?? 'fifo'
  if (scheduling !== 'fifo' && scheduling !== 'fair') {
    throw new TypeError('scheduling 必须是 "fifo" 或 "fair"')
  }
  return {
    defaultLimit: defaultLimit == null ? undefined : readLimit('defaultLimit', defaultLimit),
    limits,
    scheduling,
  }
}

function makeGate() {
  return { active: 0, waiters: [], lastSessionId: null }
}

function createLimiter(readConfig, logger) {
  const gates = new Map()
  let disposed = false
  const debug = (message, ...args) => {
    if (typeof logger?.debug === 'function') logger.debug(message, ...args)
  }

  function limitFor(provider) {
    const { defaultLimit, limits } = readConfig()
    return limits.get(provider) ?? defaultLimit
  }

  function gateFor(provider) {
    let gate = gates.get(provider)
    if (gate === undefined) {
      gate = makeGate()
      gates.set(provider, gate)
    }
    return gate
  }

  function makeRelease(provider, gate) {
    let released = false
    return () => {
      if (released) return
      released = true
      gate.active -= 1
      debug(`llm-concurrency-limit: released provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
      pump(provider, gate)
    }
  }

  function takeNext(gate) {
    if (readConfig().scheduling !== 'fair') return gate.waiters.shift()
    let candidates = gate.waiters.filter(waiter => waiter.priority === 0)
    if (candidates.length === 0) candidates = gate.waiters
    if (candidates.length === 0) return undefined
    const waiter = candidates.find(candidate => candidate.sessionId !== gate.lastSessionId) ?? candidates[0]
    gate.waiters.splice(gate.waiters.indexOf(waiter), 1)
    return waiter
  }

  function pump(provider, gate) {
    const limit = limitFor(provider) ?? Number.POSITIVE_INFINITY
    while (gate.active < limit && gate.waiters.length > 0) {
      const waiter = takeNext(gate)
      if (waiter === undefined) break
      if (waiter.signal?.aborted) {
        waiter.reject(waiter.signal.reason)
        continue
      }
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      gate.active += 1
      gate.lastSessionId = waiter.sessionId
      waiter.resolve(makeRelease(provider, gate))
    }
  }

  function acquire(provider, gate, limit, { signal, sessionId, priority }) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (gate.waiters.length === 0 && gate.active < limit) {
      gate.active += 1
      gate.lastSessionId = sessionId
      return Promise.resolve(makeRelease(provider, gate))
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve, reject, signal, onAbort: undefined,
        enqueuedAt: Date.now(), sessionId, priority,
      }
      waiter.onAbort = () => {
        const index = gate.waiters.indexOf(waiter)
        if (index === -1) return
        gate.waiters.splice(index, 1)
        debug(`llm-concurrency-limit: aborted provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
        reject(signal.reason)
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      gate.waiters.push(waiter)
      debug(`llm-concurrency-limit: queued provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
    })
  }

  async function* runLimited(provider, gate, options, next) {
    const limit = disposed ? undefined : limitFor(provider)
    if (limit === undefined) {
      for await (const chunk of next()) yield chunk
      return
    }

    const signal = options.signal
    const startedAt = Date.now()
    const release = await acquire(provider, gate, limit, {
      signal,
      sessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
      priority: options.purpose === undefined ? 0 : 1,
    })
    try {
      signal?.throwIfAborted()
      debug(`llm-concurrency-limit: acquired provider=${provider} waitedMs=${Date.now() - startedAt} active=${gate.active} queued=${gate.waiters.length}`)
      for await (const chunk of next()) {
        yield chunk
      }
    } finally {
      release()
    }
  }

  function intercept(options, next) {
    const provider = options?.provider
    if (typeof provider !== 'string') return next()
    if (disposed) return next()
    if (limitFor(provider) === undefined) return next()
    return runLimited(provider, gateFor(provider), options, next)
  }

  function handleConfigChange() {
    if (disposed) return
    for (const [provider, gate] of gates) pump(provider, gate)
  }

  function releaseQueued() {
    if (disposed) return
    disposed = true
    let count = 0
    for (const [provider, gate] of gates) {
      while (gate.waiters.length > 0) {
        const waiter = gate.waiters.shift()
        if (waiter.signal?.aborted) {
          waiter.reject(waiter.signal.reason)
          continue
        }
        waiter.signal?.removeEventListener('abort', waiter.onAbort)
        gate.active += 1
        gate.lastSessionId = waiter.sessionId
        waiter.resolve(makeRelease(provider, gate))
        count += 1
      }
    }
    if (count > 0) debug(`llm-concurrency-limit: released queued requests on dispose count=${count}`)
  }

  function snapshot() {
    const { defaultLimit, limits, scheduling } = readConfig()
    const providers = new Set([...limits.keys(), ...gates.keys()])
    return {
      scheduling,
      defaultLimit: defaultLimit ?? null,
      providers: [...providers].sort().map(provider => {
        const gate = gates.get(provider)
        const waiters = gate?.waiters ?? []
        return {
          provider,
          limit: limits.get(provider) ?? defaultLimit ?? null,
          active: gate?.active ?? 0,
          queued: waiters.length,
          oldestWaitMs: waiters.length === 0 ? null : Math.max(0, Date.now() - waiters[0].enqueuedAt),
        }
      }),
    }
  }

  return { intercept, handleConfigChange, releaseQueued, snapshot }
}

function formatSnapshot(snapshot) {
  const lines = [
    `LLM concurrency: scheduling=${snapshot.scheduling}, defaultLimit=${snapshot.defaultLimit ?? 'unlimited'}`,
  ]
  if (snapshot.providers.length === 0) {
    lines.push('No provider activity in this process.')
    return lines.join('\n')
  }
  for (const provider of snapshot.providers) {
    lines.push(
      `${provider.provider}: limit=${provider.limit ?? 'unlimited'}, active=${provider.active},`
      + ` queued=${provider.queued}, oldestWait=${provider.oldestWaitMs === null ? '-' : `${provider.oldestWaitMs}ms`}`,
    )
  }
  return lines.join('\n')
}

/**
 * 在 llm/stream 瀑布式拦截点包一层按 provider 的排队器。没有配置上限时直接
 * 透传原流，不改变调用行为。配置字段是 volatile 引用，修改上限会原地生效。
 */
export function apply(ctx, config) {
  const readConfig = () => resolveConfig(config)
  readConfig()
  const limiter = createLimiter(readConfig, ctx.logger)

  ctx.provide('llmConcurrencyLimit', Object.freeze({
    snapshot: () => limiter.snapshot(),
  }))
  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      name: 'llm-concurrency',
      description: 'Show model request concurrency and queue status',
      handler: () => ({ kind: 'success', text: formatSnapshot(limiter.snapshot()) }),
    })
  })
  ctx.effect(() => {
    const disposeStream = ctx.on('llm/stream', (options, next) => limiter.intercept(options, next))
    const disposeConfig = ctx.on('loader/volatile-update', () => limiter.handleConfigChange())
    return () => {
      disposeStream()
      disposeConfig()
      limiter.releaseQueued()
    }
  })
}
