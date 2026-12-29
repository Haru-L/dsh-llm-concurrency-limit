/**
 * 按 DSH provider 路由或模型限制模型请求并发数、RPM 和 TPM。超过上限的请求在 provider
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
  perModel: z.dict(z.boolean().required()).default({}).volatile(),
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

function readLimits(label, input, messages, validate) {
  const rawLimits = unwrapConfigValue(input) ?? {}
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    throw new TypeError(format(messages().mapping, { label }))
  }

  const limits = new Map()
  for (const [provider, rawValue] of Object.entries(rawLimits)) {
    if (provider.trim() === '') {
      throw new TypeError(format(messages().emptyId, { label }))
    }
    if (rawValue == null && !validate) continue
    limits.set(provider, (validate ?? readLimit)(`${label}[${JSON.stringify(provider)}]`, rawValue, messages))
  }
  return limits
}

function resolveConfig(input, messages) {
  const config = input ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError(messages().config)
  }
  for (const key of Object.keys(config)) {
    if (!['limits', 'defaultLimit', 'rpmLimits', 'defaultRpm', 'tpmLimits', 'defaultTpm', 'perModel', 'scheduling'].includes(key)) {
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
    perModel: readLimits('perModel', config.perModel, messages, (label, value) => {
      if (typeof value !== 'boolean') throw new TypeError(format(messages().boolean, { label }))
      return value
    }),
    scheduling,
  }
}

const minuteMs = 60_000

function expireStarts(gate, now) {
  let expired = 0
  while (expired < gate.starts.length && gate.starts[expired].time <= now - minuteMs) expired += 1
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

// undefined 表示共享队列，null 表示缺少模型 ID，避免与实际模型名冲突。
function gateFor(group, model) {
  const key = group.perModel ? model : undefined
  let gate = group.gates.get(key)
  if (!gate) {
    gate = {
      active: new Set(), starts: [], pending: 0, waiters: [], lastSessionId: null,
      tokens: { used: 0, reserved: 0, records: [] },
    }
    group.gates.set(key, gate)
  }
  return gate
}

function regroup(group, perModel) {
  const previous = group.gates
  group.perModel = perModel
  group.gates = new Map()
  for (const old of previous.values()) {
    clearTimeout(old.timer)
    for (const waiter of old.waiters) {
      waiter.gate = gateFor(group, waiter.model)
      waiter.gate.waiters.push(waiter)
    }
    // 已放行的请求可能还在等待异步迭代器恢复。后续启动和结算都要读取新队列。
    for (const ticket of old.active) {
      const gate = gateFor(group, ticket.model)
      ticket.gate = gate
      gate.active.add(ticket)
      if (ticket.pending) gate.pending++
      gate.tokens.reserved += ticket.amount
    }
    for (const start of old.starts) gateFor(group, start.model).starts.push(start)
    for (const record of old.tokens.records) {
      const tokens = gateFor(group, record.model).tokens
      tokens.records.push(record)
      tokens.used += record.amount
    }
  }
  if (!perModel) {
    const gate = gateFor(group)
    gate.waiters.sort((a, b) => a.order - b.order)
    gate.starts.sort((a, b) => a.time - b.time)
    gate.tokens.records.sort((a, b) => a.time - b.time)
  }
}

function createLimiter(readConfig, logger, messages) {
  const groups = new Map()
  let config = readConfig()
  let order = 0
  let disposed = false
  const debug = (message, ...args) => {
    if (typeof logger?.debug === 'function') logger.debug(message, ...args)
  }

  function limitsFor(provider) {
    const { defaultLimit, limits, defaultRpm, rpmLimits, defaultTpm, tpmLimits } = config
    const limit = limits.get(provider) ?? defaultLimit
    const rpm = rpmLimits.get(provider) ?? defaultRpm
    const tpm = tpmLimits.get(provider) ?? defaultTpm
    if (limit !== undefined || rpm !== undefined || tpm !== undefined) return { limit, rpm, tpm }
  }

  function peekNext(gate) {
    if (config.scheduling !== 'fair') return gate.waiters[0]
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
    if (tpm === undefined && (gate.tokens.used || gate.tokens.reserved)) {
      for (const ticket of gate.active) ticket.amount = 0
      gate.tokens = { used: 0, reserved: 0, records: [] }
    }
    const tokens = tpm === undefined ? undefined : gate.tokens
    if (tokens) expireTokens(tokens, now)
    while (gate.active.size < limit && gate.waiters.length > 0) {
      // 已放行但尚未恢复执行的请求先预留额度，真正启动时再记时间。
      if (rpm !== undefined && gate.starts.length + gate.pending >= rpm) {
        if (gate.pending === 0) {
          const expiresAt = gate.starts[gate.starts.length - rpm].time + minuteMs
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
      admit(gate, waiter, amount)
    }
  }

  function admit(gate, waiter, amount) {
    const ticket = { gate, model: waiter.model, amount, pending: true }
    gate.active.add(ticket)
    gate.pending++
    gate.lastSessionId = waiter.sessionId
    waiter.resolve(ticket)
  }

  function acquire(provider, model, options) {
    let group = groups.get(provider)
    if (!group) {
      group = { perModel: config.perModel.get(provider) ?? false, gates: new Map() }
      groups.set(provider, group)
    }
    const gate = gateFor(group, model)
    const { signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      let estimate
      const waiter = {
        gate, model, order: order++, resolve, reject, signal, onAbort: undefined,
        enqueuedAt: Date.now(),
        sessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
        priority: options.purpose === undefined ? 0 : 1,
        estimate: () => estimate ??= estimateTokens(options),
      }
      waiter.onAbort = () => {
        const { gate } = waiter
        const index = gate.waiters.indexOf(waiter)
        if (index === -1) return
        gate.waiters.splice(index, 1)
        debug(`llm-concurrency-limit: aborted provider=${provider} active=${gate.active.size} queued=${gate.waiters.length}`)
        pump(provider, gate)
        reject(signal.reason)
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      gate.waiters.push(waiter)
      pump(provider, gate)
      if (gate.waiters.length === 0) return
      debug(`llm-concurrency-limit: queued provider=${provider} active=${gate.active.size} queued=${gate.waiters.length}`)
    })
  }

  async function* runLimited(provider, options, next) {
    if (disposed || !limitsFor(provider)) {
      for await (const chunk of next()) yield chunk
      return
    }

    const signal = options.signal
    const startedAt = Date.now()
    const model = typeof options.model === 'string' && options.model.trim() ? options.model : null
    const ticket = await acquire(provider, model, options)
    let actual
    let started = false
    ticket.pending = false
    ticket.gate.pending--
    try {
      const { gate } = ticket
      signal?.throwIfAborted()
      if (!disposed && limitsFor(provider)?.rpm !== undefined) {
        gate.starts.push({ model, time: Date.now() })
        if (gate.waiters.length && !gate.pending) pump(provider, gate)
      }
      debug(`llm-concurrency-limit: acquired provider=${provider} waitedMs=${Date.now() - startedAt} active=${gate.active.size} queued=${gate.waiters.length}`)
      started = true
      for await (const chunk of next()) {
        if (ticket.amount && chunk?.type === 'usage') actual = usageTokens(chunk.usage) ?? actual
        yield chunk
      }
    } finally {
      const { gate, amount } = ticket
      if (amount && !disposed) {
        const { tokens } = gate
        tokens.reserved -= amount
        if (started) {
          const consumed = actual ?? amount
          tokens.used += consumed
          tokens.records.push({ model, time: Date.now(), amount: consumed })
        }
      }
      gate.active.delete(ticket)
      debug(`llm-concurrency-limit: released provider=${provider} active=${gate.active.size} queued=${gate.waiters.length}`)
      pump(provider, gate)
    }
  }

  function intercept(options, next) {
    const provider = options?.provider
    if (typeof provider !== 'string') return next()
    if (disposed) return next()
    if (!limitsFor(provider)) return next()
    return runLimited(provider, options, next)
  }

  function handleConfigChange() {
    if (disposed) return
    config = readConfig()
    for (const [provider, group] of groups) {
      const perModel = config.perModel.get(provider) ?? false
      if (group.perModel !== perModel) regroup(group, perModel)
      for (const gate of group.gates.values()) pump(provider, gate)
    }
  }

  function releaseQueued() {
    if (disposed) return
    disposed = true
    let count = 0
    for (const group of groups.values()) {
      for (const gate of group.gates.values()) {
        clearTimeout(gate.timer)
        gate.starts.length = 0
        while (gate.waiters.length > 0) {
          const waiter = gate.waiters.shift()
          if (waiter.signal?.aborted) {
            waiter.reject(waiter.signal.reason)
            continue
          }
          waiter.signal?.removeEventListener('abort', waiter.onAbort)
          admit(gate, waiter, 0)
          count += 1
        }
      }
    }
    if (count > 0) debug(`llm-concurrency-limit: released queued requests on dispose count=${count}`)
  }

  function snapshot() {
    const { defaultLimit, limits, defaultRpm, rpmLimits, defaultTpm, tpmLimits, perModel, scheduling } = config
    const providers = new Set([...limits.keys(), ...rpmLimits.keys(), ...tpmLimits.keys(), ...perModel.keys(), ...groups.keys()])
    const now = Date.now()
    return {
      scheduling,
      defaultLimit: defaultLimit ?? null,
      defaultRpm: defaultRpm ?? null,
      defaultTpm: defaultTpm ?? null,
      providers: [...providers].sort().map(provider => {
        const caps = {
          limit: limits.get(provider) ?? defaultLimit ?? null,
          rpmLimit: rpmLimits.get(provider) ?? defaultRpm ?? null,
          tpmLimit: tpmLimits.get(provider) ?? defaultTpm ?? null,
        }
        const separate = perModel.get(provider) ?? false
        const summary = {
          provider, ...(separate ? { perModel: true, models: [], limit: null, rpmLimit: null, tpmLimit: null } : caps),
          rpmUsed: 0, tpmUsed: 0, tpmReserved: 0, active: 0, queued: 0, oldestWaitMs: null,
        }
        for (const [model, gate] of groups.get(provider)?.gates ?? []) {
          expireStarts(gate, now)
          expireTokens(gate.tokens, now)
          const counts = {
            rpmUsed: gate.starts.length, tpmUsed: gate.tokens.used, tpmReserved: gate.tokens.reserved,
            active: gate.active.size, queued: gate.waiters.length,
          }
          const oldestWaitMs = counts.queued ? Math.max(0, now - gate.waiters[0].enqueuedAt) : null
          if (separate) summary.models.push({ model, ...caps, ...counts, oldestWaitMs })
          for (const [key, value] of Object.entries(counts)) summary[key] += value
          if (counts.queued) summary.oldestWaitMs = Math.max(summary.oldestWaitMs ?? 0, oldestWaitMs)
        }
        if (separate) summary.models.sort((a, b) => (a.model ?? '').localeCompare(b.model ?? ''))
        return summary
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
  function appendStatus(provider, label) {
    const { oldestWaitMs, rpmLimit, tpmLimit, tpmUsed, tpmReserved } = provider
    lines.push(format(text.status, {
      provider: label,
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
  for (const provider of snapshot.providers) {
    if (provider.perModel) {
      lines.push(format(text.perModel, provider))
      for (const entry of provider.models) appendStatus(entry, `  ${entry.model ?? text.unknownModel}`)
    } else {
      appendStatus(provider, provider.provider)
    }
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
