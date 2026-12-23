/**
 * 按 DSH provider 路由限制模型请求并发数、RPM 和 TPM。超过上限的请求在 provider
 * 自己的队列中等待；失败重试由 DSH 的 llm-retry 插件负责。
 */

import z from '@deepseek-ai/schemastery'
import en from './locale/en.json' with { type: 'json' }
import zh from './locale/zh.json' with { type: 'json' }

export const name = 'llm-concurrency-limit'
export const inject = ['llm']

const createPositiveLimit = () => z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)

export const Config = z.object({
  defaultLimit: createPositiveLimit().volatile(),
  limits: z.dict(createPositiveLimit()).default({}).volatile(),
  defaultRpm: createPositiveLimit().volatile(),
  defaultTpm: createPositiveLimit().volatile(),
  rpmLimits: z.dict(createPositiveLimit()).default({}).volatile(),
  tpmLimits: z.dict(createPositiveLimit()).default({}).volatile(),
  scheduling: z.union(['fifo', 'fair']).default('fifo').volatile(),
})

function hostMessages(ctx) {
  const settings = ctx.get?.('settings')?.describe({ redactSecrets: true })
  const preference = settings?.find(item => item.ns === 'locale')?.value?.preference
  const locale = preference ?? Intl.DateTimeFormat().resolvedOptions().locale
  return /^zh(?:-|$)/i.test(locale) ? zh.host : en.host
}

function format(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, key) => values[key])
}

function readLimit(label, value, messages) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(format(messages().positive, { label }))
  }
  return value
}

function unwrapConfigValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
}

function readLimits(label, input, messages) {
  const rawLimits = unwrapConfigValue(input) ?? {}
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    throw new TypeError(format(messages().mapping, { label }))
  }

  const limits = new Map()
  for (const [provider, rawValue] of Object.entries(rawLimits)) {
    if (provider.trim() === '') {
      throw new TypeError(format(messages().emptyId, { label }))
    }
    if (rawValue == null) continue
    limits.set(provider, readLimit(`${label}[${JSON.stringify(provider)}]`, rawValue, messages))
  }
  return limits
}

function resolveConfig(input, messages) {
  const config = input ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError(messages().config)
  }
  for (const key of Object.keys(config)) {
    if (!['limits', 'defaultLimit', 'rpmLimits', 'defaultRpm', 'tpmLimits', 'defaultTpm', 'scheduling'].includes(key)) {
      throw new TypeError(format(messages().unknown, { key }))
    }
  }

  const defaultLimit = unwrapConfigValue(config.defaultLimit)
  const defaultRpm = unwrapConfigValue(config.defaultRpm)
  const defaultTpm = unwrapConfigValue(config.defaultTpm)
  const scheduling = unwrapConfigValue(config.scheduling) ?? 'fifo'
  if (scheduling !== 'fifo' && scheduling !== 'fair') {
    throw new TypeError(messages().scheduling)
  }
  return {
    defaultLimit: defaultLimit == null ? undefined : readLimit('defaultLimit', defaultLimit, messages),
    limits: readLimits('limits', config.limits, messages),
    defaultRpm: defaultRpm == null ? undefined : readLimit('defaultRpm', defaultRpm, messages),
    defaultTpm: defaultTpm == null ? undefined : readLimit('defaultTpm', defaultTpm, messages),
    rpmLimits: readLimits('rpmLimits', config.rpmLimits, messages),
    tpmLimits: readLimits('tpmLimits', config.tpmLimits, messages),
    scheduling,
  }
}

const minuteMs = 60_000

function expireStarts(gate, now) {
  let expired = 0
  while (expired < gate.starts.length && gate.starts[expired] <= now - minuteMs) expired += 1
  if (expired) gate.starts.splice(0, expired)
}

function estimateTokens({ system, messages, tools, maxTokens }) {
  // 拦截点没有最终的 provider 请求体，按 UTF-8 字节估算文本及工具定义。
  const input = JSON.stringify({ system, messages, tools })
  const output = Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, 4096) : 4096
  return Math.ceil(Buffer.byteLength(input) / 3) + output
}

function usageTokens(usage) {
  const valid = value => Number.isSafeInteger(value) && value >= 0
  if (valid(usage?.totalTokens) && usage.totalTokens > 0) return usage.totalTokens
  const parts = [usage?.inputTokens, usage?.outputTokens, usage?.cacheReadTokens ?? 0, usage?.cacheWriteTokens ?? 0]
  if (!parts.every(valid)) return undefined
  return parts.reduce((sum, value) => sum + value, 0) || undefined
}

function expireTokens(tokens, now) {
  let expired = 0
  while (expired < tokens.records.length && tokens.records[expired].time <= now - minuteMs) {
    tokens.used -= tokens.records[expired++].amount
  }
  if (expired) tokens.records.splice(0, expired)
}

function makeGate() {
  return { active: 0, starts: [], pending: 0, timer: undefined, waiters: [], lastSessionId: null }
}

function createLimiter(readConfig, logger, messages) {
  const gates = new Map()
  let disposed = false
  const debug = (message, ...args) => {
    if (typeof logger?.debug === 'function') logger.debug(message, ...args)
  }

  function limitsFor(provider) {
    const { defaultLimit, limits, defaultRpm, rpmLimits, defaultTpm, tpmLimits } = readConfig()
    const limit = limits.get(provider) ?? defaultLimit
    const rpm = rpmLimits.get(provider) ?? defaultRpm
    const tpm = tpmLimits.get(provider) ?? defaultTpm
    if (limit !== undefined || rpm !== undefined || tpm !== undefined) return { limit, rpm, tpm }
  }

  function gateFor(provider) {
    let gate = gates.get(provider)
    if (gate === undefined) {
      gate = makeGate()
      gates.set(provider, gate)
    }
    return gate
  }

  function peekNext(gate) {
    if (readConfig().scheduling !== 'fair') return gate.waiters[0]
    let candidates = gate.waiters.filter(waiter => waiter.priority === 0)
    if (candidates.length === 0) candidates = gate.waiters
    return candidates.find(candidate => candidate.sessionId !== gate.lastSessionId) ?? candidates[0]
  }

  function dequeue(gate, waiter) {
    gate.waiters.splice(gate.waiters.indexOf(waiter), 1)
    waiter.signal?.removeEventListener('abort', waiter.onAbort)
  }

  function pump(provider, gate) {
    clearTimeout(gate.timer)
    gate.timer = undefined
    if (disposed) return
    const { limit = Infinity, rpm, tpm } = limitsFor(provider) ?? {}
    const now = Date.now()
    if (rpm === undefined) gate.starts.length = 0
    else expireStarts(gate, now)
    if (tpm === undefined) gate.tokens = undefined
    else {
      gate.tokens ??= { used: 0, reserved: 0, records: [] }
      expireTokens(gate.tokens, now)
    }
    const tokens = gate.tokens
    while (gate.active < limit && gate.waiters.length > 0) {
      // 已放行但尚未恢复执行的请求先预留额度，真正启动时再记时间。
      if (rpm !== undefined && gate.starts.length + gate.pending >= rpm) {
        if (gate.pending === 0) {
          const expiresAt = gate.starts[gate.starts.length - rpm] + minuteMs
          gate.timer = setTimeout(() => pump(provider, gate), expiresAt - now)
        }
        break
      }
      const waiter = peekNext(gate)
      let amount = 0
      try {
        waiter.signal?.throwIfAborted()
        if (tokens) {
          amount = waiter.estimate()
          if (amount > tpm) throw new RangeError(format(messages().oversized, { amount, tpm, provider }))
        }
      } catch (error) {
        dequeue(gate, waiter)
        waiter.reject(error)
        continue
      }
      if (tokens && tokens.used + tokens.reserved + amount > tpm) {
        const first = tokens.records[0]
        if (first) gate.timer = setTimeout(() => pump(provider, gate), first.time + minuteMs - now)
        break
      }
      dequeue(gate, waiter)
      if (tokens) tokens.reserved += amount
      gate.active += 1
      gate.pending += 1
      gate.lastSessionId = waiter.sessionId
      waiter.resolve({ tokens, amount })
    }
  }

  function acquire(provider, gate, options) {
    const { signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      let estimate
      const waiter = {
        resolve, reject, signal, onAbort: undefined,
        enqueuedAt: Date.now(),
        sessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
        priority: options.purpose === undefined ? 0 : 1,
        estimate: () => estimate ??= estimateTokens(options),
      }
      waiter.onAbort = () => {
        const index = gate.waiters.indexOf(waiter)
        if (index === -1) return
        gate.waiters.splice(index, 1)
        debug(`llm-concurrency-limit: aborted provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
        pump(provider, gate)
        reject(signal.reason)
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      gate.waiters.push(waiter)
      pump(provider, gate)
      if (gate.waiters.length === 0) return
      debug(`llm-concurrency-limit: queued provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
    })
  }

  async function* runLimited(provider, gate, options, next) {
    if (disposed || !limitsFor(provider)) {
      for await (const chunk of next()) yield chunk
      return
    }

    const signal = options.signal
    const startedAt = Date.now()
    const reservation = await acquire(provider, gate, options)
    let actual
    let started = false
    gate.pending -= 1
    try {
      signal?.throwIfAborted()
      if (!disposed && limitsFor(provider)?.rpm !== undefined) {
        gate.starts.push(Date.now())
        if (gate.waiters.length && !gate.pending) pump(provider, gate)
      }
      debug(`llm-concurrency-limit: acquired provider=${provider} waitedMs=${Date.now() - startedAt} active=${gate.active} queued=${gate.waiters.length}`)
      started = true
      for await (const chunk of next()) {
        if (reservation?.tokens && chunk?.type === 'usage') actual = usageTokens(chunk.usage) ?? actual
        yield chunk
      }
    } finally {
      if (reservation?.tokens && reservation.tokens === gate.tokens && !disposed) {
        const { tokens, amount } = reservation
        tokens.reserved -= amount
        if (started) {
          const consumed = actual ?? amount
          tokens.used += consumed
          tokens.records.push({ time: Date.now(), amount: consumed })
        }
      }
      gate.active -= 1
      debug(`llm-concurrency-limit: released provider=${provider} active=${gate.active} queued=${gate.waiters.length}`)
      pump(provider, gate)
    }
  }

  function intercept(options, next) {
    const provider = options?.provider
    if (typeof provider !== 'string') return next()
    if (disposed) return next()
    if (!limitsFor(provider)) return next()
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
    for (const gate of gates.values()) {
      clearTimeout(gate.timer)
      gate.starts.length = 0
      while (gate.waiters.length > 0) {
        const waiter = gate.waiters.shift()
        if (waiter.signal?.aborted) {
          waiter.reject(waiter.signal.reason)
          continue
        }
        waiter.signal?.removeEventListener('abort', waiter.onAbort)
        gate.active += 1
        gate.lastSessionId = waiter.sessionId
        gate.pending += 1
        waiter.resolve()
        count += 1
      }
    }
    if (count > 0) debug(`llm-concurrency-limit: released queued requests on dispose count=${count}`)
  }

  function snapshot() {
    const { defaultLimit, limits, defaultRpm, rpmLimits, defaultTpm, tpmLimits, scheduling } = readConfig()
    const providers = new Set([...limits.keys(), ...rpmLimits.keys(), ...tpmLimits.keys(), ...gates.keys()])
    return {
      scheduling,
      defaultLimit: defaultLimit ?? null,
      defaultRpm: defaultRpm ?? null,
      defaultTpm: defaultTpm ?? null,
      providers: [...providers].sort().map(provider => {
        const gate = gates.get(provider)
        if (gate) expireStarts(gate, Date.now())
        if (gate?.tokens) expireTokens(gate.tokens, Date.now())
        const waiters = gate?.waiters ?? []
        return {
          provider,
          limit: limits.get(provider) ?? defaultLimit ?? null,
          rpmLimit: rpmLimits.get(provider) ?? defaultRpm ?? null,
          rpmUsed: gate?.starts.length ?? 0,
          tpmLimit: tpmLimits.get(provider) ?? defaultTpm ?? null,
          tpmUsed: gate?.tokens?.used ?? 0,
          tpmReserved: gate?.tokens?.reserved ?? 0,
          active: gate?.active ?? 0,
          queued: waiters.length,
          oldestWaitMs: waiters.length === 0 ? null : Math.max(0, Date.now() - waiters[0].enqueuedAt),
        }
      }),
    }
  }

  return { intercept, handleConfigChange, releaseQueued, snapshot }
}

function formatSnapshot(snapshot, text) {
  const lines = [format(text.summary, {
    scheduling: snapshot.scheduling,
    defaultLimit: snapshot.defaultLimit ?? text.unlimited,
    defaultRpm: snapshot.defaultRpm ?? text.unlimited,
    defaultTpm: snapshot.defaultTpm ?? text.unlimited,
  })]
  if (snapshot.providers.length === 0) lines.push(text.empty)
  for (const provider of snapshot.providers) {
    const { oldestWaitMs, rpmLimit, tpmLimit, tpmUsed, tpmReserved } = provider
    lines.push(format(text.status, {
      provider: provider.provider,
      limit: provider.limit ?? text.unlimited,
      active: provider.active,
      queued: provider.queued,
      wait: oldestWaitMs === null ? '-' : `${oldestWaitMs}ms`,
      rpm: rpmLimit === null ? text.unlimited : `${provider.rpmUsed}/${rpmLimit}`,
    }))
    const total = tpmUsed + tpmReserved
    const tokens = tpmLimit === null ? text.noTpm : format(text.tokens, {
      total, limit: tpmLimit, used: tpmUsed, reserved: tpmReserved, available: Math.max(0, tpmLimit - total),
    })
    lines.push(`  ${tokens}`)
  }
  return lines.join('\n')
}

/**
 * 在 llm/stream 瀑布式拦截点包一层按 provider 的排队器。没有配置上限时直接
 * 透传原流，不改变调用行为。配置字段是 volatile 引用，修改上限会原地生效。
 */
export function apply(ctx, config) {
  const messages = () => hostMessages(ctx)
  const readConfig = () => resolveConfig(config, messages)
  readConfig()
  const limiter = createLimiter(readConfig, ctx.logger, messages)

  ctx.provide('llmConcurrencyLimit', Object.freeze({
    snapshot: () => limiter.snapshot(),
  }))
  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      name: 'llm-concurrency',
      description: messages().command,
      handler: () => ({ kind: 'success', text: formatSnapshot(limiter.snapshot(), messages()) }),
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
