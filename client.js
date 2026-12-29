window.__ModuleLoader__.load({
  id: '@local/dsh-llm-concurrency-limit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useRef, useState } = React

    const NS = 'llmConcurrencyLimit'
    const ENTRY_ID = 'llm-concurrency-limit'
    const ROW_KEY = '@local/dsh-llm-concurrency-limit#llm-concurrency-limit'
    const positiveInteger = /^[1-9]\d*$/

    const messages = {
      zh: {
        summary: '按 provider 路由 ID 设置模型请求的并发、RPM 和 TPM 上限。',
        loading: '正在读取配置…',
        unavailable: '当前没有可用的配置表单。请刷新插件页后重试。',
        readonly: '当前配置为只读。',
        defaultLabel: '默认并发上限',
        defaultRpmLabel: '默认 RPM 上限',
        rpmHint: '每个 provider 在滚动 60 秒内可启动的请求数。留空表示不限制。',
        invalidRpm: 'RPM 上限必须是正整数。',
        defaultTpmLabel: '默认 TPM 上限',
        tpmHint: '每个 provider 在滚动 60 秒内的 token 预算，含输入、缓存和输出。留空表示不限制。请求启动前会预估用量，建议预留 10% 安全余量。例如服务端上限为 2,000,000 TPM 时，填写 1800000。插件不会额外扣减。',
        invalidTpm: 'TPM 上限必须是正整数。',
        missingLimit: '请填写上限或开启按模型独立限流。',
        perModel: '按模型独立限流',
        separateHint: '每个模型分别享有完整的并发、RPM 和 TPM 额度。',
        sharedHint: '所有模型共享并发、RPM 和 TPM 额度。',
        defaultHint: '适用于没有单独设置上限的 provider。留空表示不限制。',
        schedulingLabel: '调度方式',
        schedulingHint: 'FIFO 按到达顺序。公平模式优先交互请求，并在会话之间轮转；重试没有额外优先级。',
        schedulingFifo: 'FIFO（按到达顺序）',
        schedulingFair: '公平（会话轮转，交互请求优先）',
        providersAvailable: '模型目录中的 provider：',
        providerListSeparator: '、',
        providersLoading: '正在读取模型目录中的 provider…',
        providersLoadFailed: '无法读取模型目录 中的 provider 列表。可以手动输入 ID，或稍后重试。',
        retry: '重试',
        limitsLabel: '按 provider 设置的上限',
        limitsHint: '使用 DSH 的 provider 路由 ID，例如 deepseek-account。留空的上限沿用对应默认值。',
        providerLabel: 'Provider ID',
        limitLabel: '并发数',
        unlimited: '不限',
        addProvider: '添加 provider',
        removeProvider: '移除',
        noLimits: '没有单独设置上限的 provider。',
        save: '保存',
        saving: '正在保存…',
        discard: '放弃修改',
        saved: '已保存，新的上限立即生效。',
        invalidLimit: '并发上限必须是正整数。',
        providerRequired: 'Provider ID 不能为空。',
        duplicateProvider: 'Provider ID 不能重复。',
        saveRejected: '保存被拒绝：配置可能已被其他页面修改，或数值未通过校验。请刷新后重试。',
        saveFailed: '保存失败，请稍后重试。',
        configChanged: '配置已在其他页面被修改，当前草稿已刷新。请重新编辑后再保存。',
        scopeHint: '上限作用于当前 DSH 进程；所有经 llm/stream 的模型调用都计入。修改后会立即生效。可用 /llm-concurrency 查看实时状态。',
      },
      en: {
        summary: 'Set a per-provider concurrency limit, RPM and TPM.',
        loading: 'Loading configuration…',
        unavailable: 'No configuration form is available. Refresh the Plugins page and try again.',
        readonly: 'This configuration is read-only.',
        defaultLabel: 'Default concurrency limit',
        defaultRpmLabel: 'Default RPM limit',
        rpmHint: 'Requests each provider can start in a rolling 60-second window. Leave empty for unlimited.',
        invalidRpm: 'RPM must be a positive integer.',
        defaultTpmLabel: 'Default TPM limit',
        tpmHint: 'Tokens per provider in a rolling 60-second window, including input, cache and output. Leave empty for unlimited. Usage is estimated before each request. Allow a 10% safety margin. For a 2,000,000 TPM limit, enter 1800000. No further margin is deducted.',
        invalidTpm: 'TPM must be a positive integer.',
        missingLimit: 'Enter a limit or enable separate limits per model.',
        perModel: 'Separate limits per model',
        separateHint: 'Each model gets the full concurrency, RPM and TPM limits.',
        sharedHint: 'All models share the concurrency, RPM and TPM limits.',
        defaultHint: 'Applies to providers without an explicit limit. Leave empty for unlimited.',
        schedulingLabel: 'Scheduling',
        schedulingHint: 'FIFO follows arrival order. Fair prioritizes interactive requests and rotates between sessions; retries get no extra priority.',
        schedulingFifo: 'FIFO (arrival order)',
        schedulingFair: 'Fair (session rotation, interactive first)',
        providersAvailable: 'Providers in the model catalog:',
        providerListSeparator: ', ',
        providersLoading: 'Loading providers from the model catalog…',
        providersLoadFailed: 'Could not load the provider list. Enter an ID manually or retry.',
        retry: 'Retry',
        limitsLabel: 'Provider limits',
        limitsHint: 'Use a DSH provider route ID, such as deepseek-account. Blank fields inherit their defaults.',
        providerLabel: 'Provider ID',
        limitLabel: 'Concurrent requests',
        unlimited: 'Unlimited',
        addProvider: 'Add provider',
        removeProvider: 'Remove',
        noLimits: 'No provider-specific limits.',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard changes',
        saved: 'Saved. The new limits are active now.',
        invalidLimit: 'A concurrency limit must be a positive integer.',
        providerRequired: 'Provider ID cannot be empty.',
        duplicateProvider: 'Provider IDs must be unique.',
        saveRejected: 'The save was rejected: the configuration may have changed elsewhere, or a value is invalid. Refresh and try again.',
        saveFailed: 'The save failed. Try again.',
        configChanged: 'The configuration changed elsewhere. The draft was refreshed; edit it again before saving.',
        scopeHint: 'Limits apply to this DSH process; every model call through llm/stream counts. Changes take effect immediately. Use /llm-concurrency to view live status.',
      },
    }

    const styles = `
      .llmcl-page { display: flex; flex-direction: column; gap: 18px; max-width: 720px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
      .llmcl-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .llmcl-label { font-weight: 500; }
      .llmcl-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .llmcl-input { box-sizing: border-box; width: 100%; min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); padding: 6px 9px; font: inherit; }
      .llmcl-input:focus-visible, .llmcl-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .llmcl-input:disabled { opacity: 0.55; }
      .llmcl-number { max-width: 180px; font-variant-numeric: tabular-nums; }
      .llmcl-limits { display: flex; flex-direction: column; gap: 8px; }
      .llmcl-row { display: grid; grid-template-columns: minmax(0, 1fr) repeat(3, minmax(0, 108px)) auto; gap: 8px; align-items: end; }
      .llmcl-scope { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .llmcl-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .llmcl-button { border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); padding: 6px 10px; font: inherit; cursor: pointer; }
      .llmcl-primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 500; }
      .llmcl-button:disabled { opacity: 0.5; cursor: not-allowed; }
      .llmcl-status { min-height: 1.5em; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .llmcl-error { color: var(--dsw-alias-state-error-primary); }
      .llmcl-success { color: var(--dsw-alias-state-success-primary); }
      @media (max-width: 680px) { .llmcl-row { grid-template-columns: repeat(3, minmax(0, 1fr)); } .llmcl-row > :first-child, .llmcl-row > button { grid-column: 1 / -1; } }
    `

    function toDraft(value) {
      const source = value !== null && typeof value === 'object' ? value : {}
      const limits = source.limits !== null && typeof source.limits === 'object' ? source.limits : {}
      const rpmLimits = source.rpmLimits ?? {}
      const tpmLimits = source.tpmLimits ?? {}
      const perModel = source.perModel ?? {}
      const providers = new Set([...Object.keys(limits), ...Object.keys(rpmLimits), ...Object.keys(tpmLimits), ...Object.keys(perModel)])
      return {
        defaultRpm: String(source.defaultRpm ?? ''),
        defaultTpm: String(source.defaultTpm ?? ''),
        defaultLimit: source.defaultLimit == null ? '' : String(source.defaultLimit),
        scheduling: source.scheduling === 'fair' ? 'fair' : 'fifo',
        rows: [...providers].map(provider => ({
          provider,
          perModel: Object.hasOwn(perModel, provider) ? perModel[provider] : undefined,
          limit: Object.hasOwn(limits, provider) ? String(limits[provider] ?? '') : '',
          rpm: Object.hasOwn(rpmLimits, provider) ? String(rpmLimits[provider] ?? '') : '',
          tpm: Object.hasOwn(tpmLimits, provider) ? String(tpmLimits[provider] ?? '') : '',
        })).filter(row => row.limit || row.rpm || row.tpm || row.perModel !== undefined),
      }
    }

    function parsePositive(text) {
      const trimmed = text.trim()
      if (!positiveInteger.test(trimmed)) return null
      const value = Number(trimmed)
      return Number.isSafeInteger(value) ? value : null
    }

    function validateDraft(draft) {
      const defaultLimit = draft.defaultLimit.trim() ? parsePositive(draft.defaultLimit) : undefined
      if (defaultLimit === null) return { error: { key: 'invalidLimit', area: 'defaultLimit' } }

      const defaultRpm = draft.defaultRpm.trim() ? parsePositive(draft.defaultRpm) : undefined
      const defaultTpm = draft.defaultTpm.trim() ? parsePositive(draft.defaultTpm) : undefined
      if (defaultRpm === null) return { error: { key: 'invalidRpm', area: 'defaultRpm' } }
      if (defaultTpm === null) return { error: { key: 'invalidTpm', area: 'defaultTpm' } }

      const entries = []
      const rpmEntries = []
      const tpmEntries = []
      const modelEntries = []
      const providers = new Set()
      for (let index = 0; index < draft.rows.length; index += 1) {
        const row = draft.rows[index]
        const provider = row.provider.trim()
        if (provider === '') return { error: { key: 'providerRequired', area: 'provider', index } }
        if (providers.has(provider)) return { error: { key: 'duplicateProvider', area: 'provider', index } }
        if (row.perModel !== undefined) modelEntries.push([provider, row.perModel])
        else if (!row.limit.trim() && !row.rpm.trim() && !row.tpm.trim()) return { error: { key: 'missingLimit', area: 'limit', index } }
        if (row.limit.trim()) {
          const value = parsePositive(row.limit)
          if (value === null) return { error: { key: 'invalidLimit', area: 'limit', index } }
          entries.push([provider, value])
        }
        if (row.rpm.trim()) {
          const rpm = parsePositive(row.rpm)
          if (rpm === null) return { error: { key: 'invalidRpm', area: 'rpm', index } }
          rpmEntries.push([provider, rpm])
        }
        if (row.tpm.trim()) {
          const tpm = parsePositive(row.tpm)
          if (tpm === null) return { error: { key: 'invalidTpm', area: 'tpm', index } }
          tpmEntries.push([provider, tpm])
        }
        providers.add(provider)
      }
      const scheduling = draft.scheduling === 'fair' ? 'fair' : 'fifo'
      return {
        error: null,
        defaultLimit,
        limits: Object.fromEntries(entries),
        defaultRpm,
        defaultTpm,
        rpmLimits: Object.fromEntries(rpmEntries),
        tpmLimits: Object.fromEntries(tpmEntries),
        perModel: Object.fromEntries(modelEntries),
        scheduling,
      }
    }

    function ConfigEditor(props) {
      const { t, form, loadProviders, subscribeProviders } = props
      const host = toDraft(form?.state.value)
      const hostKey = JSON.stringify(host)
      const [draft, setDraft] = useState(() => host)
      const [dirty, setDirty] = useState(false)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState(null)
      const [providerChoices, setProviderChoices] = useState([])
      const [providerStatus, setProviderStatus] = useState('loading')
      const [providerReload, setProviderReload] = useState(0)
      const dirtyRef = useRef(false)
      const prefix = useId()

      useEffect(() => {
        if (dirtyRef.current) setNotice('configChanged')
        dirtyRef.current = false
        setDraft(host)
        setDirty(false)
      }, [hostKey])

      useEffect(() => {
        if (typeof loadProviders !== 'function') {
          setProviderStatus('unavailable')
          return
        }
        let active = true
        setProviderStatus('loading')
        Promise.resolve()
          .then(() => loadProviders())
          .then(choices => {
            if (!active) return
            setProviderChoices(Array.isArray(choices)
              ? choices.filter(choice => typeof choice?.id === 'string')
              : [])
            setProviderStatus('ready')
          })
          .catch(() => {
            if (active) setProviderStatus('error')
          })
        return () => {
          active = false
        }
      }, [loadProviders, providerReload])

      useEffect(() => {
        if (typeof subscribeProviders !== 'function') return
        return subscribeProviders(() => setProviderReload(value => value + 1))
      }, [subscribeProviders])

      if (form === undefined) {
        return h('p', { className: 'llmcl-hint', role: 'status' }, t('unavailable'))
      }
      if (form.state.status === 'loading') {
        return h('p', { className: 'llmcl-hint', role: 'status' }, t('loading'))
      }
      if (form.state.status === 'unavailable') {
        return h('p', { className: 'llmcl-hint', role: 'status' }, t('unavailable'))
      }

      const readOnly = form.state.writable === false
      const checked = validateDraft(draft)
      const error = checked.error
      const disabled = readOnly || saving
      const canSave = dirty && !saving && checked.error === null
      const schedulingId = `${prefix}-scheduling`
      const rowsId = `${prefix}-provider-limits`
      const rowsHintId = `${prefix}-provider-limits-hint`
      const providerListId = `${prefix}-provider-options`

      function edit(next) {
        dirtyRef.current = true
        setDraft(next)
        setDirty(true)
        setNotice(null)
      }

      function resetDraft() {
        dirtyRef.current = false
        setDraft(host)
        setDirty(false)
        setNotice(null)
      }

      async function save() {
        if (!canSave) return
        setSaving(true)
        setNotice(null)
        try {
          const operations = [
            checked.defaultLimit === undefined
              ? { op: 'unset', path: ['defaultLimit'] }
              : { op: 'set', path: ['defaultLimit'], value: checked.defaultLimit },
            { op: 'set', path: ['limits'], value: checked.limits },
            checked.defaultRpm === undefined
              ? { op: 'unset', path: ['defaultRpm'] }
              : { op: 'set', path: ['defaultRpm'], value: checked.defaultRpm },
            checked.defaultTpm === undefined
              ? { op: 'unset', path: ['defaultTpm'] }
              : { op: 'set', path: ['defaultTpm'], value: checked.defaultTpm },
            { op: 'set', path: ['rpmLimits'], value: checked.rpmLimits },
            { op: 'set', path: ['tpmLimits'], value: checked.tpmLimits },
            { op: 'set', path: ['perModel'], value: checked.perModel },
            { op: 'set', path: ['scheduling'], value: checked.scheduling },
          ]
          const accepted = await form.mutate(operations, form.state.revision)
          if (accepted) {
            dirtyRef.current = false
            setDirty(false)
            setNotice('saved')
          } else {
            setNotice('saveRejected')
          }
        } catch {
          setNotice('saveFailed')
        } finally {
          setSaving(false)
        }
      }

      const statusClass = notice === 'saved'
        ? 'llmcl-status llmcl-success'
        : notice !== null || checked.error !== null
          ? 'llmcl-status llmcl-error'
          : 'llmcl-status'
      const statusText = notice !== null
        ? t(notice)
        : checked.error !== null
          ? t(checked.error.key)
          : ''

      return h('div', { className: 'llmcl-page', 'aria-busy': saving ? 'true' : undefined },
        h('style', null, styles),
        readOnly ? h('p', { className: 'llmcl-hint', role: 'status' }, t('readonly')) : null,
        ...[
          ['defaultLimit', 'defaultLabel', 'defaultHint'],
          ['defaultRpm', 'defaultRpmLabel', 'rpmHint'],
          ['defaultTpm', 'defaultTpmLabel', 'tpmHint'],
        ].map(([field, label, hint]) => {
          const id = `${prefix}-${field}`
          const invalid = error?.area === field
          return h('div', { key: field, className: 'llmcl-field' },
            h('label', { htmlFor: id, className: 'llmcl-label' }, t(label)),
            h('input', {
              id, className: 'llmcl-input llmcl-number', type: 'number',
              min: 1, step: 1, inputMode: 'numeric', placeholder: t('unlimited'),
              value: draft[field], disabled,
              'aria-invalid': invalid ? 'true' : undefined,
              'aria-describedby': invalid ? `${id}-hint ${id}-error` : `${id}-hint`,
              onChange: event => edit({ ...draft, [field]: event.target.value }),
            }),
            h('p', { id: `${id}-hint`, className: 'llmcl-hint' }, t(hint)),
            invalid ? h('p', { id: `${id}-error`, className: 'llmcl-hint llmcl-error' }, t(error.key)) : null,
          )
        }),
        h('div', { className: 'llmcl-field' },
          h('label', { htmlFor: schedulingId, className: 'llmcl-label' }, t('schedulingLabel')),
          h('select', {
            id: schedulingId, className: 'llmcl-input', value: draft.scheduling, disabled,
            onChange: event => edit({ ...draft, scheduling: event.target.value }),
          },
          h('option', { value: 'fifo' }, t('schedulingFifo')),
          h('option', { value: 'fair' }, t('schedulingFair'))),
          h('p', { className: 'llmcl-hint' }, t('schedulingHint')),
        ),
        h('div', { className: 'llmcl-limits', role: 'group', 'aria-labelledby': rowsId },
          h('div', { id: rowsId, className: 'llmcl-label' }, t('limitsLabel')),
          h('p', { id: rowsHintId, className: 'llmcl-hint' }, t('limitsHint')),
          providerStatus === 'loading'
            ? h('p', { className: 'llmcl-hint', role: 'status' }, t('providersLoading'))
            : providerStatus === 'error'
              ? h('div', { className: 'llmcl-actions' },
                h('p', { className: 'llmcl-hint llmcl-error', role: 'status' }, t('providersLoadFailed')),
                h('button', {
                  type: 'button', className: 'llmcl-button', disabled: saving,
                  onClick: () => setProviderReload(value => value + 1),
                }, t('retry')),
              )
              : null,
          providerChoices.length > 0
            ? h('p', { className: 'llmcl-hint' },
              `${t('providersAvailable')} ${providerChoices.map(choice => choice.id).join(t('providerListSeparator'))}`)
            : null,
          h('datalist', { id: providerListId }, providerChoices.map(choice => h('option', {
            key: choice.id,
            value: choice.id,
            label: choice.name ?? choice.id,
          }))),
          draft.rows.length === 0
            ? h('p', { className: 'llmcl-hint' }, t('noLimits'))
            : draft.rows.map((row, index) => {
              const rowError = error?.index === index ? error : null
              const providerError = rowError?.area === 'provider' ? rowError : null
              const providerErrorId = `${prefix}-row-${index}-provider-error`
              const providerName = row.provider.trim() || `#${index + 1}`
              return h('div', { className: 'llmcl-row', key: index },
                h('label', { className: 'llmcl-field' },
                  h('span', { className: 'llmcl-hint' }, t('providerLabel')),
                  h('input', {
                    className: 'llmcl-input', list: providerListId,
                    'aria-label': `${t('providerLabel')} #${index + 1}`,
                    'aria-invalid': providerError === null ? undefined : 'true',
                    'aria-describedby': providerError === null
                      ? rowsHintId
                      : `${rowsHintId} ${providerErrorId}`,
                    value: row.provider, disabled,
                    onChange: event => edit({
                      ...draft,
                      rows: draft.rows.map((item, itemIndex) => itemIndex === index ? { ...item, provider: event.target.value } : item),
                    }),
                  }),
                  providerError === null
                    ? null
                    : h('p', { id: providerErrorId, className: 'llmcl-hint llmcl-error' }, t(providerError.key)),
                ),
                ...['limit', 'rpm', 'tpm'].map(field => {
                  const label = field === 'limit' ? t('limitLabel') : field.toUpperCase()
                  const limitError = rowError?.area === field ? rowError : null
                  const limitErrorId = `${prefix}-row-${index}-${field}-error`
                  return h('label', { key: field, className: 'llmcl-field' },
                    h('span', { className: 'llmcl-hint' }, label),
                    h('input', {
                      className: 'llmcl-input', type: 'number', min: 1, step: 1, inputMode: 'numeric',
                      'aria-label': `${label} #${index + 1}`,
                      'aria-invalid': limitError === null ? undefined : 'true',
                      'aria-describedby': limitError === null ? undefined : limitErrorId,
                      value: row[field], disabled,
                      onChange: event => edit({
                        ...draft,
                        rows: draft.rows.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: event.target.value } : item),
                      }),
                    }),
                    limitError === null
                      ? null
                      : h('p', { id: limitErrorId, className: 'llmcl-hint llmcl-error' }, t(limitError.key)),
                  )
                }),
                h('button', {
                  type: 'button', className: 'llmcl-button', disabled,
                  'aria-label': `${t('removeProvider')} ${providerName}`,
                  onClick: () => edit({ ...draft, rows: draft.rows.filter((_, itemIndex) => itemIndex !== index) }),
                }, t('removeProvider')),
                h('label', { className: 'llmcl-scope' },
                  h('input', {
                    type: 'checkbox', role: 'switch', checked: row.perModel === true, disabled,
                    'aria-label': `${t('perModel')} ${providerName}`,
                    onChange: event => edit({
                      ...draft,
                      rows: draft.rows.map((item, i) => i === index ? { ...item, perModel: event.target.checked } : item),
                    }),
                  }),
                  t('perModel'),
                  h('span', { className: 'llmcl-hint' }, t(row.perModel ? 'separateHint' : 'sharedHint')),
                ),
              )
            }),
          h('div', null,
            h('button', {
              type: 'button', className: 'llmcl-button', disabled,
              onClick: () => edit({ ...draft, rows: [...draft.rows, { provider: '', limit: '', rpm: '', tpm: '' }] }),
            }, t('addProvider')),
          ),
        ),
        h('p', { className: 'llmcl-hint' }, t('scopeHint')),
        h('div', { className: 'llmcl-actions' },
          h('button', { type: 'button', className: 'llmcl-button', disabled: saving || !dirty, onClick: resetDraft }, t('discard')),
          h('button', { type: 'button', className: 'llmcl-button llmcl-primary', disabled: !canSave || readOnly, onClick: save }, saving ? t('saving') : t('save')),
          h('div', { className: statusClass, role: 'status', 'aria-live': 'polite' }, statusText),
        ),
      )
    }

    function ConfigPage(props) {
      if (props.view === 'summary') return props.t('summary')
      return h(ConfigEditor, props)
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.llm'],
      apply(ctx) {
        ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== 'llm-concurrency' || !result.text) return
          const scope = ctx.get('sessions')?.scope(sessionId)
          const conversation = scope?.get('conversation')
          conversation?.input.for(scope).notify(result.kind === 'error' ? 'error' : 'info', result.text)
        })

        const loadProviders = async () => {
          const result = await ctx.remote.llm.listProviders()
          if (!result.ok) throw new Error(result.error?.message ?? 'failed to load providers')
          return result.value
        }
        const subscribeProviders = listener => ctx.remote.$on('llm/adapters-updated', listener)
        ctx.effect(() => ctx.locale.register(NS, messages))
        ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
          inject: () => ({ loadProviders, subscribeProviders }),
        }, ConfigPage))))
      },
    }
  },
})
