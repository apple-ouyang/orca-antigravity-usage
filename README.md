# Antigravity Usage for Orca

An unofficial community plugin (Manifest v2) for [Orca](https://orca.dev) that monitors local Antigravity (`agy` CLI) 5-hour and weekly quota across multiple accounts in Orca's status bar and a quiet, Magpie-inspired sidebar panel.

[Open in Orca](https://orca.dev/plugins/apple-ouyang.antigravity-usage?catalog=community)

## Features

- **Status bar summary & live tooltip**: Displays the active account's 5-hour usage percentages (Gemini & Claude/GPT) in Orca's bottom status bar, with a live-ticking tooltip showing all 4 windows, local reset clocks, and relative update time.
- **Streamlined multi-account sidebar panel**:
  - Lists all saved Orca Antigravity accounts in clean, low-glare cards (dark & light themes, responsive 2-column grid on wider sidebars).
  - **All-account health & quota checks**: Click **Check All** to verify every synced account in isolated sandboxes without changing your active login, or **Sync Accounts** to capture missing Orca tokens and inspect all accounts. Clearly surfaces account health badges and verbatim official errors (Terms-of-Service disabled, signed out / expired login, unsupported region, verification required, account ineligible, or official CLI/API errors), paired with live per-second reset countdowns (`4d 11h 51m`, `42m 18s`) and local reset clocks (`14:21`, `Tomorrow 02:14`, `12/05 21:12`).
  - **One-click manual switching**: Click **Switch** on any Orca account to switch your active `agy` account directly via `orca account select` and inspect its live quota/status — manual switching never auto-hops to a different account behind your back.
  - **Optional auto-switch (off by default)**: Disabled by default so it stays out of the way of Orca's native Antigravity auto-switching, with all auto-switch controls hidden from the panel UI. If you prefer plugin-managed rotation, opt in via **Settings → Plugins → Antigravity Usage → `autoSwitchEnabled`** (strategy `autoSwitchStrategy`, threshold `autoSwitchThresholdPercent`), which reveals the strategy dropdown (`Gemini only` by default, or `Opus exhausted` / `Gemini or Opus`) and per-account pool controls (`In Pool` / `Excluded`). Account blocks (`tos_disabled`, `region_unsupported`, `account_ineligible`) detected from agy logs or official errors are skipped during auto-switch; `region_unsupported` and `account_ineligible` clear immediately as soon as a refresh `/usage` passes agy's eligibility check (and non-fatal AICode CCPA fallback warnings are ignored), while `tos_disabled` requires a manual refresh probe to confirm recovery.
  - **Background Global Gemini Reset Sync (`ResetGemini`)**: Optionally watches `https://resetgemini.com/rss.xml` (configurable via `globalResetFeedUrl`) and locally clears stale cached Gemini windows on global resets without touching Claude/GPT usage.
- **Isolated sandbox refreshes**: Non-active accounts are refreshed inside temporary `0700` HOME directories (`agy -p /usage --output-format json`) using file-backed tokens stored encrypted via Orca's `secrets:own` API, never clobbering your active Keychain login.
- **Plan & expiry badges**: Click any account's badge or expiry text to set plan tier (`Ultra 20x`, `Ultra 20x (Family)`, `Ultra 5x`, `Pro`, `Free`) and renewal/expiry date, persisted in `storage:own`, or optionally pre-fill from a local CSV ledger via `subscriptionCsvPath` / `AGY_SUBSCRIPTION_CSV`.
- **Remote Orca Server Sync (E2EE)**: When you connect a client machine (such as Windows or a laptop without local `agy`) to a paired Remote Orca Server that also runs **Antigravity Usage**, the plugin automatically discovers your paired server from Orca's `orca-environments.json` and mirrors live quota, plan/expiry badges, refresh actions, and one-click host account switching over Orca's existing end-to-end encrypted WebSocket channel — with zero extra ports and zero credentials or CSV files leaving the host machine.
- **Multilingual UI**: Automatically follows Orca's UI locale (`English` / `简体中文`), overridable in plugin settings.
- **Safe polling guard**: Automatically stops background polling if `agy` ever treats `/usage` as a prompt turn so it never burns quota.

## Prerequisites

- [Orca](https://orca.dev) `>=1.4.248`
- The official Antigravity CLI (`agy`) installed on your machine (`$AGY_BIN`, `~/.local/bin/agy`, `/opt/homebrew/bin/agy`, or `/usr/local/bin/agy`).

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
| `globalResetFeedEnabled` | `true` | Automatically watch the global Gemini reset RSS feed and locally clear older cached Gemini windows on new global resets (Claude/GPT windows are never modified). |
| `globalResetFeedUrl` | `https://resetgemini.com/rss.xml` | Public HTTPS RSS 2.0 feed listing global Antigravity Gemini quota resets. |

If Orca's plugin worker does not inherit shell proxy variables, the plugin optionally reads proxy exports from `~/.config/shell/proxy.env` or macOS system proxy settings (`scutil --proxy`) before calling `agy`.

## Permissions & Privacy

- `trusted-worker`: Runs `agy -p /usage --output-format json` and `orca account list/select` locally on your machine.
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
node cli.mjs refresh [--json]
```

Symlinking or wrapping `cli.mjs` (for example at `~/.local/bin/agy-quota`) lets Orca bots or shell automations inspect active quota headroom, apply `ResetGemini` cache clears, and rotate to the next pooled Orca Antigravity account before relaunching exhausted sessions via `orca agent launch`.

## License

[MIT](LICENSE)
