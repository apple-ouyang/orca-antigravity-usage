# Antigravity & OMP Usage for Orca

An unofficial community plugin (Manifest v2) for [Orca](https://orca.dev) that monitors local Antigravity (`agy` CLI) 5-hour/weekly quota and optional OMP (`omp` CLI) Google AI Ultra monthly quota across multiple accounts in Orca's status bar and a quiet, Magpie-inspired sidebar panel.

[Open in Orca](https://orca.dev/plugins/apple-ouyang.antigravity-usage?catalog=community)

## Features

- **Status bar summary & live tooltip**: Displays the active account's 5-hour usage percentages (Gemini & Claude/GPT) in Orca's bottom status bar, with a live-ticking tooltip showing all 4 windows, local reset clocks, and relative update time.
- **Streamlined multi-account sidebar panel**:
  - Lists all saved Orca Antigravity accounts in clean, low-glare cards (dark & light themes, responsive 2-column grid on wider sidebars).
  - **Three-way view switcher (`All` / `Antigravity` / `OMP`)**: Switch between a combined stacked view and focused single-provider views; remembers your last selected tab locally.
  - **All-account health & quota checks**: Click **Refresh All** to silently verify every tokenized account in isolated sandboxes without changing your active login, or **Capture N Tokens** / **Re-capture Tokens** when accounts are missing saved tokens (temporarily switches only those accounts to capture tokens, restores your active login, then sandbox-refreshes only the accounts just captured; the current account's existing quota is not re-read through the live keychain). Clearly surfaces account health badges and verbatim official errors (Terms-of-Service disabled, signed out / expired login, unsupported region, verification required, account ineligible, or official CLI/API errors), paired with live per-second reset countdowns (`4d 11h 51m`, `42m 18s`) and local reset clocks (`14:21`, `Tomorrow 02:14`, `12/05 21:12`).
  - **One-click manual switching**: Click **Switch** on any Orca account to switch your active `agy` account directly via `orca account select` and inspect its live quota/status — manual switching never auto-hops to a different account behind your back.
  - **Follows Orca pause and delete**: Accounts paused in Orca's native Antigravity auto-switch show a **Paused** / **已暂停** badge, leave this plugin's switch pool, and are skipped by **Refresh All** (manual **Switch** still works). Accounts removed from Orca's roster are pruned from this plugin's cache and stored tokens after a successful non-empty roster fetch; an empty or failed roster does not wipe cache.
  - **Optional auto-switch (off by default)**: Disabled by default so it stays out of the way of Orca's native Antigravity auto-switching. Toggle it directly from the sidebar panel's **Auto-switch** switch (persisted locally and synced when changed in **Settings → Plugins → Antigravity Usage → `autoSwitchEnabled`**), click **`?`** for an inline breakdown of all 3 strategies (`Gemini only`, `Opus exhausted`, `Gemini / Opus`), choose the strategy from the dropdown on the same row, and control per-account membership (`In Pool` / `Excluded`). Uses **Earliest Deadline First (EDF)** ranking (with `5h < 90%` tier protection, a **48h post-expiry live probe window** for non-auto-renewing plans that immediately preempts and drains verified-alive accounts first without the 2h lead margin or 8% proactive buffer, and auto-renewing plans exempt from ledger expiry cutoffs) and proactively rotates after global resets or when the active account rolls over to a new 7-day cycle so expiring quota is never wasted — while respecting manually selected accounts until they exhaust, error, reset, or hit a global reset. Orca-paused accounts are excluded from the pool. Account blocks (`tos_disabled`, `region_unsupported`, `account_ineligible`) detected from agy logs or official errors are skipped during auto-switch; `region_unsupported` and `account_ineligible` clear immediately as soon as a refresh `/usage` passes agy's eligibility check (and non-fatal AICode CCPA fallback warnings are ignored), while `tos_disabled` requires a manual refresh probe to confirm recovery.
  - **OMP (Google AI Ultra) monthly usage & pinning (optional)**: When the local `omp` CLI is installed, displays all Google AI Ultra accounts with monthly allowance percentages, per-model usage breakdown, reset countdowns, exhausted/disabled badges, and shared subscription plan/expiry tags. Includes one-click **Pin** / **Unpin** controls (via official `omp config set auth.accountPolicies`, preserving non-Ultra provider policies) with an inline confirmation notice and **`?`** help explaining auto-balancing vs. provider-wide pinning. Gracefully degrades if `omp` is not installed.
  - **Background Global Gemini Reset Sync, Sudden-Reset Self-Check & Forecast**: Uses decoupled conditional HTTP polling (`ETag`/`Last-Modified` → `304` with backoff, independent of `agy` polling): **`60s`** primary feed (`antigravity-resets.com/api/v1/status`, backing off `1m → 2m → 4m → 8m → 10m` and honoring `Retry-After`), **`60m`** slow mirrors (`geminireset.net/api/v1/status.json` and `resetgemini.com/rss.xml`, configurable via `globalResetFeedUrl`, automatically accelerated to **`15m`** when the primary fails ≥2 times), and **`60m`** forecast (`geminireset.net/api/v1/forecast.json`). Also detects **local sudden resets** via dual-account confirmation (active + independent backup weekly drop with unchanged `resetsAt`). Confirmed resets (external or self-checked, deduplicated bidirectionally) trigger an immediate Orca notification, run serial full-pool reconciliation with bounded **`+5m` / `+15m` propagation rechecks**, and perform a single EDF re-evaluation on fresh real readings (never clearing Claude/GPT usage).
- **Isolated sandbox refreshes**: Non-active accounts are refreshed inside temporary `0700` HOME directories (`agy -p /usage --output-format json`) using file-backed tokens stored encrypted via Orca's `secrets:own` API, never clobbering your active Keychain login.
- **Plan & expiry badges**: Click any account's badge or expiry text to set plan tier (`Ultra 20x`, `Ultra 20x (Family)`, `Ultra 5x`, `Pro`, `Free`) and renewal/expiry date, persisted in `storage:own`, or optionally pre-fill from a local CSV ledger via `subscriptionCsvPath` / `AGY_SUBSCRIPTION_CSV`.
- **Remote Orca Server Sync (E2EE)**: When you connect a client machine (such as Windows or a laptop without local `agy`) to a paired Remote Orca Server that also runs **Antigravity Usage**, the plugin automatically discovers your paired server from Orca's `orca-environments.json` and mirrors live quota, plan/expiry badges, refresh actions, and one-click host account switching over Orca's existing end-to-end encrypted WebSocket channel — with zero extra ports and zero credentials or CSV files leaving the host machine.
- **Multilingual UI**: Automatically follows Orca's UI locale (`English` / `简体中文`), overridable in plugin settings.
- **Safe polling guard**: Automatically stops background polling if `agy` ever treats `/usage` as a prompt turn so it never burns quota.

## Prerequisites

- [Orca](https://orca.dev) `>=1.4.248`
- The official Antigravity CLI (`agy`) installed on your machine (`$AGY_BIN`, `~/.local/bin/agy`, `/opt/homebrew/bin/agy`, or `/usr/local/bin/agy`).
- *(Optional)* Local `omp` CLI (`$OMP_BIN`, `~/.bun/bin/omp`, `~/.local/bin/omp`, `/opt/homebrew/bin/omp`, or `/usr/local/bin/omp`) for the OMP Google AI Ultra section.

## Install

### From the Orca Plugin Directory

Search for **Antigravity Usage** in Orca (**Settings → Plugins**), or install directly via CLI:

```bash
orca plugin install apple-ouyang/orca-antigravity-usage
```

Because this plugin uses `trusted-worker` to invoke the local `agy` CLI and `orca account` commands, Orca prints the capability summary and approval fingerprint on first install; approve it in **Settings → Plugins** or pass `--approve <fingerprint>`.

## Configuration

Configure under **Settings → Plugins → Antigravity Usage**:

| Setting | Default | Description |
| --- | --- | --- |
| `uiLanguage` | `auto` | Panel interface language (`Follow Orca`, `English`, `简体中文`). |
| `pollIntervalMinutes` | `15` | Background refresh interval for the active account (`5`–`120` minutes). Non-active accounts refresh on demand only. |
| `warnThresholdPercent` | `80` | Used-percentage threshold (`50`–`99`) for warning highlight and desktop notification. |
| `subscriptionCsvPath` | `""` | Optional path (supports `~/`) to a local CSV file with `email`, `product`/`plan`, `expires_at`, and `status` columns. Only those 4 columns are read; notes/password columns are ignored. |
| `remoteServer` | `""` | Leave empty for `Auto` (uses local `agy` when available, or automatically mirrors your paired Remote Orca Server when local `agy` is absent). Set a saved Remote Orca Server name/ID to mirror that host, or `local` to force local-only. |
| `autoSwitchEnabled` | `false` | Optional. Disabled by default (Orca supports native auto-switching). Turn on in plugin settings only if you want this plugin to automatically switch accounts when monitored usage reaches `autoSwitchThresholdPercent`. |
| `autoSwitchStrategy` | `gemini` | Quota strategy for auto-switch and `switchNext`: `gemini` (Gemini quota only, default), `opus` (switch when Opus / Claude/GPT quota is exhausted), or `either` (either Gemini or Opus exhausted). Also switchable directly from the sidebar panel dropdown when auto-switch is enabled. |
| `autoSwitchThresholdPercent` | `98` | Used-percentage threshold (`80`–`100`) on monitored windows that triggers auto-switch. |
| `autoSwitchMode` | `normal` | Run mode: `normal` (uses `pollIntervalMinutes` and `autoSwitchThresholdPercent`) or `burst` (auto-enables auto-switch, polls active account every `burstPollIntervalMinutes`, and hot-switches at `burstFiveHourThresholdPercent` / `burstWeeklyThresholdPercent`). Saved backups refresh only near/after resets, during the 48h post-expiry live probe window, on sudden-reset confirmation, after confirmed global resets, or right before switching. |
| `burstPollIntervalMinutes` | `2` | Active-account polling interval (`1`–`15` minutes) while in `burst` mode. Idle saved backups are never polled purely by age in the background. |
| `burstFiveHourThresholdPercent` | `90` | 5-hour used-percentage threshold (`50`–`100`) in `burst` mode (default 90%, leaving 10% headroom for in-flight runs). |
| `burstWeeklyThresholdPercent` | `95` | Weekly used-percentage threshold (`50`–`100`) in `burst` mode (default 95%, leaving 5% headroom for in-flight runs). |
| `autoSwitchManualHoldMinutes` | `120` | Minutes (`0`–`1440`, default 2 hours; also adjustable inside the sidebar's Automation panel) to pause proactive EDF switching after a manual switch. Exhaustion, errors, cycle rollover, or global resets still switch immediately, and you can cancel the hold with one click. |
| `globalResetFeedEnabled` | `true` | Decoupled conditional HTTP polling (`ETag`/`304` + backoff): `60s` primary `antigravity-resets.com`, `60m` slow mirrors (`geminireset.net` / `resetgemini.com`, `15m` if primary fails ≥2×), and `60m` forecast. Confirmed resets (including local sudden-reset dual-account confirmation) notify once, run serial full reconciliation (`+5m`/`+15m` propagation recheck), and run one EDF re-evaluation. Non-auto-renewing plans also get 48h post-expiry live probing and drain first if alive. |
| `globalResetFeedUrl` | `https://resetgemini.com/rss.xml` | Public HTTPS RSS 2.0 feed listing global Antigravity Gemini quota resets. |
| `autoWakeupEnabled` | `false` | *(Experimental, off by default)* Sends one lightweight `ping` via the official `agy` CLI in an isolated sandbox after a pooled account's weekly quota resets (1–3 minutes jitter for fresh resets, immediate when overdue >5m or unstarted at 0% used). Also toggleable directly from the sidebar panel's **Auto wake-up** switch. Missing tokens for pooled accounts are auto-captured by briefly switching to the Orca account, restoring the previous active login, and refreshing real reset timers first. Verifies fresh `/usage` before pinging, skips paused/blocked/dead accounts, enforces a 10-minute cooldown and per-cycle dedup. Unattended prompts carry a small Terms of Service risk. |
| `autoWakeupScope` | `gemini` | Weekly bucket scope for `autoWakeupEnabled`: `gemini` (`gemini-helium-low`, default) or `both` (also wakes Claude/GPT weekly using `claude-sonnet-5-5-low`). |

If Orca's plugin worker does not inherit shell proxy variables, the plugin optionally reads proxy exports from `~/.config/shell/proxy.env` or macOS system proxy settings (`scutil --proxy`) before calling `agy`.

## Permissions & Privacy

- `trusted-worker`: Runs `agy -p /usage --output-format json`, `orca account list/select`, and (when installed) `omp token google-ai-ultra --list`, `omp usage --json`, and `omp config get/set auth.accountPolicies` locally on your machine. Never reads raw OAuth token files directly for `omp` and never logs emails or credentials.
- `settings:own`: Reads your plugin settings.
- `storage:own`: Persists cached quota readings and manual plan/expiry tags across restarts.
- `secrets:own`: Stores captured or plugin-authorized OAuth tokens encrypted via Orca's secret store. Tokens are never logged or sent to the panel.
- `notifications:show`: Notifies once when a quota window crosses your warning/critical threshold.

> Disclaimer: This is an independent community plugin and is not affiliated with, endorsed by, or officially supported by Google or Stably/Orca.

## Development & Verification

```bash
node --test index.test.mjs
orca plugin validate .
```

## CLI (`cli.mjs` / `agy-quota`)

Expose quota inspection, ResetGemini RSS checks, and switch-pool rotation for automations or agents:

```bash
node cli.mjs status [--live] [--json]
node cli.mjs reset-check [--dry-run] [--json]
node cli.mjs switch-next [--max-used 98] [--allow-unread] [--refresh] [--dry-run] [--json]
node cli.mjs switch <account-id|email|label> [--refresh] [--dry-run] [--json]
node cli.mjs mode [status] [--json]
node cli.mjs mode set <normal|burst> [--json]
node cli.mjs refresh [--json]
```

Symlinking or wrapping `cli.mjs` (for example at `~/.local/bin/agy-quota`) lets Orca bots or shell automations inspect active quota headroom, apply `ResetGemini` cache clears, and rotate to the next pooled Orca Antigravity account before relaunching exhausted sessions via `orca agent launch`.

## License

[MIT](LICENSE)
