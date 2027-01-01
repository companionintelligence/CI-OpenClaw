<p align="center">
  <img src="https://raw.githubusercontent.com/companionintelligence/.github/main/profile/assets/icons/companion-openclaw.png" width="96" height="96" alt="Companion OpenClaw icon">
</p>

<h1 align="center">CI-OpenClaw</h1>

<p align="center"><strong>A Docker image for running OpenClaw on the Companion Intelligence (CI) marketplace.</strong></p>

[![release](https://img.shields.io/github/v/release/companionintelligence/CI-OpenClaw?style=flat-square&color=0a6358&label=release)](https://github.com/companionintelligence/CI-OpenClaw/releases/latest)
[![platform](https://img.shields.io/badge/platform-Docker%20%C2%B7%20Companion%20Hub-0a6358?style=flat-square)](https://github.com/companionintelligence/CI-OpenClaw)
[![License](https://img.shields.io/badge/license-PolyForm%20NC%201.0-0a6358?style=flat-square)](LICENSE)
[![Discord](https://img.shields.io/badge/chat-Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.com/invite/yQp9hwpzAa)

<p align="center"><a href="https://hub.ci.computer/store/openclaw">Website</a> · <a href="LICENSE">License</a> · <a href="https://docs.ci.computer/docs/reference/open-source-systems">Systems map</a> · <a href="README.md#deployment-boundary">Documentation</a></p>

<p align="center">
  <a href="https://hub.ci.computer/store/openclaw"><img src="https://img.shields.io/badge/Install%20OpenClaw%20in%20Hub-Install%20OpenClaw%20in%20Hub-0a6358?style=for-the-badge&logo=docker&logoColor=white" alt="Install OpenClaw in Hub" height="30"></a>
</p>

⚠️ WARNING: Running this on systems other than the CI marketplace is likely very insecure. This configuration is only secure when running behind the CI app proxy.


## Features

| Feature | What it provides |
|---|---|
| **OpenClaw runtime** | Run the agent gateway and workspace inside the Hub app container. |
| **First-run setup** | Configure providers, keys and the gateway through the Companion install flow. |
| **Memory plugin** | Add optional Memory capture and retrieval through a bundled plugin. |
| **Hub integration** | Use Hub MCP through the authenticated app proxy when enabled. |


## What is this?

This is a containerized version of OpenClaw with seamless onboarding on the CI marketplace. It provides:

- A simple setup UI to configure your API keys (no interactive onboarding CLI)
- Headless browser setup and configured out of the box
- Sandboxing so OpenClaw runs in its own environment that can't mess up other CI apps
- Automatic gateway token management
- Homebrew pre-installed for OpenClaw to install additional tools configured in a way that will persist between app updates
- apt/apt-get disabled with a message pointing OpenClaw at the package managers the sandbox does have (brew, pip/venv/uv, npm)
- A complete Python 3 toolchain for coding tasks — `python3`, `pip`, `venv`, `uv`, with `pytest` and `httpx` preinstalled — see [Sandbox toolchain](#sandbox-toolchain)
- Globally installed node modules persisted between app updates
- A bundled `companionintelligence` memory plugin that can use CI-Server as OpenClaw's active memory backend when `CI_SERVER_URL` and `CI_SERVER_TOKEN` are configured
- Automatic Hub MCP tool access via a native `mcp.servers.ci-hub` entry in `openclaw.json` (Streamable HTTP), registered when the Hub injects `HUB_URL` / `HUB_MCP_API_KEY` (default on CI marketplace installs with MCP enabled). A bundled `ci-hub` plugin additionally provides the wake endpoint (it also implements app-event SSE, disabled by default). The `ci-hub` model provider is written to `openclaw.json` by the setup server (`config-reconcile.cjs`), not by the plugin — see the note below.
- Security features that complicate setup disabled which are not required on the CI marketplace due to OpenClaw already being protected when running behind the CI app proxy

This creates a seamless one-click install experience for OpenClaw on the CI marketplace.

## Sandbox toolchain

The agent runs its shell commands inside this container, as the unprivileged `node` user with
`HOME=/data` (the app's persistent volume). The image is meant to be self-sufficient for common
coding tasks without root:

| Need | What is there | Where installs land |
|---|---|---|
| Python | `python3` / `python` 3.13, `pip`, `python3 -m venv`, `uv` / `uvx`; `pytest` and `httpx` preinstalled | a project venv (`.venv` in the workspace), or `/data/.local` for `pip install` / `uv tool install` |
| Node | `node` 22, `npm` | `/data/.npm-global` for `npm install -g` |
| System tools | Homebrew (`brew install jq ffmpeg ripgrep …`) | `/home/linuxbrew`, its own persistent mount, filled from the image on first start (`seed-linuxbrew.sh`) |
| Browser | headless Chromium | — |

Everything under `/data` survives app updates; anything installed with `sudo` outside it
(`sudo pip install`, `sudo apt` is shimmed away) is lost on the next image.

Typical Python flow the agent can run as-is:

```bash
# system interpreter already has pytest + httpx, no network needed
python3 -m pytest

# per-project environment in the workspace
python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt pytest httpx
# or, with uv (faster, resolves against the same system interpreter)
uv venv && uv pip install -r requirements.txt pytest httpx && uv run pytest
```

Debian's PEP 668 "externally managed" marker is removed in this image, so a plain
`pip install <pkg>` as `node` falls back to a user install under `/data/.local` instead of
erroring. `/data/.local/bin` is on `PATH` so the entry points it (and `uv tool install`)
creates are runnable. The per-project venv is still the recommended route — it keeps a
task's dependencies out of the shared user site.

`uv` is copied from `ghcr.io/astral-sh/uv` (pinned by version and digest in the `Dockerfile`)
so the multi-arch build gets the right static binary per platform. `pytest`/`httpx` are the
Debian trixie packages (`python3-pytest`, `python3-httpx`), which keeps them apt-managed and
importable from the system interpreter.

## Gateway health

The setup server stays up when the OpenClaw gateway behind it exits, and starts the gateway
again only when the next request arrives. So the container's state says nothing about the
agent. Ask the setup server instead:

```bash
docker compose exec openclaw curl -s http://127.0.0.1:18789/__ci_health
docker inspect --format '{{.State.Health.Status}}' openclaw
```

`/__ci_health` answers 503 after three failed starts in a row (runs that died within a minute
of their spawn), even while the next attempt runs, and 200 otherwise: while the gateway runs or
starts, while the app waits for setup, and while the gateway is stopped. A stopped gateway
counts as up because the next request starts it again, and an unhealthy container loses its
Traefik routes, which would keep that request from arriving on a Public Web install. The body
says which state it is and, after an exit, the exit code or signal. Asking does not restart the
gateway.

The image's `HEALTHCHECK` runs `healthcheck.sh`, which fails only on that 503. A gateway that
cannot start reaches three failed starts within seconds once someone opens OpenClaw, because
its loading page reloads every 2.5 seconds and each reload restarts the gateway. The container
turns `unhealthy` about a minute and a half later, and the Hub's app page shows
**Needs attention**. A gateway that failed at boot and that nobody has asked for since stays
`healthy`.

## Companion Intelligence memory setup

CI-OpenClaw ships with a bundled OpenClaw memory plugin named `companionintelligence`. When CI-Server credentials are available, startup selects it as OpenClaw's active memory backend and routes memory reads/writes through CI-Server.

The same plugin is published to npm as [`@companionintelligence/openclaw-memory`](https://www.npmjs.com/package/@companionintelligence/openclaw-memory), so anyone running a stock `openclaw` can add it with `openclaw plugins install npm:@companionintelligence/openclaw-memory` — no appliance and no fork. Its user-facing documentation lives with the source, in [`openclaw-context/plugins/companionintelligence/README.md`](openclaw-context/plugins/companionintelligence/README.md); releases are cut by `.github/workflows/npm-publish.yml` off the same tags that publish the image.

### Required CI-Server configuration

Provide these environment variables to the OpenClaw container:

```bash
CI_SERVER_URL=http://ci-server:8642
CI_SERVER_TOKEN=<ci-server-api-key>
```

For local Docker Compose outside the CI marketplace, `CI_SERVER_URL` is often:

```bash
CI_SERVER_URL=http://host.docker.internal:8642
```

If using the repo-level `.env` file for local development, also pass the values through `docker-compose.yml`:

```yaml
services:
  openclaw:
    environment:
      APP_SEED: ${APP_SEED:-dev}
      CI_SERVER_URL: ${CI_SERVER_URL}
      CI_SERVER_TOKEN: ${CI_SERVER_TOKEN}
```

### First-run flow

1. Start OpenClaw with the CI-Server env vars present:

   ```bash
   docker compose up --build
   ```

2. Open the setup UI:

   ```text
   http://localhost:18789
   ```

3. Complete OpenClaw onboarding for the model provider/API key.

4. Restart once if the CI-Server env vars were added after onboarding:

   ```bash
   docker compose restart openclaw
   ```

On startup, `/app/bootstrap-ci-memory.sh` and the setup server reconcile the persistent OpenClaw config at `/data/.openclaw/openclaw.json`.

### Expected OpenClaw config

When CI memory is active, the reconciled config should contain:

```json
{
  "plugins": {
    "slots": {
      "memory": "companionintelligence"
    },
    "entries": {
      "companionintelligence": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true
        }
      }
    }
  },
  "tools": {
    "alsoAllow": ["memory_store"]
  },
  "hooks": {
    "internal": {
      "entries": {
        "session-memory": {
          "enabled": false
        }
      }
    }
  }
}
```

`memory_store` is explicitly allowed because OpenClaw's `group:memory` profile includes `memory_search` and `memory_get`, but not memory writes.

`hooks.allowConversationAccess: true` is required for the plugin's automatic
turn-sync (see below). `agent_end` is a conversation hook, and OpenClaw only
delivers conversation hooks to a path-loaded plugin when its entry opts in. The
bootstrap and setup server both set this when CI memory is selected.

### Automatic conversation capture (turn-sync)

Beyond explicit `memory_store` calls, the plugin passively streams the
conversation into CI-Server so OpenClaw populates memory the same way Hermes
does. It registers two OpenClaw hooks:

- **`agent_end`** — after each completed turn, posts the latest user/assistant
  exchange to `POST /api/memory/turn` (mirrors the Hermes `sync_turn`).
- **`before_compaction`** — flushes the messages about to be dropped from the
  context window before they are compacted away (mirrors the Hermes
  `on_pre_compress`).

Neither sends a Hub wake. The Hub wakes OpenClaw through `POST /hooks/wake`, which
runs a heartbeat turn whose user message is OpenClaw's, not yours: the wake as a
`System: [<ts>] …` line, then the heartbeat instruction. Memory files a turn's user
side as your own words. So a heartbeat turn (`ctx.trigger: "heartbeat"`) and any
exchange whose user message is a wake (a `CI-Hub [<urgency>] …`, `CI-Hub alert (…)`
or `Memory dispatch job …` line) are left out whole, the agent's reply included.
Cron jobs and the memory flush (`"cron"`, `"memory"`) answer OpenClaw's prompt too,
so they stay out as well. A
message you send while a wake is still queued keeps your words and loses only the
wake lines in front of them. What a bystander says to a Home Assistant speaker still
reads as yours: nothing in the turn tells the two apart.

Both calls carry `platform: "openclaw"` and the session id, are fire-and-forget
(a failed or unconfigured CI-Server never breaks the turn), and rely on
CI-Server's server-side dedupe so re-sends are cheap. OpenClaw's bundled
`session-memory` hook stays disabled because CI-Server is the authoritative
transcript store.

### CI Intent catalog (discovery + execution)

The plugin also consumes CI-Server's curated intent catalog:

- **Discovery** — the `ci_list_intents` tool fetches `GET /api/agent/intents`
  (falling back to the legacy `GET /api/intents`) and renders the typed,
  privacy-labelled catalog for the agent.
- **Execution** - the `ci_run_intent` tool runs any intent in that catalog by
  its tool name (for example `places_find`, then `memory_forget` with the id it
  found), POSTing the parameters to CI-Server's generic REST executor
  `POST /api/intents/:name/execute` and returning the structured `ToolResult`.
  Destructive and external intents are queued by the server as an approval card
  for the owner. The tool tells the agent so. It runs only intents the catalog
  lists for this key (fetched once and cached for five minutes), so a made-up
  name can't reach tools CI-Server keeps out of that catalog, such as a user's
  own MCP servers' tools. Failures come back as structured error results, never
  throws.

  It is one generic tool, not one tool per intent, because OpenClaw takes plugin
  tools only while `register()` runs and only under names listed in
  `openclaw.plugin.json` (`contracts.tools`). The catalog comes over the network
  later, so per-intent tools were silently dropped.

  OpenClaw's onboarding sets `tools.profile: "coding"`, which hides plugin tools
  other than `memory_search` and `memory_get`. The config reconciler and
  `bootstrap-ci-memory.sh` add `memory_store`, `ci_list_intents` and
  `ci_run_intent` to `tools.alsoAllow` so the agent can see them.

Flags (default **on**, same convention as the memory flags):

- `CI_INTENTS_ENABLED` - the whole intent subsystem (`ci_list_intents` +
  `ci_run_intent`)
- `CI_INTENT_TOOLS_ENABLED` - just `ci_run_intent` (sub-switch)

### Memory intents as MCP tools (packaged app)

In the packaged app the intents do not go through `ci_run_intent`. When CI-Server
credentials are present, the config reconciler registers Companion Memory as a
native MCP server, `mcp.servers.ci-memory` (`CI_SERVER_URL` + `/api/mcp`,
`Authorization: "Bearer ${CI_SERVER_TOKEN}"` as an env-template ref), the same way
it registers the Hub. Each intent is then its own tool with its full parameter
schema (`ci-memory__media_findPhotos`, `ci-memory__knowledge_search`, ...), so the
model sees every field, type and enum without calling `ci_list_intents` first.

- **Which tools.** A `toolFilter.include` (`CI_MEMORY_MCP_TOOLS` in
  `config-reconcile.cjs`) exposes 31 of Memory's 33 intents: search, reading one
  search hit whole (`knowledge_get`, for the full body of an email), people, places,
  calendar, media, planning (including scheduling), forecasts, briefs, insights,
  suggestions and imports. `memory_recall` and `memory_remember` are left out because
  the plugin's `memory_search` and `memory_store` cover them. The full set is faster
  than a short list, not slower: in a 2026-11-12 benchmark on the 27B (64k window,
  7 tasks × 2 runs) the 30 finished every task in 14.9 min and 37 model calls, while
  the earlier ten took 29.1 min and 124 calls and failed two, because the model hunted
  for workarounds for the tools it lacked. The extra schemas add about 3.6k tokens to
  a request, mostly served from the prompt cache after the first turn. Tool Search
  over the same 30 was slower (36.9 min, 114 calls). An intent Memory adds later stays
  hidden until it is added to the list.
- **No duplicates.** With the server registered, the gateway env sets
  `CI_INTENTS_ENABLED=false` (unless you set it yourself) and
  `CI_MEMORY_MCP_SERVER=ci-memory`, which the plugin's bootstrap guidance uses to
  name `ci-memory__memory_forget` instead of `ci_run_intent`.
- **Tool profile.** No `tools.alsoAllow` entry is needed: the `coding` profile
  allows `bundle-mcp`, which covers every MCP server's tools.
- **Opting out.** `CI_MEMORY_MCP_ENABLED=false` removes the server and brings
  `ci_list_intents` / `ci_run_intent` back. A stock OpenClaw install, which has no
  reconciler, also keeps using `ci_run_intent`.

### Corrections and reconnecting

For an explicit correction, use the note ID from a saved response or the UUID in the prior `[agent-memory UUID …]` citation as `memory_store`'s optional `supersedesId`. Omit it for a separate fact. After a search, reopening its result rechecks Memory. Ask again if a newer search has replaced that reference.

When the Hub-managed web client reports a connection failure, run `/ci-memory` and follow **Reconnect Companion Memory**. The link opens the normal Hub consent flow. A manually configured or shared connection needs review in the Hub before it can change.

### CI-Server endpoints used

The plugin calls:

- `GET /api/health`
- `GET /api/memory/context`
- `POST /api/memory/recall`
- `POST /api/memory/write`
- `POST /api/memory/turn`
- `GET /api/agent/intents` (falls back to `GET /api/intents`)
- `POST /api/intents/:name/execute` (tried as `POST /api/agent/intents/:name/execute` first)

`POST /api/memory/write` is the durable write endpoint for explicit notes. It
replaced the older Hermes `/api/memory/note` route on 2026-06-03; CI-OpenClaw
calls only `/write` and does not fall back to `/note`, which no longer exists.
`POST /api/memory/turn` is the transcript-ingest endpoint used by automatic turn-sync.

### Unit tests

Everything runs with no install step — the suites are dependency-free and use Node's
built-in test runner (Node 26).

```bash
npm test            # everything below
npm run test:unit   # config reconciler + CI memory plugin (node --test)
npm run test:sh     # the bootstrap shell scripts (tests/*.test.sh)
```

#### Error reporting

`telemetry.cjs` is Sentry reporting for the wrapper, and it is **opt-out**: wherever a
`SENTRY_DSN` is configured, reporting is on until the user turns it off. With no
`SENTRY_DSN` — a source checkout, a local `docker compose up` — nothing initialises,
`@sentry/node` is never even required, and the container makes no outbound connection;
that is the absence of configuration, not a privacy setting. The app store's **Share
crash reports** toggle, `CI_TELEMETRY=off` and `CI_LOCAL_ONLY=true` turn it off even
when a DSN is configured. `tests/telemetry.test.mjs` covers the gate and every redaction
rule (the Hub identity headers, bare provider API keys, gateway tokens in URLs, home
paths, breadcrumbs, stack frames) — dependency-free, like the rest of the suite.

See [docs/operations/error-reporting.md](docs/operations/error-reporting.md).

#### Config reconciliation

`config-reconcile.cjs` owns `openclaw.json`. OpenClaw's config schema is strict:
**one unrecognized key invalidates the entire file**, after which `openclaw doctor
--repair` quarantines it and restores last-known-good — silently reverting everything
written in the same pass (model catalog, memory wiring, gateway token). A one-word typo
(`options` where the schema says `params`) once disabled CI-Memory on an appliance with
no error on any channel.

`tests/config-reconcile.test.mjs` drives the real module against a temp
`OPENCLAW_DATA_DIR` and a real ephemeral Ollama, covering model-entry shape
(`params.num_ctx`, never `options`), context-window clamping, embeddings repointing and
credential hygiene, malformed-node hardening, and reconcile convergence.

#### Schema gate

The generalizing check: it validates the config `reconcileConfig()` **actually produces**
against **OpenClaw's own schema**, using the version pinned in the `Dockerfile`. It
proves it is really validating by feeding the validator two deliberately corrupted
canaries and requiring both to be rejected.

```bash
npm i -g "openclaw@$(scripts/openclaw-pin.sh)"
npm run test:schema
```

It runs on every PR (`.github/workflows/ci.yml`) and nightly against `openclaw@latest`
as an advisory signal. Without the CLI on `PATH` it skips locally, but hard-fails when
`CI` is set, so CI can never silently pass by not running it.

#### Agent-turn gate

Runs a real headless turn on the config reconcile writes for a fresh data dir. It starts a
live `openclaw gateway` and sends `openclaw agent` with no port, config or model override,
which is how QA and other apps start a turn inside the container. The turn must complete
on `ci-hub/auto`, carrying the Hub-issued key. The gate also reports the setup-proxy path
the fleet hit (`missing scope: operator.write`) and whether upstream's `agent exec` provider
bug is still present.

```bash
npm run test:agent-turn
```

See [docs/operations/agent-automation.md](docs/operations/agent-automation.md).

### Verify in a running container

```bash
docker compose exec openclaw openclaw plugins inspect companionintelligence --runtime --json
```

The plugin should be `loaded`, selected as the memory slot, and expose:

```text
memory_search
memory_get
memory_store
```

To re-run config repair manually:

```bash
docker compose exec openclaw /app/bootstrap-ci-memory.sh
docker compose restart openclaw
```

If OpenClaw tries to write `USER.md`, `MEMORY.md`, or `/data/.openclaw/memory/main.sqlite`, the CI memory plugin should block that path. CI-Server is the authoritative memory backend when `companionintelligence` is active.

## Hub MCP (platform tools)

On CI marketplace installs, the Hub injects MCP credentials automatically (`HUB_URL`, `HUB_MCP_URL`, `HUB_MCP_API_KEY`, `HUB_WAKE_SECRET`). Container startup runs:

1. `/app/bootstrap-from-hub.sh` — inference + Hub env
2. `/app/bootstrap-ci-memory.sh` — optional CI-Server memory plugin
3. `/app/bootstrap-ci-hub-mcp.sh` — registers the Hub as a native MCP server (`mcp.servers.ci-hub`, Streamable HTTP) and enables the `ci-hub` companion plugin

If the Hub can't be reached at start (it is still starting after a reboot, say), OpenClaw keeps the previous handout and the setup server asks again every 30 s (`HUB_BOOTSTRAP_RETRY_INTERVAL`) until it answers. When the answer changes `.env`, the gateway restarts on it (`hub-handout-retry.cjs`). A 5xx, 408 or 429 keeps it asking. Another HTTP error or an empty answer ends the asking too.

Hub MCP **tools** load through OpenClaw's built-in MCP client via the `mcp.servers.ci-hub` entry — `url: …/api/mcp`, `transport: "streamable-http"`, and `Authorization: "Bearer ${HUB_MCP_API_KEY}"` (an env-template ref, so the key is never written to `openclaw.json`). The `ci-hub` plugin provides the wake endpoint (it also implements app-event SSE, disabled by default). The setup server also reconciles both the native entry and the plugin into `openclaw.json` when credentials are present. Hub-authoritative env keys always win over stale values in `/data/.openclaw/.env`.

Two plugin behaviours are **not** what they used to be:

- **`HUB_MCP_LEGACY_CLIENT=true` is no longer a working rollback.** It registered Hub tools in-plugin after awaiting `tools/list`, but OpenClaw requires `register()` to be synchronous and closes the plugin API once it returns — a late `registerTool()` is silently discarded. The flag now logs an error instead of pretending to work. Hub tools come from `mcp.servers.ci-hub`.
- **The plugin no longer registers an inference/model provider** (the `CI_HUB_PLUGIN_INFERENCE` opt-in is gone). A provider registered through the plugin API resolves its transport against OpenClaw's api-provider registry, which has no `ollama` implementation — so a plugin-registered `ci-hub` provider with `api: "ollama"` made the first LLM call fail with `No API provider registered for api: ollama`, taking chat down. (A provider declared in `openclaw.json` resolves `ollama` fine, via a separate provider-runtime path the plugin API never reaches.) `server.cjs` / `config-reconcile.cjs` already write the working `models.providers.ci-hub` into `openclaw.json` — the single source of truth for the `ci-hub` provider on an appliance. See companionintelligence/CI-Hub#895.

Hub → Settings → AI cloud tokens (`CI_CLOUD_OPENAI_*`, `CI_CLOUD_ANTHROPIC_*`, `CI_CLOUD_GOOGLE_*`, `CI_CLOUD_GITHUB_COPILOT_*`) are additive. `config-reconcile.cjs` writes `models.providers.{openai,anthropic,google,github-copilot}` so those providers appear in the picker **alongside** `ci-hub`. Local Ollama stays the default when healthy. (vLLM is referenced elsewhere as a future local backend, but `config-reconcile.cjs` only implements Ollama-native discovery/protocol today — pointing it at a vLLM server will not work yet.) Removing a Hub key removes that provider on the next restart. Do not put a `hubManaged` flag on those entries — OpenClaw's schema rejects unknown keys and quarantines the whole file.

If Hub MCP is disabled (`HUB_MCP_ENABLED=false` in the container env), bootstrap steps no-op gracefully (and remove any prior `mcp.servers.ci-hub` entry). Run `cihub mcp setup` on the Hub to provision a key for existing installs.

To rebuild the vendored plugin after changing `ci-hub/packages/openclaw-plugin`:

```bash
cd ci-hub/packages/openclaw-plugin && pnpm bundle
```

The bundle is written to `packages/openclaw-plugin/dist/hub-plugin.mjs` by default. To sync into this repo's vendored plugin directory:

```bash
OPENCLAW_PLUGIN_OUT_DIR=/path/to/CI-OpenClaw/openclaw-context/plugins/ci-hub pnpm bundle
```

### Bundle drift is CI-enforced

`openclaw-context/plugins/ci-hub/hub-plugin.mjs` is the copy the appliance actually loads, and it is re-synced by hand — a fix landing in CI-Hub does nothing on any appliance until this bundle is rebuilt and committed. That silent gap shipped broken plugins more than once (companionintelligence/CI-OpenClaw#45), so CI now guards it:

- **Integrity** (the `plugin-integrity` job in `.github/workflows/ci.yml`, a hard gate) rebuilds from the exact CI-Hub commit recorded in `openclaw-context/plugins/ci-hub/.ci-hub-source` and byte-compares. On PRs it runs only when the plugin dir or the drift script changed; on pushes, schedule, and releases (via `docker-publish.yml`, which runs `ci.yml` before building) it always runs — so a stale bundle can't ship in an image.
- **Freshness** (`.github/workflows/ci-hub-plugin-resync.yml`, daily) rebuilds from CI-Hub `dev` and opens an automatic re-sync PR when the source has moved ahead.

Both need cross-repo access to the private CI-Hub. Set these under **Settings → Secrets and variables → Actions** (fine-grained PATs, or a GitHub App token) — scoped for least privilege:

- **`CI_HUB_READ_TOKEN`** — CI-Hub **Contents: read**. Used by the integrity gate and the resync rebuild.
- **`CI_HUB_SYNC_TOKEN`** — this repo (CI-OpenClaw) **Contents: write + Pull requests: write**, and *no* CI-Hub access. Used only to push the resync branch and open its PR.

The recommended way to re-sync (rebuilds **and** records provenance in `.ci-hub-source` in one step):

```bash
scripts/check-ci-hub-plugin-drift.sh --write --ci-hub /path/to/CI-Hub
git add openclaw-context/plugins/ci-hub/hub-plugin.mjs openclaw-context/plugins/ci-hub/.ci-hub-source
```

Verify against a checkout without changing anything: `npm run check:ci-hub-plugin-drift -- --ci-hub /path/to/CI-Hub`. Only `hub-plugin.mjs` is byte-checked; the `index.js` shim, `openclaw.plugin.json`, and `package.json` siblings are hand-authored (a `node --test` smoke test covers that the shim still loads the bundle synchronously).

<!-- companion-hub-readme-deep-review -->


## How it fits together

The Hub proxy protects the OpenClaw gateway; the setup service writes app configuration, while optional plugins connect the agent to Memory and Hub MCP.

```mermaid
flowchart LR
  Hub[Hub authenticated app proxy] --> Setup[First-run setup service]
  Setup --> Gateway[OpenClaw gateway and agent loop]
  Gateway --> Workspace[Persistent app workspace]
  Gateway -. optional .-> Memory[Companion Memory plugin]
  Gateway -. optional .-> MCP[Hub MCP]
```

## Deployment boundary

| Component | Responsibility | Trust boundary |
|---|---|---|
| OpenClaw runtime | Runs the agent and its configured skills | Treat prompts, tools, and workspace files as untrusted inputs |
| CI integration | Connects to the configured CI-Server and Companion Hub endpoints | Use a scoped server key; keep it in the runtime secret store |
| Container | Provides an isolated execution environment | Do not expose the gateway directly to the public internet |

```mermaid
flowchart LR
  User --> Gateway[Private OpenClaw gateway]
  Gateway --> Agent[Agent runtime and sandbox]
  Agent --> Memory[Configured CI-Server] 
  Agent --> Hub[Companion Hub MCP tools]
  Agent --> Workspace[Mounted workspace]
```

Keep the gateway on a private network or behind an authenticated reverse proxy. The existing warning about running outside the CI Marketplace deployment applies: a container alone does not make an exposed agent gateway safe.

### Who can use the open port

The setup server signs in the page it serves, with the gateway token. The port has no login of its own, so it checks where each request comes from (`request-origin.cjs`):

| Request | What happens |
|---|---|
| Opening the app in a browser, and the app's own page | Signed in |
| A page of another site or another app | `403` |
| A host name the app does not know | `421` |
| A program (`curl`, another container) | Passed on without the token. OpenClaw wants the gateway token as `Authorization: Bearer …`, or the wake secret for `/hooks/…` |

IP addresses, `localhost` names and names with no dot always work, and so do the names the Hub gives the app. If you run the container without the Hub and open it under another name, put that name in `CI_OPENCLAW_ALLOWED_HOSTS`.

This does not stop a program on the same computer that pretends to be a browser. Do not publish the port to a network you do not trust.

### Which keys the agent's commands can see

Commands the agent runs start without the app's keys in their environment: the Hub, Memory and gateway keys, the cloud keys from the Hub, and model provider keys such as `OPENAI_API_KEY`. The agent does not need them there. Models, Memory and the Hub's tools work through the gateway, which keeps them. OpenClaw has no setting for this, so the gateway runs commands through `agent-shell/bash`, which drops the keys and starts the normal shell (`agent-shell.cjs` has the list).

Other variables you add, such as `GITHUB_TOKEN` or `NOTION_API_KEY`, stay visible. If a skill's script needs a hidden key, name it in `CI_AGENT_SHELL_KEEP`, for example `CI_AGENT_SHELL_KEEP=OPENAI_API_KEY`. OpenClaw may list such a skill as ready without this, because the gateway still has the key.

This keeps keys out of logs, crash reports and install scripts. It does not hide them from a command that looks for them: commands run as the same user as the gateway and can read `openclaw.json` and `.env` in the data directory. Scheduled jobs of the "command" kind are started by the gateway itself and still see the keys.

## License

[PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) — see [LICENSE](LICENSE) and the [License FAQ](docs/License-FAQ.md) for what that means in practice.

The [memory tool tests](openclaw-context/plugins/companionintelligence/plugin.test.js) cover explicit corrections and rechecking references. The [browser request test](tests/server-requests.test.mjs) covers reconnecting through the Hub. The `hub-handout-retry` check covers the retry interval.
