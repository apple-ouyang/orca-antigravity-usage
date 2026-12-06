# Antigravity Usage for Orca

An unofficial community plugin (Manifest v2) for [Orca](https://orca.dev) that monitors local Antigravity (`agy` CLI) 5-hour and weekly quota across multiple accounts in Orca's status bar and a quiet, Magpie-inspired sidebar panel.

[Open in Orca](https://orca.dev/plugins/apple-ouyang.antigravity-usage?catalog=community)

## Features

- **Status bar summary & live tooltip**: Displays the active account's 5-hour usage percentages (Gemini & Claude/GPT) in Orca's bottom status bar, with a live-ticking tooltip showing all 4 windows, local reset clocks, and relative update time.
- **Multi-account sidebar panel**:
  - Lists saved Orca Antigravity accounts alongside standalone plugin-authorized accounts in clean, low-glare cards (dark & light themes, responsive 2-column grid on wider sidebars).
  - Live per-second in-place countdowns (`4d 11h 51m`, `42m 18s`) paired with local clock reset times (`14:21`, `Tomorrow 02:14`, `12/05 21:12`), plus automatic passed-reset indicators (`Est. reset 14h ago`).
  - One-click **Switch** (via `orca account select`) and **Refresh** per account, or **Refresh All** with staggered requests.
  - **Per-account Switch Pool (`In Pool` / `Excluded`) & One-Click `Switch Next`**: Pick exactly which Orca accounts join the rotation pool (e.g. exclude a temporarily unavailable family-group account), then click **Switch Next** (or run command `switchNext`) to switch to the best eligible pooled account using a Magpie-inspired Smart/Pace ranking on Gemini windows alone (Claude/GPT usage is ignored). Accounts at or above the Gemini threshold are excluded, accounts with a 5-hour rate cap at `90%–97%` are held back behind accounts with room (while expiring weekly budgets at `90%–97%` stay eligible so remaining quota is spent before reset), and eligible accounts are ranked by 10% bands of `Gemini remaining / max(hours until reset or plan expiry, 1h)` — spending accounts with similar usage whose reset or subscription expiry comes soonest first. After each switch the plugin reads live `agy` quota: if the landed account's Gemini quota is already exhausted, or if `agy` reports a dead login, Terms-of-Service disable, unsupported region/location, required account verification, ineligibility, or another official error (read from output or `agy` CLI logs), the plugin shows the exact badge and official message on the card, notifies, and immediately advances to the next eligible pooled account. Blocked accounts stay skipped until a later refresh succeeds.
  - **Optional Auto-Switch**: Toggle **Auto: ON/OFF** directly in the panel (or via `autoSwitchEnabled` / `autoSwitchThresholdPercent` settings) to automatically switch the default account for new `agy` launches once the active account's Gemini usage hits your threshold (Claude/GPT exhaustion never triggers a switch), with cooldown and anti-ping-pong protection. The same switch runs when a poll returns no quota, or when the selected account has no saved reading and the keychain login cannot be read. A keychain drift that still has a cached reading does not switch. A target that turns out to have no Gemini quota or cannot log in is skipped the same way as Switch Next.
  - **Global Gemini Reset Sync (`ResetGemini`)**: Watches `https://resetgemini.com/rss.xml` (configurable via `globalResetFeedUrl`) and, when a new global Gemini quota reset is announced (`<category>reset</category>`), automatically clears cached Gemini windows to `0%` for older account snapshots while leaving **Claude/GPT usage completely untouched**, making every reset account immediately ready for one-click switching without multi-account polling spikes.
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
| `autoSwitchEnabled` | `false` | Automatically switch the default Antigravity account for new `agy` launches when the active account's Gemini usage reaches `autoSwitchThresholdPercent` (also toggleable directly in the sidebar panel). |
| `autoSwitchThresholdPercent` | `98` | Used-percentage threshold (`80`–`100`) on Gemini windows that triggers auto-switch. |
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
