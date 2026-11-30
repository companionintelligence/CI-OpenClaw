# AGENTS.md — CI-OpenClaw

## Platform context

CI-OpenClaw is the **App** layer component of the Companion Intelligence platform — a private, local-first digital memory system.

Full architecture: `CI-Engineering/architecture/architecture.md`

## Repo summary

CI marketplace wrapper for OpenClaw. Provides headless browser setup, API key onboarding UI, and persisted node modules/brew packages between app updates.

## Stack

- Node.js
- Docker Compose
- OpenClaw upstream image

## Setup & commands

```bash
npm install   # install
docker compose up --build   # dev
npm test   # unit + bootstrap shell suites (no install needed)
npm run test:schema   # validate openclaw.json against OpenClaw's own schema (needs the openclaw CLI)
npm run test:agent-turn   # headless agent-turn gate against a fresh reconciled config (needs Docker; see docs/operations/agent-automation.md)
npm run check:ci-hub-plugin-drift   # verify the vendored ci-hub plugin bundle against a CI-Hub checkout
docker compose build   # build
```

## Vendored ci-hub plugin bundle

`openclaw-context/plugins/ci-hub/hub-plugin.mjs` is a build artifact of CI-Hub's
`packages/openclaw-plugin`, not source — never hand-edit it. To change plugin behaviour, fix the
CI-Hub source, then re-sync: `scripts/check-ci-hub-plugin-drift.sh --write --ci-hub /path/to/CI-Hub`
(rebuilds the bundle and records the source commit in `.ci-hub-source`). CI byte-checks it against a
rebuild (the `plugin-integrity` job in `.github/workflows/ci.yml`, which also gates releases), so a
hand-edit or missed re-sync fails the check.

## Git discipline

- Never `git reset --hard` or `git clean -f` without user confirmation.
- Commit messages: imperative mood, ≤ 72 chars.
- Reference CI-Engineering issues in PRs (e.g. `Closes companionintelligence/CI-Engineering#32`).

## Confidentiality

Private & Confidential — Property of Lifescope Inc. Do not distribute.

<!-- agent-sync:specs:begin -->
<!-- Managed by CI Agent Sync from .agent-configs/specs.toml. Edit the registry, then run `agentctl spec block --apply`. -->
## Specifications and verification

This repository keeps its formal and executable specifications in `.agent-configs/specs.toml`. Each entry names its tool, its artefacts, the code it covers and its `check` command.

1. Before you change behaviour that a registry entry covers, read the entry and its artefacts.
2. If the change alters a rule, change the spec first and make its check pass. A counterexample becomes a regression test before the fix.
3. Before you push, run each entry's check, or `agentctl spec check --repo .` where CI Agent Sync is installed. A skipped check is not a pass, and neither is a check that cannot find its toolchain: it fails a required entry and warns for any other.
4. A doc claim about behaviour cites a spec id, a claim id or a test. Do not type product facts by hand.
5. Do not weaken a spec without the owner's review: no assume, axiom, havoc, {:verify false}, deleted invariant, lowered bound or gate downgrade.
6. The PR body carries a verification block: which entries ran, on which commit, with which seed, bound or depth.

| Entry | Tool | Status | Gate |
| --- | --- | --- | --- |
| `hub-handout-retry` | other | checked | advisory |

The registry format, the verification policy and the toolchain recipes are in CI-Agent-Sync's [integrations/verification/](https://github.com/companionintelligence/CI-Agent-Sync/tree/main/integrations/verification). Its skills are in [skills/](https://github.com/companionintelligence/CI-Agent-Sync/tree/main/skills): `npx skills add companionintelligence/CI-Agent-Sync`.
<!-- agent-sync:specs:end -->
