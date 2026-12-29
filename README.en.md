# LLM concurrency limits

[简体中文](README.md) · **English**

Limit concurrent requests, requests per minute (RPM) and tokens per minute (TPM) for each DeepSeek Harness (DSH) provider route. Queues are shared by provider by default. Individual providers can use separate queues per model.

## Installation

Supports DSH `^0.3.0-rc.4 || ^0.4.0-rc.1`, including stable 0.4.0.

Download the plugin archive (`.tgz`) from [GitHub Releases](https://github.com/Haru-L/dsh-llm-concurrency-limit/releases). Replace `web` with your target profile in the command below. For Desktop, use the in-app plugin manager.

```sh
dsh plugin --profile web add ./dsh-llm-concurrency-limit-1.3.0.tgz
```

All limits are off by default. The configuration page follows the DSH interface language. Commands and errors use the explicit DSH language preference or, if unset, the host system locale. Languages other than Chinese fall back to English.

## Configuration

Open **Plugins → Installed → LLM concurrency limits** and select **Configure** beside the `llm-concurrency-limit` row. Changes apply immediately to the current profile.

| Setting | Default key | Provider override | Meaning |
| --- | --- | --- | --- |
| Concurrency | `defaultLimit` | `limits` | Maximum number of active requests |
| RPM | `defaultRpm` | `rpmLimits` | Request starts in a rolling 60-second window |
| TPM | `defaultTpm` | `tpmLimits` | Token budget for a rolling 60-second window |

**Allow a 10% safety margin for TPM.** For a provider limit of 2,000,000 TPM, enter `1800000`. The plugin uses the value as entered without deducting another margin.

Use positive integers. A blank or null provider field inherits the corresponding default. A blank or null default leaves that dimension unlimited. Provider keys are DSH route IDs (`options.provider`). Select one from the model catalog or enter an ID manually. The list refreshes when routes change. You can retry a failed lookup. Changes in another window refresh the draft, and the editor checks for conflicts when saving.

You can also edit the active profile's `cordis.patch.yml` directly. The desktop profile uses `~/.dsh/profiles/desktop/cordis.patch.yml`. Check `agent-default-model` for the current route.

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

Here, `deepseek-account` allows one active request, 20 starts per minute and a budget of 1,800,000 TPM. Each other provider allows two active requests and 60 starts per minute with no TPM limit. Invalid updates leave existing limits in place. If a YAML error prevents the plugin from loading, requests bypass it. Check the plugin row for diagnostics.

### Separate limits per model

Enable **Separate limits per model** on a provider row, or add the following under `config` in the example above.

```yaml
    perModel:
      deepseek-account: true
```

Each model gets the full concurrency, RPM and TPM limits. Leave all three blank to inherit the defaults. In the example, two models together can run two concurrent requests, start 40 requests per minute and use 3,600,000 TPM. **Keep this off for account-wide quotas** by omitting the entry or setting it to `false`.

Queues use `options.model` as supplied. Aliases count separately. Missing IDs share one unknown-model queue within the provider. Switching modes preserves waiting order, active requests, RPM history, TPM reservations and settled usage. If merging exceeds a limit, active streams continue and new requests wait for capacity. FIFO and fair scheduling apply within each queue.

## Queue behavior

- All sessions in one DSH process share the limits of each queue. Every call through `llm/stream` counts, including in-process subagents, titles and summaries. External agents and other DSH processes have separate accounting. There is no daily quota.
- Requests join the queue when stream consumption begins. Waiting consumes no quota. There is no queue timeout or separate waiting indicator. Stop the operation to cancel through its `AbortSignal`.
- A concurrency slot stays occupied until iteration ends, fails or closes, even after a finish chunk. Each start counts toward RPM for 60 seconds, including failed or cancelled calls. Bursts are allowed. The DSH `llm-retry` plugin handles eligible agent retries. Backoff holds no slot, and each retry queues again.
- Changing RPM or TPM preserves the corresponding window. Turning a limit off clears its history. Re-enabling it counts newly admitted requests. Disabling or reloading the plugin releases queued requests immediately and lets active calls finish. A new instance starts with fresh counters.

### Token reservations and settlement

Before admission, the plugin estimates one input token per three UTF-8 bytes of JSON containing `system`, `messages` and `tools`. It reserves 4,096 output tokens or a smaller requested `maxTokens` without changing the request. A single estimate above the TPM limit fails with an error.

The budget must cover all usage settled in the last 60 seconds, all outstanding reservations and the new estimate. Even streams lasting over a minute retain their reservations.

When a stream ends, fails or closes, the last valid usage sample replaces its reservation for 60 seconds. A positive `usage.totalTokens` takes precedence. Otherwise, the plugin adds uncached input, cache reads, cache writes and output. Reasoning tokens count only once. Missing or invalid usage leaves the estimate in place for that window.

Images, long outputs and provider-specific cache rules can affect accuracy. Overruns delay subsequent requests. Local estimates cannot guarantee compliance with the provider's exact quota.

### Scheduling

- `fifo` (default) follows arrival order.
- `fair` prioritizes interactive calls without a `purpose` over background work such as compaction, titles and automatic reviews. It rotates between sessions by `sessionId` within each priority. Retries have no extra priority. Sustained interactive traffic can delay background work.

## Monitoring

Run `/llm-concurrency` in a session to check limits without calling a model. On desktop the result appears above the session input.

```text
LLM concurrency: scheduling=fifo, defaultLimit=2, defaultRpm=60, defaultTpm=unlimited
deepseek-account: limit=1, active=1, queued=2, oldestWait=142ms, rpm=12/20
  tpm=1500000/1800000, used=1300000, reserved=200000, available=300000
```

Here 12 of 20 starts have been used. TPM includes settled usage and outstanding reservations. The configuration page only edits limits. Host plugins can read the same counters through the snapshot service.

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

In separate mode the command lists each model. The provider snapshot includes `perModel: true` and a `models` array with individual limits, counters and model IDs (`model: null` for unknown). Provider totals have no additional cap. Shared queues retain the original snapshot shape. A null limit means unlimited. Disabled counters report zero. Host debug logs include provider IDs, queue sizes and timing without prompts, responses or tool arguments.

## Development

```sh
pnpm test
pnpm run test:integration
```

The first command runs unit and configuration UI tests. Integration tests use real Cordis and LlmRuntime services with test adapters and require `DSH_NODE_EXECUTABLE` and `DSH_INSTALL_DIR` from a DSH environment.

## Releases

Push a tag matching `v` plus the exact `package.json` version, for example `v1.3.0`. The [release workflow](.github/workflows/release.yml) runs unit tests, checks the tag and publishes three assets to GitHub Releases. It needs Contents write access. Run integration tests locally before tagging.

- `dsh-llm-concurrency-limit-<version>.tgz` contains the installable plugin built with `pnpm pack`.
- `dsh-llm-concurrency-limit-<version>-source.tar.gz` contains the tagged source from `git archive`.
- `SHA256SUMS` lists SHA-256 checksums for both archives.
