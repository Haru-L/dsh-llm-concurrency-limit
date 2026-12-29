# 模型请求并发限制

**简体中文** · [English](README.en.md)

这个插件在 `llm/stream` 拦截点按 DSH provider 路由 ID 限制并发数、每分钟请求数（RPM）和每分钟 token 数（TPM）。默认按 provider 排队，也可对指定 provider 按模型分别排队。不同 provider 的队列互不影响。

## 安装

支持 DSH `^0.3.0-rc.4 || ^0.4.0-rc.1`，包含 0.4.0 正式版。

从 [GitHub Releases](https://github.com/Haru-L/dsh-llm-concurrency-limit/releases) 下载插件包 `.tgz`，以下命令以 `web` 为例，请将其替换为目标 profile 名。Desktop 用户请通过应用内的插件管理器安装。

```sh
dsh plugin --profile web add ./dsh-llm-concurrency-limit-1.3.0.tgz
```

初次安装默认不限流。插件配置页跟随 DSH 界面语言。命令和错误提示优先使用 DSH 明确设置的语言，未设置时使用宿主系统语言，中文以外的语言回退到英文。

## 配置

在 DSH 打开「插件」→「已安装」→「模型请求并发限制」，再打开 `llm-concurrency-limit` 这一行标题旁的「配置」控件（读作「配置 模型请求并发限制」），即可编辑：

- **默认并发上限**：适用于没有单独设置上限的 provider；留空表示不限制。
- **默认 RPM 上限**：每个 provider 在滚动 60 秒内允许启动的请求数，留空表示不限制。
- **默认 TPM 上限** 适用于每个 provider，留空表示不限制。建议预留 **10% 安全余量**，例如服务端上限为 2,000,000 TPM 时填写 `1800000`。插件按填写值限流，不再额外扣减。
- **按 provider 设置的上限** 可以任意组合并发数、RPM 和 TPM。留空的字段沿用对应默认值。键是 DSH 的 provider 路由 ID，也就是模型请求里的 `options.provider`。可以添加、修改或移除。可从模型目录选择 provider，也可手动输入 ID，例如 `deepseek-account`。也可在 `cordis.patch.yml` 的 `agent-default-model` 项中查看当前值。
- **调度方式**：`fifo`（默认）或 `fair`，含义见下文。

配置页的 provider 列表来自模型目录，会随模型路由变化自动刷新；读取失败时会显示错误和重试入口。若配置在另一个页面或窗口被修改，当前草稿会被刷新并提示重新编辑。保存时也会检测配置版本冲突。

配置改动会立即写入当前 profile 并生效，不需要重启 DSH。也可以等效地直接编辑当前 profile 的 `cordis.patch.yml`（Desktop 为 `~/.dsh/profiles/desktop/cordis.patch.yml`）：

```yaml
- id: llm-concurrency-limit
  name: '@local/dsh-llm-concurrency-limit'
  config:
    defaultLimit: 2
    limits:
      deepseek-account: 1
    defaultRpm: 60
    rpmLimits:
      deepseek-account: 20
    tpmLimits:
      deepseek-account: 1800000
    scheduling: fifo
```

上限必须是正整数，可省略，`null` 等同于未设置。`limits` 覆盖 `defaultLimit`，`rpmLimits` 覆盖 `defaultRpm`，`tpmLimits` 覆盖 `defaultTpm`。三项独立生效，没有配置的维度不限。上例中，`deepseek-account` 最多同时运行 1 个请求，每 60 秒最多启动 20 次，TPM 预算为 1,800,000。其他 provider 各自最多并发 2 个、每 60 秒启动 60 次。

如果配置值非法，新值会被拒绝；原配置继续生效。若通过手写 YAML 写错并导致插件行加载失败，模型请求就不会经过本插件限制，请先根据插件行的诊断修正。

### 按模型独立限流

默认情况下，同一 provider 的所有模型共享额度。如果服务端按模型分配额度，在对应 provider 行开启「按模型独立限流」，或在上例的 `config` 下增加以下字段。

```yaml
    perModel:
      deepseek-account: true
```

开启后，每个模型分别获得完整的并发、RPM 和 TPM 额度，三个上限都可留空以继承默认值。上例中两个模型合计最多并发 2 个请求、每分钟启动 40 次、使用 3,600,000 TPM。**若服务端按账号共享额度，请保持关闭**（省略或设为 `false`）。

模型按 `options.model` 区分，不合并别名。缺少模型 ID 的请求在该 provider 内共用一个未知模型队列。切换时保留排队顺序、在途请求、RPM 记录、TPM 预留和结算记录。合并后超限时，已有请求继续运行，新请求等待额度恢复。FIFO 和公平调度分别在各队列内生效。

## 行为

- 同一队列的额度由当前 DSH 进程内的所有会话共享。所有经 `llm/stream` 的模型调用都计入，包括本进程内 spawn/fork 的子代理、标题生成和压缩摘要。走 ACP、Claude Code、Codex 或 DSH SDK 等进程外子代理的模型请求不在本进程的统计范围内。
- 请求真正开始消费流时才申请名额；从 provider 调用开始一直占用到流结束、报错、取消或消费者关闭流。收到结束分片不会提前释放名额，必须等迭代结束。
- 并发、RPM 和 TPM 都允许时才启动请求。每次启动占用一次 RPM，满 60 秒后自动归还。允许在窗口内集中使用额度。请求启动后即使失败或取消也计次，重试另计。等待中的请求不占用任何额度。
- 调高或调低 RPM 时保留窗口内的启动记录，关闭 RPM 会清空记录。重新开启时从零计数。
- 排队中的请求沿用调用方的 `AbortSignal`：被取消时从队列移除，不占名额。没有队列超时。
- 排队期间没有单独的界面提示，会话保持运行；可以在会话中停止当前操作来取消排队请求。
- 本插件不重试模型请求。DSH 已有的 `dsh-llm-retry` 插件仍在同一轮次的 `agent/request-error` 边界处理重试，且只处理 agent 轮次内、提供方 `retryPolicy` 允许的错误。每次重试都和其他新请求一样重新排队；退避期间不占名额。
- 这里不限制每日额度，也不能跨多个 DSH 进程共享计数。
- 禁用或升级重载插件时，正在运行的请求会正常结束；仍在排队的请求会被立即放行，不再继续等待旧限额。之后重新启用时由新实例管理，新旧实例的额度不共享。在配置页里修改 `volatile` 配置字段不会重载插件。

### TPM 预留与结算

- 放行前将 `system`、`messages` 和 `tools` 序列化为 JSON，按每 3 个 UTF-8 字节约 1 个 token 估算输入。输出预留 4096 个 token，若请求的 `maxTokens` 更小则按较小值预留。预留不会修改请求参数。单次预估超过整个 TPM 上限时会报错。
- 最近 60 秒的已结算用量加上所有在途预留和新请求预估值，必须不超过上限。流运行超过 60 秒也保留预留额度。
- 流结束、失败或中途关闭时，用最后一份有效用量替换预留值。优先取正数 `usage.totalTokens`，否则合计未缓存输入、缓存读取、缓存写入和输出，推理用量不重复累加。没有有效用量时按预留值结算。结算记录从流结束起保留 60 秒。
- 调整 TPM 时保留已有记录和预留，关闭后清零。重新开启后仅统计新放行的请求。
- 图片、长输出和不同的缓存计量规则可能使估算偏离实际值。超出预留时会按实际用量推迟后续请求，无法保证服务端永不超限。

### 调度方式

- `fifo`（默认）：严格按到达顺序等待。
- `fair`：等待队列中，交互请求（没有 `purpose` 的请求）优先于后台请求（例如压缩、标题生成、自动审阅）；同优先级的请求按会话 `sessionId` 轮转。公平模式只改变排队顺序，不改变上限和计数。插件无法区分一次普通调用是不是重试，因此不对重试提供额外优先级。

公平模式可能使连续的后台请求等待更久；需要严格按到达顺序时使用默认的 `fifo`。

## 观测

在 DSH 中输入 `/llm-concurrency` 命令，可以直接查看当前调度方式、默认上限和各 provider 的占用与排队情况；该命令不会发起模型请求。桌面版会在当前会话的输入框上方显示结果。例如：

```text
模型请求限制　调度=fifo，默认并发上限=2，默认 RPM=60，默认 TPM=不限
deepseek-account　并发上限=1，运行中=1，排队中=2，最长等待=142ms，RPM=12/20
  TPM=1500000/1800000，已结算=1300000，已预留=200000，可用=300000
```

在 DSH Host 启用 debug 日志时，插件会在入队、获得名额、释放和取消时记录 provider、`active`、`queued` 和等待时间；不会记录 prompt、响应内容或工具参数。

其他宿主插件可以通过只读快照服务查看当前状态：

```js
ctx.get('llmConcurrencyLimit').snapshot()
// {
//   scheduling: 'fifo',
//   defaultLimit: 2,
//   defaultRpm: 60,
//   defaultTpm: null,
//   providers: [{ provider, limit, rpmLimit, rpmUsed, tpmLimit, tpmUsed, tpmReserved, active, queued, oldestWaitMs }],
// }
```

`TPM` 显示已结算与在途预留之和及上限，可用额度为剩余预算。

`RPM=12/20` 表示最近 60 秒已启动 12 次，上限为 20 次。开启独立限流后，命令按模型列出用量。快照中该 provider 的 `perModel` 为 `true`，`models` 数组列出各模型的 `model`（未知为 `null`）、上限和计数。provider 层汇总用量，无额外总上限。共享模式沿用原快照结构。快照中的上限为 `null` 表示不限制，未开启 RPM 时 `rpmUsed` 为 0。配置页面目前只编辑配置，不显示实时快照；实时状态可以查看 `/llm-concurrency` 或调用快照服务。

## 开发

```sh
pnpm test               # 单元测试与配置页交互测试
pnpm run test:integration  # 使用当前 DSH 的真实 Cordis / LlmRuntime
```

`test:integration` 依赖 DSH 会话环境中的 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR`。

## 发布

推送与 `package.json` 版本匹配的 tag（例如 `v1.3.0`）后，[发布工作流](.github/workflows/release.yml)会运行单元测试并创建或更新 GitHub Release，上传：

- `dsh-llm-concurrency-limit-<version>.tgz`：`pnpm pack` 生成的插件包，可用 `dsh plugin --profile web add ./dsh-llm-concurrency-limit-<version>.tgz` 安装。
- `dsh-llm-concurrency-limit-<version>-source.tar.gz`：`git archive` 生成的源码包。
- `SHA256SUMS`：上述两个文件的 SHA-256 校验值。

tag 必须是 `v` 加 `package.json` 的 `version`，否则工作流会失败。工作流只运行不依赖已安装 DSH 的单元测试；`pnpm run test:integration` 仍需在本机 DSH 环境中运行。仓库的 Actions 需要允许 `GITHUB_TOKEN` 写入 Contents。
