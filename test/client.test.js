import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

let moduleEntry
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      moduleEntry = entry
    },
  },
}
await import('../client.js')

const clientPlugin = moduleEntry.factory(name => {
  if (name === 'react') return React
  throw new Error(`unexpected client module: ${name}`)
})

function setupClient() {
  const listeners = new Map()
  const notices = []
  const dictionaries = new Map()
  const providerDirectory = [
    { id: 'deepseek-account', name: 'DeepSeek Account' },
    { id: 'openrouter', name: 'OpenRouter' },
  ]
  let registration
  const subscribedEvents = []
  const input = { notify: (...args) => notices.push(args) }
  const conversation = {
    input: {
      for(owner) {
        assert.equal(owner, scope)
        return input
      },
    },
  }
  const scope = { get: name => name === 'conversation' ? conversation : undefined }
  const ctx = {
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    get(name) {
      assert.equal(name, 'sessions')
      return { scope: id => id === 'active' ? scope : undefined }
    },
    effect(create) {
      const cleanup = create()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    locale: {
      register(namespace, messages) {
        dictionaries.set(namespace, messages)
        return () => {}
      },
    },
    configForms: {
      whileServed(namespaces, register) {
        assert.deepEqual(namespaces, ['llm-concurrency-limit'])
        return register(new Set(namespaces))
      },
    },
    remote: {
      $on(event, _listener) {
        subscribedEvents.push(event)
        return () => {}
      },
      llm: {
        async listProviders() {
          return { ok: true, value: providerDirectory }
        },
      },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.row.config')
        return callback()
      },
      register(options, component) {
        registration = { options, component }
        return () => {}
      },
    },
  }
  clientPlugin.apply(ctx)
  return { dictionaries, registration, providerDirectory, subscribedEvents, listeners, notices }
}

function readyForm(value) {
  return {
    state: {
      status: 'ready',
      value,
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate() {
      return true
    },
  }
}

function renderPage(component, props) {
  return renderToStaticMarkup(React.createElement(component, props))
}

test('客户端注册到 plugins.row.config 并提供双语字典', async () => {
  const { dictionaries, registration, providerDirectory, subscribedEvents } = setupClient()
  assert.deepEqual(clientPlugin.inject, ['slots', 'locale', 'configForms', 'remote', 'remote.llm'])
  assert.equal(moduleEntry.id, '@local/dsh-llm-concurrency-limit')
  assert.equal(registration.options.name, 'plugins.row.config')
  assert.equal(registration.options.key, '@local/dsh-llm-concurrency-limit#llm-concurrency-limit')
  assert.equal(registration.options.locale, 'llmConcurrencyLimit')
  assert.equal(typeof registration.component, 'function')

  const messages = dictionaries.get('llmConcurrencyLimit')
  assert.ok(messages.zh && messages.en)
  assert.deepEqual(Object.keys(messages.zh).sort(), Object.keys(messages.en).sort())
  const injected = registration.options.inject()
  assert.deepEqual(await injected.loadProviders(), providerDirectory)
  const unsubscribe = injected.subscribeProviders(() => {})
  assert.deepEqual(subscribedEvents, ['llm/adapters-updated'])
  unsubscribe()
})

test('配置页渲染默认上限、调度方式与 provider 行', () => {
  const { dictionaries, registration } = setupClient()
  const messages = dictionaries.get('llmConcurrencyLimit')
  const form = readyForm({
    defaultLimit: 2,
    limits: { 'deepseek-account': 1 },
    scheduling: 'fair',
  })
  const html = renderPage(registration.component, {
    view: 'page',
    t: key => messages.zh[key] ?? key,
    form,
  })

  assert.match(html, /默认并发上限/)
  assert.match(html, /调度方式/)
  assert.match(html, /deepseek-account/)
  assert.match(html, /公平（会话轮转，交互请求优先）/)
  assert.match(html, /添加 provider/)
  assert.match(html, /保存/)
  assert.doesNotMatch(html, /保存失败/)
})

test('summary 与等待配置的状态有独立文案', () => {
  const { dictionaries, registration } = setupClient()
  const messages = dictionaries.get('llmConcurrencyLimit')
  const t = key => messages.en[key] ?? key
  const summary = renderPage(registration.component, { view: 'summary', t })
  assert.match(summary, /per-provider concurrency limit/)
  assert.doesNotMatch(summary, /llmcl-page/)

  const loading = renderPage(registration.component, {
    view: 'page',
    t,
    form: { state: { status: 'loading', value: undefined }, mutate: async () => true },
  })
  assert.match(loading, /Loading configuration/)

  const missing = renderPage(registration.component, { view: 'page', t })
  assert.match(missing, /No configuration form is available/)
})

test('命令完成后仅在发起会话显示快照或错误', () => {
  const { listeners, notices } = setupClient()
  const executed = listeners.get('command/executed')
  const result = { kind: 'success', text: 'LLM concurrency\nfake: active=1, queued=2' }
  executed('active', 'other', result)
  executed('closed', 'llm-concurrency', result)
  executed('active', 'llm-concurrency', result)
  executed('active', 'llm-concurrency', { kind: 'error', text: 'failed' })
  assert.deepEqual(notices, [['info', result.text], ['error', 'failed']])
})

test('中英文宿主模板参数一致，英文配置页显示 TPM 安全余量', async () => {
  const { default: en } = await import('../locale/en.json', { with: { type: 'json' } })
  const { default: zh } = await import('../locale/zh.json', { with: { type: 'json' } })
  const placeholders = text => (text.match(/\{\w+\}/g) ?? []).sort()
  assert.deepEqual(Object.keys(en.host).sort(), Object.keys(zh.host).sort())
  for (const key of Object.keys(en.host)) {
    assert.deepEqual(placeholders(en.host[key]), placeholders(zh.host[key]), key)
  }
  const { registration, dictionaries } = setupClient()
  const html = renderPage(registration.component, {
    view: 'page',
    t: key => dictionaries.get('llmConcurrencyLimit').en[key],
    form: readyForm({ tpmLimits: { example: 1800000 } }),
  })
  assert.match(html, /Default TPM limit/)
  assert.match(html, /10% safety margin.*1800000/)
  assert.doesNotMatch(html, /\p{Script=Han}/u)
})
