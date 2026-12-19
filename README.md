# 模型请求并发限制

这个插件在 `llm/stream` 拦截点按 DSH provider 路由 ID 限制同时进行的模型请求。达到上限后，新请求进入该 provider 的等待队列；不同 provider 的队列互不影响。

## 配置

在 DSH 打开「插件」→「已安装」→「模型请求并发限制」，再打开 `llm-concurrency-limit` 这一行标题旁的「配置」控件（读作「配置 模型请求并发限制」），即可编辑：

- **默认并发上限**：适用于没有单独设置上限的 provider；留空表示不限制。
- **按 provider 设置的上限**：键是 DSH 的 provider 路由 ID，也就是模型请求里的 `options.provider`。可以添加、修改或移除。配置页会从模型目录列出当前 provider 供选择。例如本机当前 desktop profile 的默认 provider 是 `deepseek-account`；也可在 `cordis.patch.yml` 的 `agent-default-model` 项中查看当前值。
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
    scheduling: fifo
```

上限必须是正整数，`defaultLimit` 可以省略；把某项设为 `null` 等同于未设置。显式列出的 provider 使用 `limits` 中的值；其余 provider 使用 `defaultLimit`；既未列出、也没有 `defaultLimit` 的 provider 不限制。

如果配置值非法，新值会被拒绝；原配置继续生效。若通过手写 YAML 写错并导致插件行加载失败，模型请求就不会经过本插件限制，请先根据插件行的诊断修正。

## 行为

- 同一 provider 的额度由当前 DSH 进程内的所有会话共享。所有经 `llm/stream` 的模型调用都计入，包括本进程内 spawn/fork 的子代理、标题生成和压缩摘要。走 ACP、Claude Code、Codex 或 DSH SDK 等进程外子代理的模型请求不在本进程的统计范围内。
- 请求真正开始消费流时才申请名额；从 provider 调用开始一直占用到流结束、报错、取消或消费者关闭流。收到结束分片不会提前释放名额，必须等迭代结束。
- 排队中的请求沿用调用方的 `AbortSignal`：被取消时从队列移除，不占名额。没有队列超时。
- 排队期间没有单独的界面提示，会话保持运行；可以在会话中停止当前操作来取消排队请求。
- 本插件不重试模型请求。DSH 已有的 `dsh-llm-retry` 插件仍在同一轮次的 `agent/request-error` 边界处理重试，且只处理 agent 轮次内、提供方 `retryPolicy` 允许的错误。每次重试都和其他新请求一样重新排队；退避期间不占名额。
- 这里只限制并发数，不限制 RPM、TPM 或每日额度；也不能跨多个 DSH 进程共享计数。
- 禁用或升级重载插件时，正在运行的请求会正常结束；仍在排队的请求会被立即放行，不再继续等待旧限额。之后重新启用时由新实例管理，新旧实例的额度不共享。在配置页里修改 `volatile` 配置字段不会重载插件。

### 调度方式

- `fifo`（默认）：严格按到达顺序等待。
- `fair`：等待队列中，交互请求（没有 `purpose` 的请求）优先于后台请求（例如压缩、标题生成、自动审阅）；同优先级的请求按会话 `sessionId` 轮转。公平模式只改变排队顺序，不改变上限和计数。插件无法区分一次普通调用是不是重试，因此不对重试提供额外优先级。

公平模式可能使连续的后台请求等待更久；需要严格按到达顺序时使用默认的 `fifo`。

## 观测

在 DSH 中输入 `/llm-concurrency` 命令，可以直接查看当前调度方式、默认上限和各 provider 的占用与排队情况；该命令不会发起模型请求。例如：

```text
LLM concurrency: scheduling=fifo, defaultLimit=2
deepseek-account: limit=2, active=1, queued=2, oldestWait=142ms
```

在 DSH Host 启用 debug 日志时，插件会在入队、获得名额、释放和取消时记录 provider、`active`、`queued` 和等待时间；不会记录 prompt、响应内容或工具参数。

其他宿主插件可以通过只读快照服务查看当前状态：

```js
ctx.get('llmConcurrencyLimit').snapshot()
// {
//   scheduling: 'fifo',
//   defaultLimit: 2,
//   providers: [{ provider, limit, active, queued, oldestWaitMs }],
// }
```

`limit` 或 `defaultLimit` 为 `null` 表示不限制。配置页面目前只编辑配置，不显示实时快照；实时状态可以查看 `/llm-concurrency` 或调用快照服务。

## 开发

```sh
pnpm test               # 单元测试与配置页交互测试
pnpm run test:integration  # 使用当前 DSH 的真实 Cordis / LlmRuntime
```

`test:integration` 依赖 DSH 会话环境中的 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR`。

## 发布

推送与 `package.json` 版本匹配的 tag（例如 `v1.0.0`）后，[发布工作流](.github/workflows/release.yml)会运行单元测试并创建或更新 GitHub Release，上传：

- `dsh-llm-concurrency-limit-<version>.tgz`：`pnpm pack` 生成的插件包，可用 `dsh plugin add ./dsh-llm-concurrency-limit-<version>.tgz` 安装。
- `dsh-llm-concurrency-limit-<version>-source.tar.gz`：`git archive` 生成的源码包。
- `SHA256SUMS`：上述两个文件的 SHA-256 校验值。

tag 必须是 `v` 加 `package.json` 的 `version`，否则工作流会失败。工作流只运行不依赖已安装 DSH 的单元测试；`pnpm run test:integration` 仍需在本机 DSH 环境中运行。仓库的 Actions 需要允许 `GITHUB_TOKEN` 写入 Contents。
