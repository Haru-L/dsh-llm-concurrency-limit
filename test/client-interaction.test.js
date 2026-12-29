import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.Event = dom.window.Event
globalThis.MouseEvent = dom.window.MouseEvent
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
})
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const reactDom = await import('react-dom/client')
const { act } = React

let moduleEntry
dom.window.__ModuleLoader__ = {
  load(entry) {
    moduleEntry = entry
  },
}
await import('../client.js')

const clientPlugin = moduleEntry.factory(name => {
  if (name === 'react') return React
  throw new Error(`unexpected client module: ${name}`)
})

function loadPage() {
  const dictionaries = new Map()
  let registration
  const ctx = {
    on() {},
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
      whileServed(_namespaces, register) {
        return register(new Set(_namespaces))
      },
    },
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(options, component) {
        registration = { options, component }
        return () => {}
      },
    },
  }
  clientPlugin.apply(ctx)
  return { registration, messages: dictionaries.get('llmConcurrencyLimit') }
}

function changeInput(input, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}

function changeSelect(select, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  setter.call(select, value)
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

test('配置页可编辑默认上限、provider 上限与调度方式并提交一次完整修改', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  const calls = []
  const form = {
    state: {
      status: 'ready',
      value: {
        defaultLimit: 2,
        limits: { 'deepseek-account': 1 },
        rpmLimits: { 'deepseek-account': 4, other: 5 },
        tpmLimits: { third: 100000 },
        perModel: { inherited: true, other: true },
        scheduling: 'fifo',
      },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate(operations) {
      calls.push(operations)
      return true
    },
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(registration.component, { view: 'page', t, form }))
  })

  assert.match(container.textContent, /默认并发上限/)
  const defaultInput = container.querySelector('input[placeholder="不限"]')
  assert.ok(defaultInput)
  assert.equal(defaultInput.value, '2')

  const limitInput = container.querySelector('input[aria-label^="并发数"]')
  assert.ok(limitInput)
  assert.equal(limitInput.value, '1')

  assert.match(container.textContent, /建议预留 10% 安全余量.*1800000/)
  const switches = container.querySelectorAll('[role="switch"]')
  assert.deepEqual([...switches].map(input => input.checked), [false, true, false, true])
  await act(async () => switches[0].click())
  await act(async () => switches[1].click())
  assert.match(container.textContent, /每个模型分别享有/)
  const tpmInput = container.querySelector('[aria-label="TPM #3"]')
  assert.equal(tpmInput.value, '100000')
  await act(async () => changeInput(tpmInput, '0'))
  assert.match(container.textContent, /TPM 上限必须是正整数/)
  await act(async () => changeInput(tpmInput, '90000'))
  await act(async () => changeInput(container.querySelector('input[id$="-defaultTpm"]'), '1800000'))

  const rpmInput = container.querySelector('[aria-label="RPM #1"]')
  assert.equal(rpmInput.value, '4')
  assert.equal(container.querySelector('[aria-label="RPM #2"]').value, '5')
  assert.equal(container.querySelector('[aria-label="并发数 #2"]').value, '')
  await act(async () => changeInput(rpmInput, '0'))
  assert.match(container.textContent, /RPM 上限必须是正整数/)
  await act(async () => changeInput(rpmInput, ''))
  await act(async () => changeInput(container.querySelector('input[id$="-defaultRpm"]'), '30'))

  const select = container.querySelector('select')
  assert.ok(select)
  assert.equal(select.value, 'fifo')

  await act(async () => {
    changeInput(defaultInput, '3')
  })
  await act(async () => {
    changeInput(limitInput, '2')
  })
  await act(async () => {
    changeSelect(select, 'fair')
  })

  const saveButton = [...container.querySelectorAll('button')].find(button => button.textContent === '保存')
  assert.ok(saveButton)
  assert.equal(saveButton.disabled, false)

  await act(async () => {
    saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.deepEqual(calls, [[
    { op: 'set', path: ['defaultLimit'], value: 3 },
    { op: 'set', path: ['limits'], value: { 'deepseek-account': 2 } },
    { op: 'set', path: ['defaultRpm'], value: 30 },
    { op: 'set', path: ['defaultTpm'], value: 1800000 },
    { op: 'set', path: ['rpmLimits'], value: { other: 5 } },
    { op: 'set', path: ['tpmLimits'], value: { third: 90000 } },
    { op: 'set', path: ['perModel'], value: { 'deepseek-account': true, other: false, inherited: true } },
    { op: 'set', path: ['scheduling'], value: 'fair' },
  ]])
  assert.match(container.textContent, /已保存/)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('非法上限会禁用保存并显示中文错误', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  const form = {
    state: {
      status: 'ready',
      value: { defaultLimit: 2, limits: {}, scheduling: 'fifo' },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate() {
      assert.fail('非法值不应调用保存')
    },
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(registration.component, { view: 'page', t, form }))
  })

  const defaultInput = container.querySelector('input[placeholder="不限"]')
  await act(async () => {
    changeInput(defaultInput, '0')
  })

  const saveButton = [...container.querySelectorAll('button')].find(button => button.textContent === '保存')
  assert.equal(saveButton.disabled, true)
  assert.match(container.textContent, /并发上限必须是正整数/)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('保存后配置快照刷新不会吞掉成功提示', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key

  function HostedPage() {
    const [snapshot, setSnapshot] = React.useState({
      status: 'ready',
      value: { defaultLimit: 2, limits: {}, scheduling: 'fifo' },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    })
    const form = {
      state: snapshot,
      async mutate(operations) {
        setSnapshot({
          ...snapshot,
          revision: snapshot.revision + 1,
          value: { ...snapshot.value, defaultLimit: operations[0].value },
        })
        return true
      },
    }
    return React.createElement(registration.component, { view: 'page', t, form })
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(HostedPage))
  })

  const defaultInput = container.querySelector('input[placeholder="不限"]')
  await act(async () => {
    changeInput(defaultInput, '3')
  })
  const saveButton = [...container.querySelectorAll('button')].find(button => button.textContent === '保存')
  await act(async () => {
    saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.equal(container.querySelector('input[placeholder="不限"]').value, '3')
  assert.match(container.textContent, /已保存/)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('页面展示模型目录中的 provider，并为多行提供不同的可访问名称与错误关联', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  const form = {
    state: {
      status: 'ready',
      value: {
        defaultLimit: 2,
        limits: { 'deepseek-account': 1, openrouter: 2 },
        scheduling: 'fifo',
      },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate() {
      return true
    },
  }
  const loadProviders = async () => [
    { id: 'deepseek-account', name: 'DeepSeek Account' },
    { id: 'openrouter', name: 'OpenRouter' },
  ]

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(registration.component, { view: 'page', t, form, loadProviders }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.match(container.textContent, /模型目录中的 provider/)
  const options = [...container.querySelectorAll('datalist option')]
  assert.deepEqual(options.map(option => option.value), ['deepseek-account', 'openrouter'])

  const providerInputs = [...container.querySelectorAll('input[aria-label^="Provider ID"]')]
  const limitInputs = [...container.querySelectorAll('input[aria-label^="并发数"]')]
  const removeButtons = [...container.querySelectorAll('button[aria-label^="移除"]')]
  assert.deepEqual(providerInputs.map(input => input.getAttribute('aria-label')), ['Provider ID #1', 'Provider ID #2'])
  assert.deepEqual(limitInputs.map(input => input.getAttribute('aria-label')), ['并发数 #1', '并发数 #2'])
  assert.deepEqual(removeButtons.map(button => button.getAttribute('aria-label')), ['移除 deepseek-account', '移除 openrouter'])

  await act(async () => {
    changeInput(providerInputs[0], 'openrouter')
  })

  assert.equal(providerInputs[1].getAttribute('aria-invalid'), 'true')
  assert.match(container.textContent, /Provider ID 不能重复/)
  const description = providerInputs[1].getAttribute('aria-describedby')
  assert.ok(description)
  for (const id of description.split(' ')) {
    assert.ok(document.getElementById(id), `应存在 aria-describedby 指向的元素：${id}`)
  }

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('provider 目录读取失败时显示错误并支持重新读取', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  let attempts = 0
  const loadProviders = async () => {
    attempts += 1
    if (attempts === 1) throw new Error('目录不可用')
    return [{ id: 'deepseek-account', name: 'DeepSeek Account' }]
  }
  const form = {
    state: {
      status: 'ready',
      value: { defaultLimit: 2, limits: {}, scheduling: 'fifo' },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate() {
      return true
    },
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(registration.component, { view: 'page', t, form, loadProviders }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.equal(attempts, 1)
  assert.match(container.textContent, /无法读取模型目录/)
  const retry = [...container.querySelectorAll('button')].find(button => button.textContent === '重试')
  assert.ok(retry)

  await act(async () => {
    retry.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(attempts, 2)
  assert.match(container.textContent, /deepseek-account/)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('外部配置变化会刷新草稿并显示提示', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  let updateSnapshot

  function HostedPage() {
    const [snapshot, setSnapshot] = React.useState({
      status: 'ready',
      value: { defaultLimit: 2, limits: {}, scheduling: 'fifo' },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    })
    updateSnapshot = setSnapshot
    const form = { state: snapshot, async mutate() { return true } }
    return React.createElement(registration.component, { view: 'page', t, form })
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(HostedPage))
  })

  const defaultInput = container.querySelector('input[placeholder="不限"]')
  await act(async () => {
    changeInput(defaultInput, '3')
  })
  assert.equal(defaultInput.value, '3')

  await act(async () => {
    updateSnapshot(previous => ({
      ...previous,
      revision: 2,
      value: { ...previous.value, defaultLimit: 5 },
    }))
  })

  assert.equal(container.querySelector('input[placeholder="不限"]').value, '5')
  assert.match(container.textContent, /配置已在其他页面被修改/)

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('模型路由更新后会重新读取 provider 目录', async () => {
  const { registration, messages } = loadPage()
  const t = key => messages.zh[key] ?? key
  let choices = [{ id: 'deepseek-account', name: 'DeepSeek Account' }]
  let notify
  const loadProviders = async () => choices
  const subscribeProviders = listener => {
    notify = listener
    return () => {}
  }
  const form = {
    state: {
      status: 'ready',
      value: { defaultLimit: 2, limits: {}, scheduling: 'fifo' },
      base: undefined,
      user: undefined,
      revision: 1,
      writable: true,
    },
    async mutate() {
      return true
    },
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = reactDom.createRoot(container)
  await act(async () => {
    root.render(React.createElement(registration.component, {
      view: 'page', t, form, loadProviders, subscribeProviders,
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(notify instanceof Function, true)
  assert.deepEqual(
    [...container.querySelectorAll('datalist option')].map(option => option.value),
    ['deepseek-account'],
  )

  choices = [{ id: 'openrouter', name: 'OpenRouter' }]
  await act(async () => {
    notify()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.deepEqual(
    [...container.querySelectorAll('datalist option')].map(option => option.value),
    ['openrouter'],
  )

  await act(async () => {
    root.unmount()
  })
  container.remove()
})
