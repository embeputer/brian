# Changelog

## [Unreleased]

## [0.2.11] - 2026-12-02

### Added

- `brian mcp enable <server>` and `brian mcp disable <server>` to toggle MCP connectors on/off without removing configuration or OAuth credentials ([#50](https://github.com/embeputer/brian/pull/50))
- `POST /v1/auth/logout` endpoint on `brian serve` for removing AI provider credentials from remote clients ([#50](https://github.com/embeputer/brian/pull/50))

### Fixed

- `brian serve`: pass `--continue` to `ProcessRpcBridge` and reload the RPC worker on MCP mutations so remote conversations persist across restarts and connector toggles ([#50](https://github.com/embeputer/brian/pull/50))

## [0.2.10] - 2026-12-02

### Added

- Built-in `vault` extension and `/v1/bridge/*` Vault/timeout support (`vault=1`, `folderConnected`/`vaultConnected`, `timeoutMs` up to 5 minutes) for Brian Desktop's encrypted Vault, auto-approved logins, and payment approval cards with checkout screenshots ([#48](https://github.com/embeputer/brian/pull/48))
- Brian Auto-Approve runtime `tool_call` evaluator (replacing `propose_plan` plan mode) with fast-path read-only tools, hard-gated high-risk actions (including `messages(action: "send")`), a minimal evaluator agent for routine mutating tools, and `/auto-approve on|strict|off` ([#48](https://github.com/embeputer/brian/pull/48))

### Removed

- Legacy `propose_plan` plan-mode tool and `createDeferredApprovalHook` ([#48](https://github.com/embeputer/brian/pull/48))

## [0.2.9] - 2026-12-01

### Fixed

- `brian serve`: allow `skill` (singular) in `/v1/cli`, fix child process spawning in compiled Bun binaries (`/$bunfs/`), add `POST /v1/rpc/restart`, and auto-restart the persistent RPC child after interactive login, `setup`, `model`, or `skill` mutations so remote clients immediately see new credentials, models, and skills
- `brian skill new`: accept optional `--instructions <text>` so remote starter skills include full instructions

## [0.2.8] - 2026-12-01

### Added

- `brian serve` now includes a reverse local-folder gateway (`/v1/bridge/events`, `/v1/bridge/status`, `/v1/bridge/invoke`, `/v1/bridge/response`) and a built-in `local_folder` tool so a remote Brian instance can safely list, read, write, and search files inside a folder explicitly shared from Brian Desktop

## [0.2.7] - 2026-12-01

### Added

- `brian serve` now exposes authenticated interactive provider login endpoints (`GET /v1/auth/providers`, `POST /v1/auth/login/start`, `GET /v1/auth/login/:id`, `POST /v1/auth/login/:id/answer`, `POST /v1/auth/login/:id/cancel`) so remote desktop clients can complete OAuth device-code, browser OAuth, and API key sign-ins directly in-app

## [0.2.6] - 2026-12-01

### Added

- `brian serve` now bridges a persistent `brian --mode rpc` process over authenticated `GET /v1/rpc/events` (SSE) and `POST /v1/rpc/command` (JSON), reporting `rpcSupported: true` in `GET /v1/status` so remote clients get full streaming, tool cards, sessions, models, thinking levels, images, and steer parity with local mode

## [0.2.5] - 2026-12-01

### Added

- `brian serve` now exposes authenticated `POST /v1/cli` for allowlisted subcommands (`status`, `setup`, `memory`, `routines`, `skills`, `mcp`, `connect`, `model`, `auth`, `audit`, `wake`, `sleep`) and reports `isSetUp` in `GET /v1/status` so remote clients such as Brian Desktop have full parity with local mode

## [0.2.4] - 2026-12-01

### Added

- `brian routines history --json` outputs structured routine run history for external clients such as Brian Desktop ([#42](https://github.com/embeputer/brian/pull/42))
- `brian setup` and `brian wake` auto-schedule the weekly skill and memory audit, and Brian's system prompt encourages capturing reusable workflows via `brian skill new` ([#43](https://github.com/embeputer/brian/pull/43))

### Changed

- `brian serve` and `brian wake` now bind to `0.0.0.0` by default (instead of `127.0.0.1`) so the server is reachable over LAN and Tailscale without manual config edits, while probing loopback locally during wake health checks ([#44](https://github.com/embeputer/brian/pull/44))

### Fixed

- Credential reads now notice when another process rewrites `auth.json` with content of the same length right after Brian loaded it. Previously the change could be missed and the old credential returned until the file changed again ([#40](https://github.com/embeputer/brian/pull/40))

## [0.2.3] - 2026-11-04

### Fixed

- When `brian messages watch` and the `brian serve` gateway decide on messages from other people, `memory_write` can now only create or append to notes directly in `People/`. It refuses `Agent/` and every other folder, `People/` subfolders, `mode: "replace"`, the `me` tag, and content that starts with frontmatter. Before, a message could get Brian to write an `Agent/` note, which is loaded into the system prompt of later runs with all tools (your brian chat, routines). The restriction is the new `--memory-people-only` flag ([#39](https://github.com/embeputer/brian/pull/39))

## [0.2.2] - 2026-11-04

### Fixed

- Updated `minimatch` to 11.0.4 to fix a denial of service from crafted glob patterns in `--models`/`enabledModels` globs and package filters ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)). The sandbox and gondolin example extensions now use versions without the open `zod` and `node-forge` advisories ([#37](https://github.com/embeputer/brian/pull/37))

## [0.2.1] - 2026-11-04

### Fixed

- `brian messages watch` and the `brian serve` gateway now decide on messages from other people with only the `memory_search` and `memory_write` tools, so a chat message can no longer get Brian to run commands or edit files. Your own brian chat keeps all tools ([#31](https://github.com/embeputer/brian/pull/31))
- The A2A server (used by the `brians` tool when `BRIAN_NAME`, `SANDBOX_NAME` or `BRIAN_A2A=1` is set) now requires `Authorization: Bearer <token>` and rejects requests whose `Host` is not its own address, so other local processes and DNS-rebinding pages can no longer prompt the agent. The token is shared through the discovery directory, which must be owned by the current user and is set to mode 0700. External A2A clients now need the token ([#32](https://github.com/embeputer/brian/pull/32))
- `webfetch` no longer falls back to the browser for blocked private, loopback or link-local URLs, and the browser fallback now runs in a separate headless Chromium whose traffic goes through a guard proxy, so redirects, popups, workers and DNS rebinding can no longer reach internal addresses such as `169.254.169.254` ([#33](https://github.com/embeputer/brian/pull/33))

## [0.2.0] - 2026-11-04

### Breaking Changes

- Custom `models.json` providers must use `"api": "brian-messages"` instead of `"api": "pi-messages"` ([#23](https://github.com/embeputer/brian/pull/23))

### Added

- `brian update` prints the installed version and the version published on npm before it updates ([#27](https://github.com/embeputer/brian/pull/27))

### Changed

- Updated the shipped model list: models providers retired are gone and new ones were added ([#25](https://github.com/embeputer/brian/pull/25))

### Fixed

- Updated `undici` to 8.12.2 for its TLS certificate validation bypass, cache poisoning and crash fixes ([GHSA-2m5v-pch6-74hx](https://github.com/nodejs/undici/security/advisories/GHSA-2m5v-pch6-74hx), [GHSA-qrxm-fqhp-jwvm](https://github.com/nodejs/undici/security/advisories/GHSA-qrxm-fqhp-jwvm), [GHSA-4w7w-5xrc-9h26](https://github.com/nodejs/undici/security/advisories/GHSA-4w7w-5xrc-9h26), [GHSA-xjj6-f33q-929c](https://github.com/nodejs/undici/security/advisories/GHSA-xjj6-f33q-929c)), and the bundled `body-parser` to 2.4.0 ([#24](https://github.com/embeputer/brian/pull/24))

### Removed

- Themes: the `--theme`, `--use-theme` and `--no-themes` flags, the `theme` and `themes` settings, the `themes` entry in package manifests, and the extension UI theme methods (`theme`, `getAllThemes`, `getTheme`, `setTheme`). The SDK no longer exports `initTheme` or `ReadonlyFooterDataProvider` ([#22](https://github.com/embeputer/brian/pull/22))

## [0.1.1] - 2026-10-26

### Added

- Brian picks up new models without a release: it downloads a model catalog rebuilt every 6 hours from models.dev and provider model lists ([#17](https://github.com/embeputer/brian/pull/17))
- `brian serve` survives restarts mid-work: routine tasks resume from their saved session, chats are not answered twice, and a send cut off by a restart becomes a draft instead of being resent ([#18](https://github.com/embeputer/brian/pull/18))
- The `messages` tool refuses to send the exact same text to the same chat twice within an hour ([#18](https://github.com/embeputer/brian/pull/18))

### Changed

- Provider attribution headers (OpenRouter, NVIDIA, Cloudflare) are controlled by the new `providerAttribution` setting, replacing `enableInstallTelemetry` ([#20](https://github.com/embeputer/brian/pull/20))
- MCP `clientRegistration: "cimd"` uses Brian's own client metadata document and requires authorization servers that send `iss` (RFC 9207) ([#20](https://github.com/embeputer/brian/pull/20))

### Removed

- The install ping, the `BRIAN_TELEMETRY` variable, the Radius provider, and the pi managed-installer update path ([#20](https://github.com/embeputer/brian/pull/20))
- The unused `@brian-agent/durable`, `@brian-agent/env` and `@brian-agent/chord` packages ([#20](https://github.com/embeputer/brian/pull/20))

## [0.1.0] - 2026-10-26

Initial Brian release, forked from pi 1.3.0. For earlier history, see [pi's changelog](https://github.com/earendil-works/pi/blob/v1.3.0/packages/coding-agent/CHANGELOG.md).

### Added

- `brian` CLI: `onboard`/`hatch` (profile + model connection), `setup`, `connect`, `model`, `status`, `doctor`, `skill`, `uninstall`.
- Markdown memory vault (`People/`, `Agent/`, user folders) with `brian memory search|add|show|list` and built-in memory tools.
- Local routines, the `brians` inter-Brian tool, todos, and the plan gate.
- Weekly skill and memory audit (`brian audit`).
- Beeper messaging gateway with per-chat policies, drafts and approvals, a first-contact intro, and "sent by brian" marking.
- `brian serve`, `brian wake`/`sleep` background service (launchd/systemd), and a token-protected local API.

### Removed

- Terminal UI, interactive mode, `/share`, and the Punch bot server.
