// Tests for config-reconcile.cjs — the layer that writes openclaw.json.
//
// Why this file exists: OpenClaw's config schema is strict, so ONE unrecognized key
// invalidates the entire file. `doctor --repair` then quarantines it and restores
// last-known-good, silently reverting everything written in the same pass. A one-word
// typo (`options` where the schema says `params`) once disabled CI-Memory on an
// appliance with no error on any channel. Nothing in this repo could have caught it.
//
// Run: node --test    (from the repo root)

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import {
  buildOllamaModelEntry,
  canonicalHubMcpUrl,
  hasCiServerCredentials,
  hasHubMcpCredentials,
  isEmbeddingModel,
  isPlainObject,
  ensureRecordPath,
  ensureRecordPathTracked,
  ensureArrayPath,
  removeArrayItem,
  normalizeEmbeddingsBaseUrl,
  resolveAgentPrimary,
  releaseSessionModelPick,
  HANDOUT_RECORD_FILENAME,
  makeDataDir,
  makeReconciler,
  withOllama,
  assertNoIndexKeys,
  readCfg,
  cfgPath,
  envPath,
  handoutPath,
  chatReleasePath,
  rmDir,
  CATALOG,
  OLLAMA_DOWN,
  PLUGIN_PATHS,
} from "./helpers/reconcile-fixture.mjs";
import { agentStorePath, writeAgentStore, readAgentStore } from "./helpers/agent-session-store.mjs";

// POSIX mode bits are not representable on Windows: NTFS has no group/other
// permission and Node's chmod maps 0o600 onto the read-only attribute only, so
// `mode & 0o777` reads back 0o666 there. The production target for these files is
// the Linux container, where the assertion is real — on Windows we assert the file
// was written at all and let the mode go, rather than leave a permanently red suite
// that hides genuine breakage from anyone developing on Windows.
function assertPrivateFileMode(filePath, message) {
  if (process.platform === "win32") {
    // isFile(), not just existsSync: a directory at this path satisfies "exists"
    // while meaning the write went somewhere quite different from a config file.
    // Short-circuited so a missing path reports as a failed assertion rather than
    // an ENOENT thrown out of statSync.
    assert.ok(
      fs.existsSync(filePath) && fs.statSync(filePath).isFile(),
      message ?? `${filePath} must exist as a regular file`,
    );
    return;
  }
  assert.strictEqual(fs.statSync(filePath).mode & 0o777, 0o600, message);
}

let dataDir;
afterEach(() => {
  rmDir(dataDir);
  dataDir = undefined;
});

/** CI-Server memory credentials, as the Hub injects them. */
const MEM = { CI_SERVER_URL: "http://ci-server:3030", CI_SERVER_TOKEN: "t" };
/** Hub MCP credentials. */
const HUB = { HUB_URL: "https://hub.example", HUB_MCP_API_KEY: "hub-key" };

// ---------------------------------------------------------------------------
// buildOllamaModelEntry — the model-entry shape and the context clamp.
// ---------------------------------------------------------------------------
describe("buildOllamaModelEntry", () => {
  // THE motivating regression. `options: { num_ctx }` is not in OpenClaw's model
  // schema; the unrecognized key invalidates the ENTIRE openclaw.json, doctor
  // quarantines the file, and every other patch from the same pass — memory slot,
  // plugin wiring, gateway token — is silently reverted. This is the tripwire.
  test("puts num_ctx under params, never options", () => {
    const entry = buildOllamaModelEntry(
      "llama3.1:8b",
      "Llama",
      { supportsTools: true, contextLimit: 131072 },
      8192,
    );
    assert.deepStrictEqual(entry.params, { num_ctx: 8192 });
    assert.ok(!("options" in entry), "a model entry must never carry an `options` key");
  });

  // Generalizes the above: ANY unrecognized top-level key on a model entry is a
  // whole-file risk, so the key set is pinned as a set. Adding one must be a
  // deliberate edit here — and the schema gate then proves the new key is legal.
  test("emits only the keys OpenClaw's model schema recognizes", () => {
    const entry = buildOllamaModelEntry("m", "M", { contextLimit: 32000 }, 8192);
    assert.deepStrictEqual(Object.keys(entry).sort(), [
      "compat",
      "contextWindow",
      "cost",
      "id",
      "input",
      "maxTokens",
      "name",
      "params",
      "reasoning",
    ]);
  });

  test("caps num_ctx at the model's own context window", () => {
    // numCtx is sized for the Hub's big chat model; a 4k model would reject it.
    const entry = buildOllamaModelEntry("llava:7b", "LLaVA", { contextLimit: 4096 }, 131072);
    assert.strictEqual(entry.params.num_ctx, 4096);
    assert.strictEqual(entry.contextWindow, 4096);
  });

  test("uses num_ctx verbatim when it fits inside the model window", () => {
    const entry = buildOllamaModelEntry("llama3.1:8b", "L", { contextLimit: 131072 }, 16384);
    assert.strictEqual(entry.params.num_ctx, 16384);
    assert.strictEqual(entry.contextWindow, 16384);
  });

  test("falls back to the 32000 default window when the model limit is unknown", () => {
    const entry = buildOllamaModelEntry("mystery", "M", {}, 131072);
    assert.strictEqual(entry.params.num_ctx, 32000);
    assert.strictEqual(entry.contextWindow, 32000);
  });

  test("omits params entirely when no num_ctx is configured", () => {
    const entry = buildOllamaModelEntry("llama3.1:8b", "L", { contextLimit: 131072 }, null);
    assert.ok(!("params" in entry), "no num_ctx means no params key at all");
    assert.strictEqual(entry.contextWindow, 32000, "historical default");
  });

  test("clamps contextWindow to a small model window even with no num_ctx", () => {
    const entry = buildOllamaModelEntry("llava:7b", "L", { contextLimit: 4096 }, null);
    assert.strictEqual(entry.contextWindow, 4096);
  });

  test("maxTokens never exceeds contextWindow", () => {
    const small = buildOllamaModelEntry("tiny", "T", { contextLimit: 1024 }, null);
    assert.strictEqual(small.maxTokens, 1024);
    const big = buildOllamaModelEntry("big", "B", { contextLimit: 131072 }, 65536);
    assert.strictEqual(big.maxTokens, 4096);
    for (const entry of [small, big]) {
      assert.ok(entry.maxTokens <= entry.contextWindow);
    }
  });

  test("maps ollama capabilities onto the entry", () => {
    const tools = buildOllamaModelEntry("a", "A", { supportsTools: true }, null);
    assert.strictEqual(tools.compat.supportsTools, true);

    const thinking = buildOllamaModelEntry("b", "B", { reasoning: true }, null);
    assert.strictEqual(thinking.reasoning, true);

    const vision = buildOllamaModelEntry("c", "C", { vision: true }, null);
    assert.deepStrictEqual(vision.input, ["text", "image"]);
  });

  test("defaults to text-only, tools-off when capabilities are missing entirely", () => {
    const entry = buildOllamaModelEntry("x", "X", undefined, null);
    assert.deepStrictEqual(entry.input, ["text"]);
    assert.strictEqual(entry.compat.supportsTools, false);
    assert.strictEqual(entry.reasoning, false);
    assert.strictEqual(entry.name, "X");
  });

  test("falls back to the model id when no display name is given", () => {
    assert.strictEqual(buildOllamaModelEntry("only-id", "", {}, null).name, "only-id");
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
describe("pure helpers", () => {
  test("isPlainObject rejects arrays, scalars and null", () => {
    assert.strictEqual(isPlainObject({}), true);
    assert.strictEqual(isPlainObject([]), false);
    assert.strictEqual(isPlainObject("s"), false);
    assert.strictEqual(isPlainObject(0), false);
    assert.strictEqual(isPlainObject(null), false);
    assert.strictEqual(isPlainObject(undefined), false);
  });

  test("ensureRecordPath replaces unusable nodes on the way down", () => {
    const root = { a: "scalar" };
    const leaf = ensureRecordPath(root, ["a", "b"]);
    leaf.x = 1;
    assert.deepStrictEqual(root, { a: { b: { x: 1 } } });
  });

  test("ensureRecordPath preserves existing records", () => {
    const root = { a: { keep: true } };
    ensureRecordPath(root, ["a", "b"]);
    assert.strictEqual(root.a.keep, true);
  });

  test("ensureArrayPath coerces the leaf to an array", () => {
    const root = { a: { b: "not-an-array" } };
    const arr = ensureArrayPath(root, ["a", "b"]);
    arr.push(1);
    assert.deepStrictEqual(root.a.b, [1]);
  });

  test("removeArrayItem removes every occurrence and reports whether it did", () => {
    const items = ["a", "b", "a"];
    assert.strictEqual(removeArrayItem(items, "a"), true);
    assert.deepStrictEqual(items, ["b"]);
    assert.strictEqual(removeArrayItem(items, "zzz"), false);
  });

  test("isEmbeddingModel matches embedding models, not chat models", () => {
    assert.strictEqual(isEmbeddingModel("nomic-embed-text"), true);
    assert.strictEqual(isEmbeddingModel("mxbai-embed-large"), true);
    assert.strictEqual(isEmbeddingModel("llama3.1:8b"), false);
    assert.strictEqual(isEmbeddingModel(""), false);
    assert.strictEqual(isEmbeddingModel(undefined), false);
  });

  test("normalizeEmbeddingsBaseUrl strips trailing slashes and tolerates non-strings", () => {
    assert.strictEqual(normalizeEmbeddingsBaseUrl("http://x:1/v1//"), "http://x:1/v1");
    assert.strictEqual(normalizeEmbeddingsBaseUrl("  http://x:1  "), "http://x:1");
    assert.strictEqual(normalizeEmbeddingsBaseUrl(undefined), "");
    assert.strictEqual(normalizeEmbeddingsBaseUrl(42), "");
  });

  test("hasCiServerCredentials needs url + token, and honours the literal string 'false'", () => {
    const creds = { CI_SERVER_URL: "http://ci", CI_SERVER_TOKEN: "t" };
    assert.strictEqual(hasCiServerCredentials(creds), true);
    assert.strictEqual(hasCiServerCredentials({ ...creds, CI_SERVER_ENABLED: "false" }), false);
    // These arrive from the environment as strings; only the literal "false" disables.
    assert.strictEqual(hasCiServerCredentials({ ...creds, CI_SERVER_ENABLED: "true" }), true);
    assert.strictEqual(hasCiServerCredentials({ CI_SERVER_URL: "http://ci" }), false);
    assert.strictEqual(hasCiServerCredentials({}), false);
  });

  test("hasHubMcpCredentials accepts either base url and honours HUB_MCP_ENABLED=false", () => {
    assert.strictEqual(hasHubMcpCredentials({ HUB_URL: "https://h", HUB_MCP_API_KEY: "k" }), true);
    assert.strictEqual(hasHubMcpCredentials({ HUB_MCP_URL: "https://h", HUB_MCP_API_KEY: "k" }), true);
    assert.strictEqual(
      hasHubMcpCredentials({ HUB_URL: "https://h", HUB_MCP_API_KEY: "k", HUB_MCP_ENABLED: "false" }),
      false,
    );
    assert.strictEqual(hasHubMcpCredentials({ HUB_URL: "https://h" }), false);
  });
});

// ---------------------------------------------------------------------------
// canonicalHubMcpUrl
// ---------------------------------------------------------------------------
describe("canonicalHubMcpUrl", () => {
  test("derives HUB_URL + /api/mcp", () => {
    assert.strictEqual(canonicalHubMcpUrl({ HUB_URL: "https://hub.x" }), "https://hub.x/api/mcp");
  });

  test("prefers HUB_MCP_URL over HUB_URL", () => {
    assert.strictEqual(
      canonicalHubMcpUrl({ HUB_URL: "https://a", HUB_MCP_URL: "https://b/api/mcp" }),
      "https://b/api/mcp",
    );
  });

  // CI-Hub removed the /sse route; a legacy injected URL must be normalized DOWN, not
  // have /api/mcp appended to it.
  test("normalizes a legacy /api/mcp/sse suffix down to /api/mcp", () => {
    assert.strictEqual(
      canonicalHubMcpUrl({ HUB_MCP_URL: "https://hub.x/api/mcp/sse" }),
      "https://hub.x/api/mcp",
    );
  });

  test("does not double an existing /api/mcp suffix", () => {
    assert.strictEqual(
      canonicalHubMcpUrl({ HUB_MCP_URL: "https://hub.x/api/mcp" }),
      "https://hub.x/api/mcp",
    );
  });

  test("appends /api/mcp to a bare host", () => {
    assert.strictEqual(canonicalHubMcpUrl({ HUB_MCP_URL: "https://hub.x" }), "https://hub.x/api/mcp");
  });

  test("strips trailing slashes before deciding", () => {
    assert.strictEqual(canonicalHubMcpUrl({ HUB_URL: "https://hub.x///" }), "https://hub.x/api/mcp");
    assert.strictEqual(
      canonicalHubMcpUrl({ HUB_MCP_URL: "https://hub.x/api/mcp/" }),
      "https://hub.x/api/mcp",
    );
  });

  test("returns an empty string when no base url is configured", () => {
    assert.strictEqual(canonicalHubMcpUrl({}), "");
    assert.strictEqual(canonicalHubMcpUrl({ HUB_URL: "   " }), "");
  });
});

// ---------------------------------------------------------------------------
// ensureHubMcpServer
// ---------------------------------------------------------------------------
describe("ensureHubMcpServer", () => {
  const HUB = { HUB_URL: "https://hub.x", HUB_MCP_API_KEY: "secret-key" };
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  test("registers ci-hub with the streamable-http transport and timeouts", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureHubMcpServer(config, HUB), true);
    assert.deepStrictEqual(config.mcp.servers["ci-hub"], {
      url: "https://hub.x/api/mcp",
      transport: "streamable-http",
      headers: { Authorization: "Bearer ${HUB_MCP_API_KEY}" },
      connectionTimeoutMs: 60000,
      requestTimeoutMs: 180000,
    });
  });

  // The Bearer value is an env TEMPLATE that OpenClaw resolves at activation. The raw
  // key must never reach openclaw.json — that file is world-readable inside the app.
  test("never persists the raw API key, only the env template", () => {
    const config = {};
    ctx.cfg.ensureHubMcpServer(config, HUB);
    assert.ok(
      !JSON.stringify(config).includes("secret-key"),
      "the raw HUB_MCP_API_KEY must not be serialized into openclaw.json",
    );
  });

  test("is idempotent: a second call reports no change", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureHubMcpServer(config, HUB), true);
    assert.strictEqual(ctx.cfg.ensureHubMcpServer(config, HUB), false);
  });

  test("rewrites the entry when the Hub URL changes", () => {
    const config = {};
    ctx.cfg.ensureHubMcpServer(config, HUB);
    assert.strictEqual(
      ctx.cfg.ensureHubMcpServer(config, { ...HUB, HUB_URL: "https://moved.x" }),
      true,
    );
    assert.strictEqual(config.mcp.servers["ci-hub"].url, "https://moved.x/api/mcp");
  });

  test("removes a stale entry when the credentials disappear", () => {
    const config = {};
    ctx.cfg.ensureHubMcpServer(config, HUB);
    assert.strictEqual(ctx.cfg.ensureHubMcpServer(config, {}), true);
    assert.strictEqual(config.mcp.servers["ci-hub"], undefined);
  });

  test("removes the entry when HUB_MCP_ENABLED=false", () => {
    const config = {};
    ctx.cfg.ensureHubMcpServer(config, HUB);
    assert.strictEqual(
      ctx.cfg.ensureHubMcpServer(config, { ...HUB, HUB_MCP_ENABLED: "false" }),
      true,
    );
    assert.strictEqual(config.mcp.servers["ci-hub"], undefined);
  });

  test("reports no change when disabled and there was nothing to remove", () => {
    assert.strictEqual(ctx.cfg.ensureHubMcpServer({}, {}), false);
  });

  test("preserves other MCP servers", () => {
    const config = { mcp: { servers: { other: { url: "https://other" } } } };
    ctx.cfg.ensureHubMcpServer(config, HUB);
    assert.deepStrictEqual(config.mcp.servers.other, { url: "https://other" });
  });
});

// ---------------------------------------------------------------------------
// ensureMemorySearchEmbeddings — including the stale-credential drop.
// ---------------------------------------------------------------------------
// The Hub pushes app crashes and system alerts to OpenClaw's NATIVE wake hook
// (POST /hooks/wake). It stays dark unless hooks.enabled is true AND hooks.token is set,
// so the two must always be written together — and never separately. See CI-Hub#897.
describe("ensureHooksWake", () => {
  const WAKE = { HUB_WAKE_SECRET: "wake-secret-abc" };
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  test("enables the hook and points the token at the env reference", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual(config.hooks.enabled, true);
    assert.strictEqual(config.hooks.token, "${HUB_WAKE_SECRET}");
  });

  // hooks.enabled serves /hooks/agent as well as /hooks/wake. We only use wake, and a
  // token-holder must never be able to name the session an agent run lands in — that would
  // reach the user's own conversation. The upstream default is already false; pin it, so a
  // future default flip cannot silently widen us.
  test("pins allowRequestSessionKey=false so no caller can choose a session", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(config.hooks.allowRequestSessionKey, false);
  });

  test("re-pins allowRequestSessionKey if it is flipped on", () => {
    const config = { hooks: { enabled: true, token: "${HUB_WAKE_SECRET}", allowRequestSessionKey: true } };
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual(config.hooks.allowRequestSessionKey, false);
  });

  // Same rule as the MCP Bearer: openclaw.json is readable inside the app, so the secret
  // itself must never land there. OpenClaw resolves ${VAR} across the whole config on load.
  test("never persists the raw wake secret, only the env template", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.ok(
      !JSON.stringify(config).includes("wake-secret-abc"),
      "the raw HUB_WAKE_SECRET must not be serialized into openclaw.json",
    );
  });

  // enabled-without-token makes OpenClaw THROW at config resolve ("hooks.enabled requires
  // hooks.token"), which takes down the whole gateway rather than just the wake. So with
  // no secret we must leave the hook off entirely, not half-on.
  test("does not enable the hook when HUB_WAKE_SECRET is absent", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, {}), false);
    assert.strictEqual(config.hooks?.enabled, undefined);
    assert.strictEqual(config.hooks?.token, undefined);
  });

  // Retract everything we wrote, allowRequestSessionKey included — and take the `hooks` node
  // with it if that emptied it. A config that never had a `hooks` key must not be left with
  // `hooks: { allowRequestSessionKey: false }`; that is file churn on every boot, and it breaks
  // the repo's "hooks must not be conjured onto a config that never had it" invariant.
  test("retracts a hook it previously wrote once the secret goes away", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, {}), true);
    assert.strictEqual(config.hooks, undefined);
  });

  // ...but only the node, not a neighbour's keys. The bundled session-memory hook lives under
  // the same `hooks` parent and is written by a different helper.
  test("retracting the wake hook leaves the session-memory hook intact", () => {
    const config = {};
    ctx.cfg.disableBundledSessionMemoryHook(config);
    ctx.cfg.ensureHooksWake(config, WAKE);

    assert.strictEqual(ctx.cfg.ensureHooksWake(config, {}), true);
    assert.strictEqual(config.hooks.enabled, undefined);
    assert.strictEqual(config.hooks.token, undefined);
    assert.strictEqual(config.hooks.allowRequestSessionKey, undefined);
    assert.strictEqual(config.hooks.internal.entries["session-memory"].enabled, false);
  });

  // Only retract what WE wrote. An operator's own hooks integration is theirs to keep.
  test("leaves an operator-authored token alone when the secret is absent", () => {
    const config = { hooks: { enabled: true, token: "operators-own-token" } };
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, {}), false);
    assert.strictEqual(config.hooks.enabled, true);
    assert.strictEqual(config.hooks.token, "operators-own-token");
  });

  // `openclaw doctor` ROTATES hooks.token if it ever collides with the gateway
  // shared-secret auth. That would silently desync the Hub and 401 every wake, so the
  // reconcile must re-assert the env reference on the next boot.
  test("re-asserts the token after doctor rotates it", () => {
    const config = { hooks: { enabled: true, token: "rotated-by-doctor" } };
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual(config.hooks.token, "${HUB_WAKE_SECRET}");
  });

  test("is idempotent", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), false);
  });

  // OpenClaw 2026.12 admits wake mode "now" as an ordinary event on the main session.
  // A `<main>:heartbeat` sessionKey would hide the text: that isolated executor is gone.
  test("routes the Hub's wake onto the main session", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.deepStrictEqual(config.hooks.mappings, [
      {
        id: "ci-hub-wake",
        match: { path: "ci-hub-wake" },
        action: "wake",
        wakeMode: "now",
        textTemplate: "{{text}}",
      },
    ]);
  });

  test("does not follow session.mainKey onto a side session", () => {
    const config = { session: { mainKey: "work" } };
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual("sessionKey" in config.hooks.mappings[0], false);
  });

  test("does not keep a legacy heartbeat side session", () => {
    const config = { agents: { defaults: { heartbeat: { isolatedSession: true } } } };
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual("sessionKey" in config.hooks.mappings[0], false);
  });

  // The proxy renames /hooks/wake only when this says the mapping is there: without
  // HUB_WAKE_SECRET an operator's own hook token keeps OpenClaw's own wake route.
  test("hasHubWakeMapping follows the mapping in and out", () => {
    const reconcileModule = createRequire(import.meta.url)("../config-reconcile.cjs");
    const config = {};
    assert.strictEqual(reconcileModule.hasHubWakeMapping(config), false);
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(reconcileModule.hasHubWakeMapping(config), true);
    ctx.cfg.ensureHooksWake(config, {});
    assert.strictEqual(reconcileModule.hasHubWakeMapping(config), false);
    assert.strictEqual(reconcileModule.hasHubWakeMapping({ hooks: { enabled: true, token: "theirs" } }), false);
  });

  // A static mapping key needs no caller-chosen sessions, so the pin stays where it was.
  test("keeps allowRequestSessionKey off with the mapping in place", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(config.hooks.allowRequestSessionKey, false);
  });

  test("keeps an operator's own mappings, after the Hub's", () => {
    const theirs = { id: "github", match: { path: "github" }, action: "agent", messageTemplate: "{{action}}" };
    const config = { hooks: { mappings: [theirs] } };
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.deepStrictEqual(
      config.hooks.mappings.map((m) => m.id),
      ["ci-hub-wake", "github"],
    );
    assert.deepStrictEqual(config.hooks.mappings[1], theirs);
  });

  test("puts back a Hub mapping someone edited", () => {
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    config.hooks.mappings[0].sessionKey = "main:heartbeat";
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual("sessionKey" in config.hooks.mappings[0], false);
    assert.strictEqual(config.hooks.mappings.length, 1);
  });

  test("takes the Hub mapping away with the hook, and only that one", () => {
    const theirs = { id: "github", match: { path: "github" }, action: "agent", messageTemplate: "{{action}}" };
    const config = { hooks: { mappings: [theirs] } };
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, {}), true);
    assert.deepStrictEqual(config.hooks.mappings, [theirs]);

    const ours = {};
    ctx.cfg.ensureHooksWake(ours, WAKE);
    ctx.cfg.ensureHooksWake(ours, {});
    assert.strictEqual(ours.hooks, undefined);
  });

  // The two modules cannot share the constant (config-reconcile requires nothing of ours), so
  // this keeps them from drifting: a rename on one side would send every wake to a 404.
  test("names the same mapping path the proxy forwards the Hub's wake to", () => {
    const proxy = createRequire(import.meta.url)("../proxy-headers.cjs");
    const config = {};
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(config.hooks.mappings[0].match.path, proxy.HUB_WAKE_MAPPING_PATH);
    assert.strictEqual(proxy.gatewayRequestPath("/hooks/wake"), `/hooks/${config.hooks.mappings[0].match.path}`);
  });

  // The bundled session-memory hook lives under the same `hooks` node. Enabling the wake
  // must not clobber it (and vice versa) — they are written by different helpers.
  test("coexists with the bundled session-memory hook", () => {
    const config = {};
    ctx.cfg.disableBundledSessionMemoryHook(config);
    ctx.cfg.ensureHooksWake(config, WAKE);
    assert.strictEqual(config.hooks.enabled, true);
    assert.strictEqual(config.hooks.token, "${HUB_WAKE_SECRET}");
    assert.strictEqual(config.hooks.internal.entries["session-memory"].enabled, false);
  });

  // A hand-edited scalar at `hooks` would otherwise be spread into {"0":"o","1":"n",...}
  // and invalidate the entire config. ensureRecordPathTracked coerces it; assert we report
  // that coercion as a change, and that nothing index-keyed survives.
  test("coerces a malformed scalar hooks node", () => {
    const config = { hooks: "on" };
    assert.strictEqual(ctx.cfg.ensureHooksWake(config, WAKE), true);
    assert.strictEqual(config.hooks.enabled, true);
    assertNoIndexKeys(config);
  });
});

describe("ensureMemorySearchEmbeddings", () => {
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  test("no-ops and reports no change without EMBEDDINGS_MODEL", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, {}), false);
    assert.deepStrictEqual(config, {}, "nothing may be written without a model");
  });

  test("points memory search at the local Ollama /v1 endpoint", () => {
    const config = {};
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), true);
    assert.deepStrictEqual(config.memory.search, {
      provider: "openai-compatible",
      model: "nomic-embed-text",
      remote: { baseUrl: "http://ollama:11434/v1" },
    });
  });

  test("is idempotent: the second call reports no change", () => {
    const config = {};
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), true);
    const snapshot = JSON.stringify(config);
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), false);
    assert.strictEqual(JSON.stringify(config), snapshot, "node must be byte-identical");
  });

  test("does not append a second /v1 when OLLAMA_HOST already carries one", () => {
    const config = {};
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434/v1" };
    ctx.cfg.ensureMemorySearchEmbeddings(config, env);
    assert.strictEqual(config.memory.search.remote.baseUrl, "http://ollama:11434/v1");
  });

  test("derives the base url from OPENAI_API_BASE when OLLAMA_HOST is unset", () => {
    const config = {};
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OPENAI_API_BASE: "http://ollama:11434/v1" };
    ctx.cfg.ensureMemorySearchEmbeddings(config, env);
    assert.strictEqual(config.memory.search.remote.baseUrl, "http://ollama:11434/v1");
  });

  // An apiKey in the remote block was issued FOR the endpoint the config names. If we
  // repoint embeddings elsewhere, carrying it across would send a credential to a host
  // it was never issued for.
  test("drops a stale remote.apiKey when the baseUrl is repointed", () => {
    const config = {
      memory: {
        search: {
          provider: "openai-compatible",
          remote: { baseUrl: "http://old:11434/v1", apiKey: "key-for-the-OLD-host" },
        },
      },
    };
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://new:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), true);
    const remote = config.memory.search.remote;
    assert.strictEqual(remote.baseUrl, "http://new:11434/v1");
    assert.ok(!("apiKey" in remote), "a credential issued for the old host must not follow it");
  });

  test("drops a stale remote.apiKey when the provider changes", () => {
    const config = {
      memory: {
        search: {
          provider: "openai",
          remote: { baseUrl: "http://ollama:11434/v1", apiKey: "openai-key" },
        },
      },
    };
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), true);
    assert.ok(!("apiKey" in config.memory.search.remote));
  });

  test("preserves remote.apiKey when provider and endpoint are unchanged", () => {
    const config = {
      memory: {
        search: {
          provider: "openai-compatible",
          model: "nomic-embed-text",
          remote: { baseUrl: "http://ollama:11434/v1", apiKey: "operator-key" },
        },
      },
    };
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), false);
    assert.strictEqual(config.memory.search.remote.apiKey, "operator-key");
  });

  // A trailing slash spells the SAME endpoint. Treating it as a repoint would delete an
  // operator's credential for a host we are not actually moving away from.
  test("treats a trailing slash as the same endpoint: no rewrite, no key drop", () => {
    const config = {
      memory: {
        search: {
          provider: "openai-compatible",
          model: "nomic-embed-text",
          remote: { baseUrl: "http://ollama:11434/v1", apiKey: "operator-key" },
        },
      },
    };
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434/" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), false);
    assert.strictEqual(config.memory.search.remote.apiKey, "operator-key");
  });

  test("never logs the dropped key's value", () => {
    const config = {
      memory: {
        search: {
          provider: "openai-compatible",
          remote: { baseUrl: "http://old:11434/v1", apiKey: "super-secret" },
        },
      },
    };
    ctx.cfg.ensureMemorySearchEmbeddings(config, {
      EMBEDDINGS_MODEL: "nomic-embed-text",
      OLLAMA_HOST: "http://new:11434",
    });
    assert.ok(
      !ctx.logs.join("\n").includes("super-secret"),
      "the dropped credential must never be logged",
    );
    assert.ok(ctx.logs.some((l) => l.includes("dropped memory search remote.apiKey")));
  });

  test("preserves unrelated memory.search keys while repointing", () => {
    const config = { memory: { search: { topK: 7 } } };
    ctx.cfg.ensureMemorySearchEmbeddings(config, {
      EMBEDDINGS_MODEL: "nomic-embed-text",
      OLLAMA_HOST: "http://ollama:11434",
    });
    assert.strictEqual(config.memory.search.topK, 7);
  });

  test("removes legacy agents.defaults.memorySearch when writing memory.search", () => {
    const config = {
      agents: {
        defaults: {
          memorySearch: {
            provider: "openai",
            remote: { baseUrl: "http://old:11434/v1" },
          },
        },
      },
    };
    const env = { EMBEDDINGS_MODEL: "nomic-embed-text", OLLAMA_HOST: "http://ollama:11434" };
    assert.strictEqual(ctx.cfg.ensureMemorySearchEmbeddings(config, env), true);
    assert.ok(!("memorySearch" in (config.agents?.defaults || {})));
    assert.deepStrictEqual(config.memory.search, {
      provider: "openai-compatible",
      model: "nomic-embed-text",
      remote: { baseUrl: "http://ollama:11434/v1" },
    });
  });

  test("reads EMBEDDINGS_MODEL from the container env when .env lacks it", () => {
    const withContainer = makeReconciler(dataDir, {
      containerEnv: { EMBEDDINGS_MODEL: "nomic-embed-text" },
    });
    const config = {};
    assert.strictEqual(
      withContainer.cfg.ensureMemorySearchEmbeddings(config, { OLLAMA_HOST: "http://o:1" }),
      true,
    );
    assert.strictEqual(config.memory.search.model, "nomic-embed-text");
  });
});

// ---------------------------------------------------------------------------
// ensureOpenClawPlugin
// ---------------------------------------------------------------------------
describe("ensureOpenClawPlugin", () => {
  const RUNTIME = PLUGIN_PATHS.ciRuntime;
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  // Writing a load path for a directory that does not exist would make OpenClaw reject
  // the whole config — worse than doing nothing.
  test("warns and mutates nothing when the plugin directory is missing", () => {
    const config = {};
    const missing = path.join(dataDir, "does-not-exist");
    assert.strictEqual(ctx.cfg.ensureOpenClawPlugin(config, "x", missing, "X"), false);
    assert.deepStrictEqual(config, {});
    assert.ok(ctx.logs.some((l) => l.includes("not found")));
  });

  test("enables plugins, registers the load path and enables the entry", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime"), true);
    assert.strictEqual(config.plugins.enabled, true);
    assert.deepStrictEqual(config.plugins.load.paths, [RUNTIME]);
    assert.strictEqual(config.plugins.entries["ci-runtime"].enabled, true);
  });

  test("is idempotent and does not duplicate the load path", () => {
    const config = {};
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime");
    assert.strictEqual(ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime"), false);
    assert.deepStrictEqual(config.plugins.load.paths, [RUNTIME]);
  });

  test("removes the plugin from an existing deny list", () => {
    const config = { plugins: { deny: ["ci-runtime", "other"] } };
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime");
    assert.deepStrictEqual(config.plugins.deny, ["other"]);
  });

  test("adds the plugin to a NON-EMPTY allow list", () => {
    const config = { plugins: { allow: ["other"] } };
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime");
    assert.deepStrictEqual(config.plugins.allow, ["other", "ci-runtime"]);
  });

  // An empty allow list means "allow everything". Appending to it would silently turn it
  // into an exclusive allowlist of one and deny every other plugin.
  test("leaves an EMPTY allow list alone", () => {
    const config = { plugins: { allow: [] } };
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime");
    assert.deepStrictEqual(config.plugins.allow, []);
  });

  test("with enableEntry:false registers the path but disables the entry", () => {
    const config = {};
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime", { enableEntry: false });
    assert.deepStrictEqual(config.plugins.load.paths, [RUNTIME]);
    assert.strictEqual(config.plugins.entries["ci-runtime"].enabled, false);
  });

  test("with enableEntry:false does not touch deny/allow", () => {
    const config = { plugins: { deny: ["ci-runtime"], allow: ["other"] } };
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime", { enableEntry: false });
    assert.deepStrictEqual(config.plugins.deny, ["ci-runtime"]);
    assert.deepStrictEqual(config.plugins.allow, ["other"]);
  });

  test("preserves unrelated keys on an existing plugin entry", () => {
    const config = { plugins: { entries: { "ci-runtime": { custom: 1 } } } };
    ctx.cfg.ensureOpenClawPlugin(config, "ci-runtime", RUNTIME, "CI runtime");
    assert.strictEqual(config.plugins.entries["ci-runtime"].custom, 1);
    assert.strictEqual(config.plugins.entries["ci-runtime"].enabled, true);
  });
});

// ---------------------------------------------------------------------------
// Memory wiring
// ---------------------------------------------------------------------------
describe("memory wiring", () => {
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  test("disableBundledSessionMemoryHook turns the bundled hook off", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.disableBundledSessionMemoryHook(config), true);
    assert.strictEqual(config.hooks.internal.entries["session-memory"].enabled, false);
    assert.strictEqual(ctx.cfg.disableBundledSessionMemoryHook(config), false);
  });

  test("disableBundledSessionMemoryHook preserves other hook entries", () => {
    const config = { hooks: { internal: { entries: { other: { enabled: true } } } } };
    ctx.cfg.disableBundledSessionMemoryHook(config);
    assert.deepStrictEqual(config.hooks.internal.entries.other, { enabled: true });
  });

  test("ensureMemoryConversationAccess opts the CI entry into conversation hooks", () => {
    const config = { plugins: { entries: {} } };
    assert.strictEqual(ctx.cfg.ensureMemoryConversationAccess(config), true);
    assert.strictEqual(
      config.plugins.entries.companionintelligence.hooks.allowConversationAccess,
      true,
    );
    assert.strictEqual(ctx.cfg.ensureMemoryConversationAccess(config), false);
  });

  test("ensureMemoryConversationAccess preserves other keys on the entry", () => {
    const config = { plugins: { entries: { companionintelligence: { enabled: true } } } };
    ctx.cfg.ensureMemoryConversationAccess(config);
    assert.strictEqual(config.plugins.entries.companionintelligence.enabled, true);
  });

  test("ensurePluginConversationAccess opts ci-runtime into conversation hooks", () => {
    const config = { plugins: { entries: {} } };
    assert.strictEqual(
      ctx.cfg.ensurePluginConversationAccess(config, "ci-runtime", "CI runtime context"),
      true,
    );
    assert.strictEqual(
      config.plugins.entries["ci-runtime"].hooks.allowConversationAccess,
      true,
    );
    assert.strictEqual(
      ctx.cfg.ensurePluginConversationAccess(config, "ci-runtime", "CI runtime context"),
      false,
    );
  });

  test("ensureWebAccessDefaults enables free DuckDuckGo search and Chromium browser", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureWebAccessDefaults(config), true);
    assert.strictEqual(config.tools.web.search.enabled, true);
    assert.strictEqual(config.tools.web.search.provider, "duckduckgo");
    assert.strictEqual(config.tools.web.fetch.enabled, true);
    assert.ok(config.tools.alsoAllow.includes("browser"));
    assert.strictEqual(config.browser.enabled, true);
    assert.strictEqual(config.browser.executablePath, "/usr/bin/chromium");
    assert.strictEqual(config.browser.headless, true);
    assert.strictEqual(config.browser.noSandbox, true);
    assert.strictEqual(config.plugins.entries.duckduckgo.enabled, true);
    assert.strictEqual(config.plugins.entries.browser.enabled, true);
    assert.ok(
      config.plugins.load.paths.some((p) => p.endsWith(`${path.sep}duckduckgo`) || p.endsWith("/duckduckgo")),
    );
    assert.strictEqual(ctx.cfg.ensureWebAccessDefaults(config), false);
  });

  test("ensureContextBudgetDefaults drops legacy heartbeat and turns on precheck, pruning, safeguard", () => {
    const config = { agents: { defaults: { model: { primary: "ci-hub/auto" } } } };
    assert.strictEqual(ctx.cfg.ensureContextBudgetDefaults(config), true);
    assert.strictEqual("heartbeat" in config.agents.defaults, false);
    assert.strictEqual(config.agents.defaults.compaction.mode, "safeguard");
    assert.strictEqual(config.agents.defaults.compaction.midTurnPrecheck.enabled, true);
    assert.deepStrictEqual(config.agents.defaults.contextPruning, {
      mode: "cache-ttl",
      ttl: "1m",
    });
    assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");
    // Idempotent: a second pass changes nothing, so the file does not churn.
    assert.strictEqual(ctx.cfg.ensureContextBudgetDefaults(config), false);
  });

  test("ensureContextBudgetDefaults drops legacy heartbeat and keeps other explicit choices", () => {
    const config = {
      agents: {
        defaults: {
          heartbeat: { isolatedSession: false, every: "1h" },
          compaction: { mode: "default", midTurnPrecheck: { enabled: false } },
          contextPruning: { mode: "off" },
        },
      },
    };
    assert.strictEqual(ctx.cfg.ensureContextBudgetDefaults(config), true);
    assert.strictEqual("heartbeat" in config.agents.defaults, false);
    assert.deepStrictEqual(config.agents.defaults.compaction, {
      mode: "default",
      midTurnPrecheck: { enabled: false },
    });
    assert.deepStrictEqual(config.agents.defaults.contextPruning, { mode: "off" });
    assert.strictEqual(ctx.cfg.ensureContextBudgetDefaults(config), false);
  });

  test("ensureContextBudgetDefaults turns compaction back on unless CI_OPENCLAW_COMPACTION=off", () => {
    const config = { agents: { defaults: { compaction: { enabled: false, mode: "safeguard" } } } };
    assert.strictEqual(ctx.cfg.ensureContextBudgetDefaults(config, {}), true);
    assert.strictEqual("enabled" in config.agents.defaults.compaction, false);
    assert.strictEqual(config.agents.defaults.compaction.mode, "safeguard");

    const kept = { agents: { defaults: { compaction: { enabled: false } } } };
    ctx.cfg.ensureContextBudgetDefaults(kept, { CI_OPENCLAW_COMPACTION: "off" });
    assert.strictEqual(kept.agents.defaults.compaction.enabled, false);

    const on = { agents: { defaults: { compaction: { enabled: true } } } };
    ctx.cfg.ensureContextBudgetDefaults(on, {});
    assert.strictEqual(on.agents.defaults.compaction.enabled, true);
  });

  test("ensureContextBudgetDefaults keeps an operator's ttl when it sets the mode", () => {
    const config = { agents: { defaults: { contextPruning: { ttl: "1h" } } } };
    ctx.cfg.ensureContextBudgetDefaults(config);
    assert.deepStrictEqual(config.agents.defaults.contextPruning, {
      ttl: "1h",
      mode: "cache-ttl",
    });
  });

  test("ensureWebAccessDefaults does not clobber an operator-chosen search provider", () => {
    const config = { tools: { web: { search: { enabled: true, provider: "brave" } } } };
    ctx.cfg.ensureWebAccessDefaults(config);
    assert.strictEqual(config.tools.web.search.provider, "brave");
  });

  test("ensureWebAccessDefaults extends an existing tools.allow with browser", () => {
    const config = { tools: { allow: ["read"] } };
    ctx.cfg.ensureWebAccessDefaults(config);
    assert.deepStrictEqual(config.tools.allow, ["read", "browser"]);
  });

  test("ensureWebAccessDefaults adds browser to an existing plugins.allow list", () => {
    const config = { plugins: { allow: ["other"] } };
    ctx.cfg.ensureWebAccessDefaults(config);
    assert.ok(config.plugins.allow.includes("browser"));
    assert.ok(config.plugins.allow.includes("duckduckgo"));
  });

  // The onboarding "coding" profile drops plugin tools outside group:memory, so the
  // intent tools need the same allow as memory_store or the agent never sees them.
  test("ensureMemoryStoreToolAllowed adds memory_store and the intent tools to alsoAllow", () => {
    const config = {};
    assert.strictEqual(ctx.cfg.ensureMemoryStoreToolAllowed(config), true);
    assert.deepStrictEqual(config.tools.alsoAllow, ["memory_store", "ci_list_intents", "ci_run_intent"]);
    assert.strictEqual(ctx.cfg.ensureMemoryStoreToolAllowed(config), false);
  });

  // tools.allow is an EXCLUSIVE allowlist; inventing one would deny every other tool.
  test("ensureMemoryStoreToolAllowed does not invent a tools.allow list", () => {
    const config = {};
    ctx.cfg.ensureMemoryStoreToolAllowed(config);
    assert.strictEqual(config.tools.allow, undefined);
  });

  test("ensureMemoryStoreToolAllowed extends an allow list the operator already keeps", () => {
    const config = { tools: { allow: ["read"] } };
    ctx.cfg.ensureMemoryStoreToolAllowed(config);
    assert.deepStrictEqual(config.tools.allow, ["read", "memory_store", "ci_list_intents", "ci_run_intent"]);
  });
});

// ---------------------------------------------------------------------------
// env + config I/O
// ---------------------------------------------------------------------------
describe("env + config IO", () => {
  test("readEnv/writeEnv round-trip KEY=VALUE pairs", () => {
    dataDir = makeDataDir();
    const { cfg } = makeReconciler(dataDir);
    cfg.writeEnv({ FOO: "bar", NUM: "1" });
    const env = cfg.readEnv();
    assert.strictEqual(env.FOO, "bar");
    assert.strictEqual(env.NUM, "1");
  });

  test("readEnv ignores comments and blank lines", () => {
    dataDir = makeDataDir({ env: {} });
    fs.writeFileSync(envPath(dataDir), "# a comment\n\nFOO=bar\nnot a pair\n");
    const { cfg } = makeReconciler(dataDir);
    assert.deepStrictEqual(cfg.readEnv(), { FOO: "bar" });
  });

  test("readEnv keeps '=' characters inside a value", () => {
    dataDir = makeDataDir();
    fs.writeFileSync(envPath(dataDir), "TOKEN=a=b=c\n");
    assert.strictEqual(makeReconciler(dataDir).cfg.readEnv().TOKEN, "a=b=c");
  });

  test("readEnv returns {} when .env is absent", () => {
    dataDir = makeDataDir();
    assert.deepStrictEqual(makeReconciler(dataDir).cfg.readEnv(), {});
  });

  test("writeEnv drops empty values and writes 0600", () => {
    dataDir = makeDataDir();
    const { cfg } = makeReconciler(dataDir);
    cfg.writeEnv({ KEEP: "yes", DROP: "" });
    const raw = fs.readFileSync(envPath(dataDir), "utf8");
    assert.ok(raw.includes("KEEP=yes"));
    assert.ok(!raw.includes("DROP"), "an empty value must not be written");
    assertPrivateFileMode(envPath(dataDir));
  });

  test("writeConfig writes pretty JSON at 0600 and stamps the write", () => {
    dataDir = makeDataDir();
    const { cfg } = makeReconciler(dataDir);
    assert.strictEqual(cfg.configWrittenAtMs, 0);
    cfg.writeConfig({ a: 1 });
    assert.ok(cfg.configWrittenAtMs > 0, "the write must be stamped for clobber detection");
    assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), '{\n  "a": 1\n}');
    assertPrivateFileMode(cfgPath(dataDir));
  });

  // writeFileSync's `mode` applies only when it CREATES the file. openclaw.json and
  // .env are normally created before we ever write them (by `openclaw onboard` or the
  // bootstrap scripts), so without an explicit chmod these files — which hold the
  // gateway auth token and the provider API keys — keep their creator's mode.
  test("writeConfig tightens permissions on a file it did not create", () => {
    dataDir = makeDataDir();
    fs.writeFileSync(cfgPath(dataDir), "{}", { mode: 0o644 });
    fs.chmodSync(cfgPath(dataDir), 0o644);
    makeReconciler(dataDir).cfg.writeConfig({ gateway: { auth: { token: "secret" } } });
    assertPrivateFileMode(
      cfgPath(dataDir),
      "a pre-existing openclaw.json must not stay world-readable — it holds the gateway token",
    );
  });

  test("writeEnv tightens permissions on a file it did not create", () => {
    dataDir = makeDataDir();
    fs.writeFileSync(envPath(dataDir), "OLD=1\n", { mode: 0o644 });
    fs.chmodSync(envPath(dataDir), 0o644);
    makeReconciler(dataDir).cfg.writeEnv({ ANTHROPIC_API_KEY: "secret" });
    assertPrivateFileMode(envPath(dataDir));
  });

  // The clobber cutoff is compared against snapshot mtimeMs, so the stamp must come
  // from the same clock: Date.now() is whole-millisecond and can round UP, so a
  // quarantine written just after us could carry a lower fractional mtime and be missed.
  test("writeConfig stamps from the file's own mtime, not Date.now()", () => {
    dataDir = makeDataDir();
    const { cfg } = makeReconciler(dataDir);
    cfg.writeConfig({ a: 1 });
    assert.strictEqual(
      cfg.configWrittenAtMs,
      fs.statSync(cfgPath(dataDir)).mtimeMs,
      "the cutoff and the snapshot mtimes it is compared against must share a clock",
    );
  });

  test("readConfig restores from the .bak when openclaw.json is corrupt", () => {
    dataDir = makeDataDir();
    fs.writeFileSync(cfgPath(dataDir), "{ this is not json");
    fs.writeFileSync(cfgPath(dataDir) + ".bak", '{"recovered": true}');
    assert.deepStrictEqual(makeReconciler(dataDir).cfg.readConfig(), { recovered: true });
  });

  test("readConfig returns null when both the file and the backup are gone", () => {
    dataDir = makeDataDir({ config: null });
    assert.strictEqual(makeReconciler(dataDir).cfg.readConfig(), null);
  });

  test("getGatewayToken prefers .env, then the container env, then the config", () => {
    dataDir = makeDataDir({
      config: { gateway: { auth: { token: "from-config" } } },
      env: { OPENCLAW_GATEWAY_TOKEN: "from-dotenv" },
    });
    assert.strictEqual(makeReconciler(dataDir).cfg.getGatewayToken(), "from-dotenv");

    dataDir = makeDataDir({ config: { gateway: { auth: { token: "from-config" } } } });
    assert.strictEqual(makeReconciler(dataDir).cfg.getGatewayToken(), "from-config");
    const withContainer = makeReconciler(dataDir, {
      containerEnv: { OPENCLAW_GATEWAY_TOKEN: "from-container" },
    });
    assert.strictEqual(withContainer.cfg.getGatewayToken(), "from-container");
  });

  test("getGatewayToken returns null when nothing has one", () => {
    dataDir = makeDataDir();
    assert.strictEqual(makeReconciler(dataDir).cfg.getGatewayToken(), null);
  });

  test("isConfigured is true once the wizard has run", () => {
    dataDir = makeDataDir({ config: { wizard: { done: true } } });
    assert.strictEqual(makeReconciler(dataDir).cfg.isConfigured(), true);
  });

  test("isConfigured falls back to a provider key in .env or the container env", () => {
    dataDir = makeDataDir({ env: { ANTHROPIC_API_KEY: "k" } });
    assert.strictEqual(makeReconciler(dataDir).cfg.isConfigured(), true);

    dataDir = makeDataDir();
    assert.strictEqual(makeReconciler(dataDir).cfg.isConfigured(), false);
    const withContainer = makeReconciler(dataDir, { containerEnv: { OPENROUTER_API_KEY: "k" } });
    assert.strictEqual(withContainer.cfg.isConfigured(), true);
  });
});

// ---------------------------------------------------------------------------
// Resolvers — note the env precedence traps.
// ---------------------------------------------------------------------------
describe("resolvers", () => {
  let ctx;
  beforeEach(() => {
    dataDir = makeDataDir();
    ctx = makeReconciler(dataDir);
  });

  test("resolveOllamaBaseUrl prefers OLLAMA_HOST and strips a trailing slash", () => {
    assert.strictEqual(ctx.cfg.resolveOllamaBaseUrl({ OLLAMA_HOST: "http://o:11434/" }), "http://o:11434");
  });

  test("resolveOllamaBaseUrl derives the native host from OPENAI_API_BASE by dropping /v1", () => {
    assert.strictEqual(
      ctx.cfg.resolveOllamaBaseUrl({ OPENAI_API_BASE: "http://o:11434/v1" }),
      "http://o:11434",
    );
  });

  test("resolveOllamaBaseUrl falls back to host.docker.internal", () => {
    assert.strictEqual(ctx.cfg.resolveOllamaBaseUrl({}), "http://host.docker.internal:11434");
  });

  test("resolveOllamaBaseUrl lets .env win over the container env", () => {
    const withContainer = makeReconciler(dataDir, {
      containerEnv: { OLLAMA_HOST: "http://from-container:11434" },
    });
    assert.strictEqual(
      withContainer.cfg.resolveOllamaBaseUrl({ OLLAMA_HOST: "http://from-dotenv:11434" }),
      "http://from-dotenv:11434",
    );
  });

  test("resolveInferenceApiKey prefers OPENAI, then OLLAMA, then the 'ollama' placeholder", () => {
    assert.strictEqual(ctx.cfg.resolveInferenceApiKey({ OPENAI_API_KEY: "a", OLLAMA_API_KEY: "b" }), "a");
    assert.strictEqual(ctx.cfg.resolveInferenceApiKey({ OLLAMA_API_KEY: "b" }), "b");
    assert.strictEqual(ctx.cfg.resolveInferenceApiKey({}), "ollama");
  });

  // The precedence INTERLEAVES the two sources across two keys: .env OPENAI, container
  // OPENAI, .env OLLAMA, container OLLAMA. An empty-string .env value (readEnv's regex
  // captures `(.*)`, and bootstrap-from-hub.sh writes the Hub's response body straight
  // into .env) must therefore fall through to the CONTAINER's OPENAI key — not to the
  // .env OLLAMA key. Collapsing the two sources into one merged record breaks exactly this.
  test("resolveInferenceApiKey: an empty .env OPENAI key falls through to the container's OPENAI key", () => {
    const withContainer = makeReconciler(dataDir, {
      containerEnv: { OPENAI_API_KEY: "container-openai" },
    });
    assert.strictEqual(
      withContainer.cfg.resolveInferenceApiKey({ OPENAI_API_KEY: "", OLLAMA_API_KEY: "dotenv-ollama" }),
      "container-openai",
    );
  });

  test("resolveHubNumCtx reads CI_LLM_NUM_CTX, container first", () => {
    const withContainer = makeReconciler(dataDir, { containerEnv: { CI_LLM_NUM_CTX: "8192" } });
    assert.strictEqual(withContainer.cfg.resolveHubNumCtx(), 8192);
  });

  test("resolveHubNumCtx falls back to .env", () => {
    rmDir(dataDir); // release the beforeEach dir before pointing dataDir elsewhere
    dataDir = makeDataDir({ env: { CI_LLM_NUM_CTX: "4096" } });
    assert.strictEqual(makeReconciler(dataDir).cfg.resolveHubNumCtx(), 4096);
  });

  test("each reconcile reads CI_LLM_NUM_CTX again (a Hub that answered after start)", async () => {
    rmDir(dataDir);
    dataDir = makeDataDir({ config: null, env: { CI_LLM_NUM_CTX: "8192" } });
    const { cfg } = makeReconciler(dataDir);
    assert.strictEqual(cfg.resolveHubNumCtx(), 8192);
    fs.writeFileSync(envPath(dataDir), "CI_LLM_NUM_CTX=32768\n");
    assert.strictEqual(cfg.resolveHubNumCtx(), 8192, "memoized within a reconcile");
    await cfg.reconcileConfig();
    assert.strictEqual(cfg.resolveHubNumCtx(), 32768);
  });

  test("resolveHubNumCtx rejects zero, negative and non-numeric values", () => {
    rmDir(dataDir); // release the beforeEach dir before the loop reassigns dataDir
    for (const raw of ["0", "-1", "abc", ""]) {
      dataDir = makeDataDir({ env: { CI_LLM_NUM_CTX: raw } });
      assert.strictEqual(makeReconciler(dataDir).cfg.resolveHubNumCtx(), null, `for ${JSON.stringify(raw)}`);
      rmDir(dataDir);
    }
    dataDir = undefined;
  });

  test("resolveProviderTimeoutSeconds floors at 900 s without a Hub context window", () => {
    assert.strictEqual(makeReconciler(dataDir).cfg.resolveProviderTimeoutSeconds(), 900);
  });

  test("resolveProviderTimeoutSeconds keeps the floor for windows a prefill covers in time", () => {
    // 131072 / 300 + 300 = 737 s: still under the floor.
    const { cfg } = makeReconciler(dataDir, { containerEnv: { CI_LLM_NUM_CTX: "131072" } });
    assert.strictEqual(cfg.resolveProviderTimeoutSeconds(), 900);
  });

  test("resolveProviderTimeoutSeconds grows with a large Hub context window", () => {
    const { cfg } = makeReconciler(dataDir, { containerEnv: { CI_LLM_NUM_CTX: "524288" } });
    assert.strictEqual(cfg.resolveProviderTimeoutSeconds(), Math.ceil(524288 / 300) + 300);
  });

  test("resolveProviderTimeoutSeconds: CI_LLM_TIMEOUT_SECONDS wins, container first, even below the floor", () => {
    rmDir(dataDir);
    dataDir = makeDataDir({ env: { CI_LLM_TIMEOUT_SECONDS: "1500", CI_LLM_NUM_CTX: "524288" } });
    assert.strictEqual(makeReconciler(dataDir).cfg.resolveProviderTimeoutSeconds(), 1500, ".env value");
    const { cfg } = makeReconciler(dataDir, { containerEnv: { CI_LLM_TIMEOUT_SECONDS: "300" } });
    assert.strictEqual(cfg.resolveProviderTimeoutSeconds(), 300, "an explicit operator value is exact, not floored");
  });

  test("resolveProviderTimeoutSeconds ignores zero, negative and non-numeric overrides", () => {
    for (const raw of ["0", "-1", "abc", ""]) {
      const { cfg } = makeReconciler(dataDir, { containerEnv: { CI_LLM_TIMEOUT_SECONDS: raw } });
      assert.strictEqual(cfg.resolveProviderTimeoutSeconds(), 900, `for ${JSON.stringify(raw)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// discoverOllamaModels — against a real stub Ollama.
// ---------------------------------------------------------------------------
describe("discoverOllamaModels", () => {
  test("discovers chat models and skips embedding models", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const { models } = await cfg.discoverOllamaModels(baseUrl, "");
      const ids = models.map((m) => m.id);
      assert.ok(ids.includes("llama3.1:8b"));
      assert.ok(!ids.includes("nomic-embed-text"), "embedding models must not enter the chat catalog");
    });
  });

  test("honors explicit context-tier aliases and inherits capabilities from the base model", async () => {
    const base = "qwen4:35b-a3b";
    const tiers = [
      ["64k", 65536],
      ["128k", 131072],
      ["256k", 262144],
      ["512k", 524288],
      ["1m", 1048576],
    ];
    const spec = { capabilities: ["tools", "thinking"], contextLength: 1048576 };
    const catalog = Object.fromEntries([
      [base, spec],
      ...tiers.map(([tier]) => [`${base}@ctx-${tier}`, spec]),
    ]);
    await withOllama(catalog, async (baseUrl, requests) => {
      dataDir = makeDataDir({ env: { CI_LLM_NUM_CTX: "65536" } });
      const { cfg } = makeReconciler(dataDir);
      const { models } = await cfg.discoverOllamaModels(baseUrl, base);
      for (const [tier, context] of tiers) {
        const id = `${base}@ctx-${tier}`;
        const model = models.find((entry) => entry.id === id);
        assert.ok(model, `${id} should be in the model picker`);
        assert.strictEqual(model.contextWindow, context);
        assert.deepStrictEqual(model.params, { num_ctx: context });
        assert.strictEqual(model.compat.supportsTools, true);
        assert.strictEqual(model.reasoning, true);
        assert.ok(
          requests.some((request) => request.url === "/api/show" && request.body.name === base),
          "capabilities are read from the base engine model, not the suffixed alias",
        );
      }
      assert.strictEqual(models.find((entry) => entry.id === base).contextWindow, 65536);
    });
  });

  test("prepends an 'auto' alias for DEFAULT_MODEL and inherits its capabilities", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const { models, defaultModelAvailable } = await cfg.discoverOllamaModels(baseUrl, "qwen3:4b");
      assert.strictEqual(models[0].id, "auto");
      assert.strictEqual(models[0].name, "Hub Auto (qwen3:4b)");
      assert.strictEqual(models[0].reasoning, true, "auto inherits qwen3's thinking capability");
      assert.strictEqual(defaultModelAvailable, "qwen3:4b");
    });
  });

  test("matches a bare DEFAULT_MODEL to the pool's name:latest tag", async () => {
    const tagged = {
      "Qwen3-0.6B-GGUF:latest": { capabilities: ["tools"], contextLength: 40000 },
      "Qwen3-Coder-Q6_K.gguf:latest": { capabilities: ["tools"], contextLength: 262144 },
      "nomic-embed-text:latest": { capabilities: [], contextLength: 2048 },
    };
    await withOllama(tagged, async (baseUrl) => {
      dataDir = makeDataDir({ env: { CI_LLM_NUM_CTX: "262144" } });
      const { cfg } = makeReconciler(dataDir);
      const { models, defaultModelAvailable } = await cfg.discoverOllamaModels(
        baseUrl,
        "Qwen3-Coder-Q6_K.gguf",
      );
      assert.strictEqual(defaultModelAvailable, "Qwen3-Coder-Q6_K.gguf:latest");
      assert.strictEqual(models[0].id, "auto");
      assert.strictEqual(models[0].name, "Hub Auto (Qwen3-Coder-Q6_K.gguf:latest)");
      assert.strictEqual(models[0].contextWindow, 262144);
      assert.strictEqual(models[0].params.num_ctx, 262144);
      assert.ok(!models.some((model) => model.id.includes("embed")));
    });
  });

  test("auto falls back to the first model when DEFAULT_MODEL is not installed", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const { models, defaultModelAvailable } = await cfg.discoverOllamaModels(baseUrl, "not-installed");
      assert.strictEqual(models[0].id, "auto");
      assert.strictEqual(defaultModelAvailable, null);
    });
  });

  test("caps the auto entry at its target model's window", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ env: { CI_LLM_NUM_CTX: "131072" } });
      const { cfg } = makeReconciler(dataDir);
      const { models } = await cfg.discoverOllamaModels(baseUrl, "llava:7b");
      assert.strictEqual(models[0].id, "auto");
      assert.strictEqual(models[0].params.num_ctx, 4096, "auto must not exceed llava's 4k window");
    });
  });

  test("returns no models when the catalog is empty", async () => {
    await withOllama({}, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const { models } = await cfg.discoverOllamaModels(baseUrl, "");
      assert.deepStrictEqual(models, []);
    });
  });

  test("tolerates /api/show failing for one model", async () => {
    await withOllama({ "llama3.1:8b": "error" }, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const { models } = await cfg.discoverOllamaModels(baseUrl, "");
      assert.strictEqual(models.length, 2, "the entry is still emitted (plus auto)");
      assert.strictEqual(models[1].compat.supportsTools, false, "unknown capabilities default off");
    });
  });

  test("coerces a string context_length from model_info", async () => {
    await withOllama({ "m:1": { capabilities: [], contextLength: "8192" } }, async (baseUrl) => {
      dataDir = makeDataDir();
      const { cfg } = makeReconciler(dataDir);
      const caps = await cfg.fetchOllamaModelCapabilities(baseUrl, "m:1");
      assert.strictEqual(caps.contextLimit, 8192);
    });
  });
});

// ---------------------------------------------------------------------------
// warnIfConfigClobbered
// ---------------------------------------------------------------------------
describe("warnIfConfigClobbered", () => {
  const clobber = (dir, name, mtime) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, mtime, mtime);
  };

  test("reports a quarantine newer than the cutoff", () => {
    dataDir = makeDataDir();
    clobber(dataDir, "openclaw.json.clobbered.123", new Date());
    const ctx = makeReconciler(dataDir);
    ctx.cfg.warnIfConfigClobbered(Date.now() - 60_000);
    assert.ok(ctx.logs.some((l) => l.includes("openclaw rejected openclaw.json")));
  });

  // startOpenclaw re-runs on every gateway exit; without dedupe the same historical
  // snapshot would be re-reported on every restart forever.
  test("reports each snapshot exactly once across repeated calls", () => {
    dataDir = makeDataDir();
    clobber(dataDir, "openclaw.json.clobbered.123", new Date());
    const ctx = makeReconciler(dataDir);
    const since = Date.now() - 60_000;
    ctx.cfg.warnIfConfigClobbered(since);
    ctx.cfg.warnIfConfigClobbered(since);
    const reports = ctx.logs.filter((l) => l.includes("openclaw rejected"));
    assert.strictEqual(reports.length, 1);
  });

  test("ignores snapshots older than the cutoff", () => {
    dataDir = makeDataDir();
    clobber(dataDir, "openclaw.json.clobbered.old", new Date(Date.now() - 600_000));
    const ctx = makeReconciler(dataDir);
    ctx.cfg.warnIfConfigClobbered(Date.now());
    assert.deepStrictEqual(ctx.logs, []);
  });

  test("never throws when the config dir is unreadable", () => {
    const ctx = makeReconciler("/nonexistent/data/dir");
    assert.doesNotThrow(() => ctx.cfg.warnIfConfigClobbered(0));
  });
});

// ---------------------------------------------------------------------------
// reconcileConfig — end to end, against a real stub Ollama.
// ---------------------------------------------------------------------------
describe("reconcileConfig (end to end)", () => {
  test("no-ops when openclaw.json does not exist, and creates nothing", async () => {
    dataDir = makeDataDir({ config: null });
    const { cfg } = makeReconciler(dataDir);
    await cfg.reconcileConfig();
    assert.ok(!fs.existsSync(cfgPath(dataDir)), "must not conjure a config pre-onboarding");
  });

  test("writes a coherent config from an empty one", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl } });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.gateway.mode, "local");
      assert.strictEqual(config.gateway.bind, "loopback");
      assert.strictEqual(config.gateway.port, 18790);
      assert.strictEqual(config.gateway.auth.mode, "token");
      assert.match(config.gateway.auth.token, /^[0-9a-f]{48}$/);
      assert.ok(!("allowInsecureAuth" in config.gateway.controlUi));
      assert.ok(!("dangerouslyDisableDeviceAuth" in config.gateway.controlUi));
      assert.deepStrictEqual(config.gateway.controlUi.allowedOrigins, [
        "http://127.0.0.1:18790",
        "http://localhost:18790",
      ]);
      assert.strictEqual(config.update.checkOnStart, false);
      assert.strictEqual(config.models.mode, "merge");
      assert.strictEqual(config.models.providers["ci-hub"].api, "ollama");
      // No wake secret in this fixture, so the wake hook must stay off — and must not
      // leave a half-enabled `hooks.enabled` behind, which makes OpenClaw throw at resolve.
      assert.strictEqual(config.hooks?.enabled, undefined);
    });
  });

  // OpenClaw 2026.9.1 defaults container bind to "auto" → 0.0.0.0. Existing volumes
  // that already onboarded never got a bind pin, so the gateway listens on every
  // interface and logs the non-loopback warning. The published port is the wrapper.
  test("pins gateway.bind to loopback even when 2026.9.1 left it auto", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { gateway: { mode: "local", bind: "auto" } },
        env: { OLLAMA_HOST: baseUrl },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(readCfg(dataDir).gateway.bind, "loopback");
    });
  });

  // The Hub's agent-notify POSTs app crashes and system alerts to OpenClaw's native wake
  // hook. It only listens once reconcile has written BOTH keys. CI-Hub#897.
  test("enables the native wake hook when the Hub injects HUB_WAKE_SECRET", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl } });
      const { cfg } = makeReconciler(dataDir, {
        containerEnv: { HUB_WAKE_SECRET: "wake-secret-abc" },
      });
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.hooks.enabled, true);
      assert.strictEqual(config.hooks.token, "${HUB_WAKE_SECRET}");
      assert.ok(
        !JSON.stringify(config).includes("wake-secret-abc"),
        "the raw wake secret must never be written to openclaw.json",
      );
    });
  });

  // The regression, asserted on the file we actually write.
  test("every generated model entry uses params.num_ctx and no options key", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, CI_LLM_NUM_CTX: "16384" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const providers = readCfg(dataDir).models.providers;
      for (const providerId of ["ci-hub", "ollama"]) {
        const models = providers[providerId].models;
        assert.ok(models.length > 0, `${providerId} catalog must not be empty`);
        for (const model of models) {
          assert.ok(!("options" in model), `${providerId}/${model.id} carries a forbidden \`options\` key`);
          assert.ok(model.params.num_ctx > 0, `${providerId}/${model.id} is missing params.num_ctx`);
          assert.ok(
            model.params.num_ctx <= model.contextWindow,
            `${providerId}/${model.id} requests more context than it advertises`,
          );
        }
      }
      // llava lives on the native ollama provider; Hub's 16384 must clamp to its 4k window.
      const llava = providers.ollama.models.find((m) => m.id === "llava:7b");
      assert.ok(llava, "llava must be registered under models.providers.ollama");
      assert.strictEqual(llava.params.num_ctx, 4096);
    });
  });

  test("generates a gateway token and syncs it to .env", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl } });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const token = readCfg(dataDir).gateway.auth.token;
      assert.strictEqual(cfg.readEnv().OPENCLAW_GATEWAY_TOKEN, token);
    });
  });

  test("reuses an existing gateway token instead of minting a new one", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { gateway: { auth: { token: "existing-token-value" } } },
        env: { OLLAMA_HOST: baseUrl },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(readCfg(dataDir).gateway.auth.token, "existing-token-value");
    });
  });

  // The `changed` -> writeConfig contract, and the reason it matters: a reconcile that
  // rewrites a steady-state config would churn the file on every single boot.
  test("a second reconcile changes nothing and does not rewrite either file", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: {
          OLLAMA_HOST: baseUrl,
          DEFAULT_MODEL: "llama3.1:8b",
          EMBEDDINGS_MODEL: "nomic-embed-text",
          ...MEM,
          ...HUB,
        },
      });
      const ctx = makeReconciler(dataDir);
      await ctx.cfg.reconcileConfig();
      const first = fs.readFileSync(cfgPath(dataDir), "utf8");

      // Backdate both files: if the second pass writes AT ALL — even byte-identical
      // content — the mtime moves.
      const epoch = new Date(0);
      fs.utimesSync(cfgPath(dataDir), epoch, epoch);
      fs.utimesSync(envPath(dataDir), epoch, epoch);
      fs.utimesSync(handoutPath(dataDir), epoch, epoch);
      ctx.logs.length = 0;

      await ctx.cfg.reconcileConfig();

      assert.deepStrictEqual(ctx.patches(), [], "a steady-state reconcile must patch nothing");
      assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), first);
      assert.strictEqual(fs.statSync(cfgPath(dataDir)).mtimeMs, 0, "changed=false must skip writeConfig");
      assert.strictEqual(fs.statSync(envPath(dataDir)).mtimeMs, 0, "token already synced -> no writeEnv");
      assert.strictEqual(fs.statSync(handoutPath(dataDir)).mtimeMs, 0, "same handout -> no record write");
    });
  });

  test("sets the default agent model to ci-hub/auto when DEFAULT_MODEL is installed", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
    });
  });

  test("replaces a primary that points at an uninstalled model", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { agents: { defaults: { model: { primary: "ci-hub/gone:7b" } } } },
        env: { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
    });
  });

  test("keeps a still-installed primary across reconciles", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        // Concrete Hub default stays on ci-hub; full-tag picks like llava live only under ollama/.
        config: { agents: { defaults: { model: { primary: "ci-hub/qwen3:4b" } } } },
        env: { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(
        readCfg(dataDir).agents.defaults.model.primary,
        "ci-hub/qwen3:4b",
        "an operator's still-valid Hub choice must not be overridden",
      );
    });
  });

  test("splits Hub default onto ci-hub and full local tags onto ollama", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      const hubIds = config.models.providers["ci-hub"].models.map((m) => m.id);
      const ollamaIds = config.models.providers.ollama.models.map((m) => m.id);

      assert.deepStrictEqual(hubIds, ["auto", "qwen3:4b"]);
      assert.deepStrictEqual(ollamaIds, ["llama3.1:8b", "qwen3:4b", "llava:7b"]);
      assert.ok(!ollamaIds.includes("auto"), "native ollama catalog must not include Hub auto");
      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");

      const agentModels = config.agents.defaults.models;
      assert.ok("ci-hub/auto" in agentModels);
      assert.ok("ci-hub/qwen3:4b" in agentModels);
      assert.ok("ollama/llama3.1:8b" in agentModels);
      assert.ok("ollama/qwen3:4b" in agentModels);
      assert.ok("ollama/llava:7b" in agentModels);
      assert.ok(!("ci-hub/llava:7b" in agentModels));
      assert.deepStrictEqual(config.agents.defaults.modelPolicy.allow, [
        "ci-hub/auto",
        "ci-hub/qwen3:4b",
        "ollama/llama3.1:8b",
        "ollama/qwen3:4b",
        "ollama/llava:7b",
      ]);
    });
  });

  test("lists every downloaded chat model and points Hub Auto at a bare DEFAULT_MODEL", async () => {
    const tagged = {
      "Qwen3-0.6B-GGUF:latest": { capabilities: ["tools"], contextLength: 40000 },
      "Qwen3-Coder-Q6_K.gguf:latest": { capabilities: ["tools"], contextLength: 262144 },
      "Qwen3.6-35B-A3B-GGUF:latest": { capabilities: ["tools", "vision"], contextLength: 65536 },
      "nomic-embed-text:latest": { capabilities: [], contextLength: 2048 },
    };
    await withOllama(tagged, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {
          agents: {
            defaults: {
              model: { primary: "ollama/Qwen3-0.6B-GGUF:latest" },
              modelPolicy: {
                allow: [
                  "ci-hub/auto",
                  "ci-hub/Qwen3-0.6B-GGUF:latest",
                  "ollama/Qwen3-0.6B-GGUF:latest",
                  "anthropic/*",
                ],
              },
            },
          },
        },
        env: { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "Qwen3-Coder-Q6_K.gguf", CI_LLM_NUM_CTX: "262144" },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      const config = readCfg(dataDir);
      const auto = config.models.providers["ci-hub"].models[0];
      assert.strictEqual(auto.id, "auto");
      assert.strictEqual(auto.name, "Hub Auto (Qwen3-Coder-Q6_K.gguf:latest)");
      assert.strictEqual(auto.contextWindow, 262144);
      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(config.agents.defaults.modelPolicy.allow, [
        "ci-hub/auto",
        "ci-hub/Qwen3-Coder-Q6_K.gguf:latest",
        "ollama/Qwen3-0.6B-GGUF:latest",
        "ollama/Qwen3-Coder-Q6_K.gguf:latest",
        "ollama/Qwen3.6-35B-A3B-GGUF:latest",
        "anthropic/*",
      ]);
      assert.ok(
        !config.agents.defaults.modelPolicy.allow.some((ref) => ref.includes("embed")),
        "the embedder is not a chat model",
      );
    });
  });

  test("drops stale ci-hub and ollama model keys but preserves other providers", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {
          agents: {
            defaults: {
              models: {
                "ci-hub/gone:7b": { x: 1 },
                "ollama/gone:7b": { y: 1 },
                "anthropic/claude": { keep: true },
              },
            },
          },
        },
        env: { OLLAMA_HOST: baseUrl },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const models = readCfg(dataDir).agents.defaults.models;
      assert.ok(!("ci-hub/gone:7b" in models), "an uninstalled ci-hub model must be dropped");
      assert.ok(!("ollama/gone:7b" in models), "an uninstalled ollama model must be dropped");
      assert.deepStrictEqual(models["anthropic/claude"], { keep: true });
      assert.ok("ci-hub/auto" in models);
      assert.ok("ci-hub/llama3.1:8b" in models);
      assert.ok("ollama/llama3.1:8b" in models);
      assert.ok("ollama/llava:7b" in models);
      assert.ok(!("ci-hub/llava:7b" in models), "full local tags belong under ollama/, not ci-hub/");
    });
  });

  // Ollama being unreachable must never wipe a working catalog — the appliance would
  // lose every model until Ollama came back.
  test("preserves existing ci-hub and ollama catalogs when Ollama is unreachable", async () => {
    const existingHub = [{ id: "auto", name: "Hub Auto (llama3.1:8b)" }, { id: "llama3.1:8b", name: "Llama" }];
    const existingOllama = [{ id: "llama3.1:8b", name: "Llama" }, { id: "llava:7b", name: "LLaVA" }];
    dataDir = makeDataDir({
      config: {
        models: {
          providers: {
            "ci-hub": { models: existingHub },
            ollama: { models: existingOllama },
          },
        },
      },
      env: { OLLAMA_HOST: OLLAMA_DOWN },
    });
    const ctx = makeReconciler(dataDir);
    await ctx.cfg.reconcileConfig();

    const providers = readCfg(dataDir).models.providers;
    assert.deepStrictEqual(providers["ci-hub"].models, existingHub);
    assert.deepStrictEqual(providers.ollama.models, existingOllama);
    assert.ok(
      ctx.logs.some(
        (l) =>
          l.includes("Failed to sync") ||
          l.includes("preserving existing ci-hub and ollama model catalogs"),
      ),
    );
  });

  // OpenClaw's idle watchdog follows models.providers.<id>.timeoutSeconds; its default is sized for
  // a hosted API. A Hub engine can take minutes to its first byte on an agent-sized prompt (70-85 s
  // of prefill plus pool queue time measured on core-2, 2026-09-20), and the default watchdog
  // killed every such turn. The floor is 900 s — the value that fixed the installs by hand.
  test("gives the self-hosted providers a fifteen-minute idle timeout floor", async () => {
    dataDir = makeDataDir({
      config: {
        models: {
          providers: {
            "ci-hub": { models: [] },
            ollama: { models: [], timeoutSeconds: 45 },
          },
        },
      },
      env: { OLLAMA_HOST: OLLAMA_DOWN },
    });
    const ctx = makeReconciler(dataDir);
    await ctx.cfg.reconcileConfig();

    const providers = readCfg(dataDir).models.providers;
    assert.strictEqual(providers["ci-hub"].timeoutSeconds, 900, "unset -> the floor");
    // A number below the floor guarantees the retry storm the floor exists to prevent.
    assert.strictEqual(providers.ollama.timeoutSeconds, 900, "45 s is raised to the floor");

    // Idempotent: a second pass changes nothing and logs no provider sync.
    const again = makeReconciler(dataDir);
    await again.cfg.reconcileConfig();
    assert.ok(!again.logs.some((l) => l.includes("Ollama provider")));
    assert.strictEqual(readCfg(dataDir).models.providers["ci-hub"].timeoutSeconds, 900);
  });

  // The 2026.9.17 image wrote timeoutSeconds: 600 to every install it touched; an upgrade must
  // bring those up, while an operator who raised the value above the floor keeps their number.
  test("raises an older image's 600 s default and keeps an operator's higher value", async () => {
    dataDir = makeDataDir({
      config: {
        models: {
          providers: {
            "ci-hub": { models: [], timeoutSeconds: 600 },
            ollama: { models: [], timeoutSeconds: 1200 },
          },
        },
      },
      env: { OLLAMA_HOST: OLLAMA_DOWN },
    });
    const ctx = makeReconciler(dataDir);
    await ctx.cfg.reconcileConfig();

    const providers = readCfg(dataDir).models.providers;
    assert.strictEqual(providers["ci-hub"].timeoutSeconds, 900);
    assert.strictEqual(providers.ollama.timeoutSeconds, 1200);
    assert.ok(ctx.logs.some((l) => l.includes("synced ci-hub Ollama provider")));
  });

  // A bigger Hub context window means a longer prefill before the first byte; the floor scales
  // with it, and CI_LLM_TIMEOUT_SECONDS (the marketplace form field) replaces the derived value.
  test("scales the idle timeout with CI_LLM_NUM_CTX and honors CI_LLM_TIMEOUT_SECONDS", async () => {
    dataDir = makeDataDir({
      config: {},
      env: { OLLAMA_HOST: OLLAMA_DOWN, CI_LLM_NUM_CTX: "262144" },
    });
    const derived = makeReconciler(dataDir);
    await derived.cfg.reconcileConfig();
    // ceil(262144 / 300 tok/s) + 300 s of queue headroom.
    assert.strictEqual(readCfg(dataDir).models.providers["ci-hub"].timeoutSeconds, 1174);
    assert.strictEqual(readCfg(dataDir).models.providers.ollama.timeoutSeconds, 1174);

    const explicit = makeReconciler(dataDir, { containerEnv: { CI_LLM_TIMEOUT_SECONDS: "1800" } });
    await explicit.cfg.reconcileConfig();
    assert.strictEqual(readCfg(dataDir).models.providers["ci-hub"].timeoutSeconds, 1800);
    assert.strictEqual(readCfg(dataDir).models.providers.ollama.timeoutSeconds, 1800);
  });

  test("wires CI memory end to end when CI-Server credentials are present", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, EMBEDDINGS_MODEL: "nomic-embed-text", ...MEM },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.plugins.slots.memory, "companionintelligence");
      assert.strictEqual(config.plugins.entries.companionintelligence.enabled, true);
      assert.strictEqual(
        config.plugins.entries.companionintelligence.hooks.allowConversationAccess,
        true,
      );
      assert.strictEqual(config.hooks.internal.entries["session-memory"].enabled, false);
      assert.ok(config.tools.alsoAllow.includes("memory_store"));
      assert.ok(config.tools.alsoAllow.includes("ci_run_intent"));
      assert.strictEqual(config.memory.search.provider, "openai-compatible");
      assert.strictEqual(config.memory.search.remote.baseUrl, `${baseUrl}/v1`);
      assert.strictEqual(config.plugins.load.paths.length, 4, "runtime, memory, hub, duckduckgo registered");
      assert.strictEqual(config.tools.web.search.provider, "duckduckgo");
      assert.ok(config.tools.alsoAllow.includes("browser"));
      assert.strictEqual(config.browser.executablePath, "/usr/bin/chromium");
    });
  });

  test("leaves the memory slot alone when a third-party backend is selected", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { plugins: { slots: { memory: "someone-elses-memory" } } },
        env: { OLLAMA_HOST: baseUrl, ...MEM },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.plugins.slots.memory, "someone-elses-memory");
      assert.strictEqual(config.plugins.entries.companionintelligence.enabled, false);
    });
  });

  test("keeps CI memory selected when the slot already names it, even without credentials", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { plugins: { slots: { memory: "companionintelligence" } } },
        env: { OLLAMA_HOST: baseUrl },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.strictEqual(readCfg(dataDir).plugins.entries.companionintelligence.enabled, true);
    });
  });

  test("registers the Hub MCP server and enables the ci-hub plugin when creds exist", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl, ...HUB } });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.mcp.servers["ci-hub"].url, "https://hub.example/api/mcp");
      assert.strictEqual(config.plugins.entries["ci-hub"].enabled, true);
      assert.ok(!JSON.stringify(config).includes("hub-key"), "the raw key must not be persisted");
    });
  });

  test("disables the ci-hub plugin entry when Hub creds are absent", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl } });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.mcp?.servers?.["ci-hub"], undefined);
      assert.strictEqual(config.plugins.entries["ci-hub"].enabled, false);
    });
  });

  // The Hub injects credentials as container env, not into .env; a container value must
  // win over a stale persisted one (that is what makes HUB_MCP_ENABLED=false effective).
  test("Hub-authoritative container env overrides a stale .env value", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, ...MEM, CI_SERVER_ENABLED: "true" },
      });
      const { cfg } = makeReconciler(dataDir, {
        containerEnv: { CI_SERVER_ENABLED: "false" },
      });
      await cfg.reconcileConfig();
      assert.strictEqual(
        readCfg(dataDir).plugins.entries.companionintelligence.enabled,
        false,
        "a Hub CI_SERVER_ENABLED=false must disable memory despite the .env saying true",
      );
    });
  });

  test("never clobbers an unrelated key an operator added", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { somethingCustom: { keep: "me" } },
        env: { OLLAMA_HOST: baseUrl },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assert.deepStrictEqual(readCfg(dataDir).somethingCustom, { keep: "me" });
    });
  });

  test("surfaces a quarantine that appeared since our last write", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: baseUrl } });
      const ctx = makeReconciler(dataDir);
      await ctx.cfg.reconcileConfig(); // stamps configWrittenAtMs

      fs.writeFileSync(path.join(dataDir, "openclaw.json.clobbered.999"), "{}");
      ctx.logs.length = 0;
      await ctx.cfg.reconcileConfig();

      assert.ok(
        ctx.logs.some((l) => l.includes("openclaw rejected openclaw.json")),
        "a quarantine after our write must be surfaced, not swallowed",
      );
    });
  });

  test("produces no index-keyed junk anywhere in the written config", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: { OLLAMA_HOST: baseUrl, EMBEDDINGS_MODEL: "nomic-embed-text", ...MEM, ...HUB },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();
      assertNoIndexKeys(readCfg(dataDir));
    });
  });

  test("registers every CI_CLOUD_* provider alongside ci-hub and does not flip the default", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {},
        env: {
          OLLAMA_HOST: baseUrl,
          DEFAULT_MODEL: "llama3.1:8b",
          CI_CLOUD_OPENAI_API_KEY: "sk-oai",
          CI_CLOUD_OPENAI_BASE_URL: "https://api.openai.com/v1",
          CI_CLOUD_OPENAI_MODEL: "gpt-4o",
          CI_CLOUD_ANTHROPIC_API_KEY: "sk-ant",
          CI_CLOUD_ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1",
          CI_CLOUD_ANTHROPIC_MODEL: "claude-opus-4",
          CI_CLOUD_GOOGLE_API_KEY: "g-key",
          CI_CLOUD_GOOGLE_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
          CI_CLOUD_GOOGLE_MODEL: "gemini-2.5-pro",
          CI_CLOUD_GITHUB_COPILOT_API_KEY: "gh-key",
          CI_CLOUD_GITHUB_COPILOT_BASE_URL: "https://api.githubcopilot.com",
          CI_CLOUD_GITHUB_COPILOT_MODEL: "gpt-4o",
        },
      });
      const { cfg, patches } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      assert.strictEqual(config.models.providers["ci-hub"].api, "ollama");
      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");
      assert.strictEqual(config.models.providers.openai.apiKey, "sk-oai");
      assert.strictEqual(config.models.providers.openai.api, "openai-completions");
      assert.strictEqual(config.models.providers.anthropic.api, "anthropic-messages");
      assert.strictEqual(config.models.providers.google.apiKey, "g-key");
      assert.strictEqual(config.models.providers["github-copilot"].apiKey, "gh-key");
      for (const id of ["openai", "anthropic", "google", "github-copilot"]) {
        assert.ok(
          !("hubManaged" in config.models.providers[id]),
          `${id} must not carry hubManaged (schema-invalid)`,
        );
      }
      // Registering a provider in models.providers isn't enough to make it pickable —
      // it also needs a matching entry in agents.defaults.models.
      assert.ok("openai/gpt-4o" in config.agents.defaults.models);
      assert.ok("anthropic/claude-opus-4" in config.agents.defaults.models);
      assert.ok("google/gemini-2.5-pro" in config.agents.defaults.models);
      assert.ok("github-copilot/gpt-4o" in config.agents.defaults.models);
      assert.ok(patches().some((line) => line.includes("synced openai cloud provider")));

      const first = JSON.stringify(config);
      await cfg.reconcileConfig();
      assert.strictEqual(JSON.stringify(readCfg(dataDir)), first, "cloud provider sync is idempotent");
    });
  });

  test("removes a cloud provider when its Hub key is gone and strips leftover hubManaged", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: {
          models: {
            providers: {
              openai: {
                hubManaged: true,
                apiKey: "stale",
                api: "openai-completions",
                models: [],
              },
              anthropic: {
                apiKey: "sk-ant",
                api: "anthropic-messages",
                models: [],
              },
            },
          },
          agents: {
            defaults: {
              models: { "openai/gpt-4o": {}, "anthropic/claude-opus-4": {} },
            },
          },
        },
        env: {
          OLLAMA_HOST: baseUrl,
          CI_CLOUD_ANTHROPIC_API_KEY: "sk-ant",
          CI_CLOUD_ANTHROPIC_MODEL: "claude-opus-4",
        },
      });
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      const config = readCfg(dataDir);
      const providers = config.models.providers;
      assert.strictEqual(providers.openai, undefined);
      assert.strictEqual(providers.anthropic.apiKey, "sk-ant");
      assert.ok(!("hubManaged" in providers.anthropic));
      assert.strictEqual(providers["ci-hub"].api, "ollama");
      // A provider dropped from models.providers must also drop out of the
      // selectable-models list; a still-configured one must stay pickable.
      assert.ok(!Object.keys(config.agents.defaults.models).some((k) => k.startsWith("openai/")));
      assert.ok("anthropic/claude-opus-4" in config.agents.defaults.models);
    });
  });
});

// ---------------------------------------------------------------------------
// resolveAgentPrimary — which model the agent runs on, as a pure decision.
//
// The fleet incident (core-4, 2026-09-17): the Hub moved its default from gemma3:1b, which
// cannot call tools, to qwen3-coder:30b. The agent kept `ci-hub/gemma3:1b` because that id
// was still installed, and every turn failed "gemma3:1b does not support tools".
// ---------------------------------------------------------------------------
describe("resolveAgentPrimary", () => {
  const entry = (id) => ({ id, name: id });
  const TOOLS = { auto: true, "qwen3-coder:30b": true, "llama3.1:8b": true, "gemma3:1b": false };
  const base = {
    record: null,
    hubModels: [entry("auto"), entry("qwen3-coder:30b")],
    hubTargetId: "qwen3-coder:30b",
    ollamaModels: [entry("gemma3:1b"), entry("qwen3-coder:30b"), entry("llama3.1:8b")],
    toolSupportById: TOOLS,
  };

  test("no primary yet: the Hub's own choice, ci-hub/auto", () => {
    const d = resolveAgentPrimary({ ...base, existingPrimary: undefined });
    assert.strictEqual(d.primary, "ci-hub/auto");
    assert.strictEqual(d.hubPrimary, "ci-hub/auto");
    assert.strictEqual(d.reason, "unset");
  });

  test("a cloud primary is never touched, whatever the handout says", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "anthropic/claude-sonnet-4-6",
      record: { defaultModel: "gemma3:1b", primary: "ci-hub/auto" },
    });
    assert.strictEqual(d.primary, "anthropic/claude-sonnet-4-6");
    assert.strictEqual(d.reason, "not-hub-managed");
  });

  test("a downloaded ollama pick returns to the Hub default", () => {
    for (const existingPrimary of ["ollama/llama3.1:8b", "ollama/gemma3:1b"]) {
      const d = resolveAgentPrimary({
        ...base,
        existingPrimary,
        record: { defaultModel: "qwen3-coder:30b", primary: "ci-hub/auto" },
      });
      assert.strictEqual(d.primary, "ci-hub/auto");
      assert.strictEqual(d.reason, "local-catalog");
      assert.strictEqual(d.hubPrimary, "ci-hub/auto");
    }
  });

  // The incident, on the broad ci-hub catalog 2026.8.5 wrote: gemma3:1b is still LISTED, so
  // "is it installed?" alone kept it. What the pool reports about tools must decide.
  test("drops a still-listed ci-hub primary the pool reports cannot call tools", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/gemma3:1b",
      hubModels: [entry("auto"), entry("qwen3-coder:30b"), entry("gemma3:1b")],
    });
    assert.strictEqual(d.primary, "ci-hub/auto");
    assert.strictEqual(d.reason, "no-tool-support");
  });

  test("...even when an operator picked it: a model that cannot call tools fails every turn", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/gemma3:1b",
      record: { defaultModel: "qwen3-coder:30b", primary: "ci-hub/auto" },
      hubModels: [entry("auto"), entry("qwen3-coder:30b"), entry("gemma3:1b")],
    });
    assert.strictEqual(d.primary, "ci-hub/auto");
  });

  test("unknown capabilities (a failed /api/show) are not a report and move nothing", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/qwen3-coder:30b",
      toolSupportById: { ...TOOLS, "qwen3-coder:30b": null },
    });
    assert.strictEqual(d.primary, "ci-hub/qwen3-coder:30b");
  });

  test("a primary we applied follows the next handout, even while it is still listed", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/llama3.1:8b",
      record: { defaultModel: "llama3.1:8b", primary: "ci-hub/llama3.1:8b" },
      hubModels: [entry("auto"), entry("qwen3-coder:30b"), entry("llama3.1:8b")],
    });
    assert.strictEqual(d.primary, "ci-hub/auto");
    assert.strictEqual(d.reason, "follows-handout");
  });

  test("a usable ci-hub primary that differs from the record is an operator's pick and stays", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/qwen3-coder:30b",
      record: { defaultModel: "qwen3-coder:30b", primary: "ci-hub/auto" },
    });
    assert.strictEqual(d.primary, "ci-hub/qwen3-coder:30b");
    assert.strictEqual(d.reason, "operator-choice");
    assert.strictEqual(d.hubPrimary, "ci-hub/auto", "the record still tracks the Hub's own choice");
  });

  test("an operator's pick that left the catalog is replaced", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/qwen3:4b",
      record: { defaultModel: "qwen3:4b", primary: "ci-hub/auto" },
    });
    assert.strictEqual(d.primary, "ci-hub/auto");
    assert.strictEqual(d.reason, "not-in-catalog");
  });

  test("no record (older image): a primary that agrees with the handout stays, anything else is stale", () => {
    const kept = resolveAgentPrimary({ ...base, existingPrimary: "ci-hub/qwen3-coder:30b" });
    assert.strictEqual(kept.primary, "ci-hub/qwen3-coder:30b");
    assert.strictEqual(kept.reason, "consistent-with-handout");

    const stale = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/llama3.1:8b",
      hubModels: [entry("auto"), entry("qwen3-coder:30b"), entry("llama3.1:8b")],
    });
    assert.strictEqual(stale.primary, "ci-hub/auto");
    assert.strictEqual(stale.reason, "stale");
  });

  test("a Hub default that cannot call tools: step onto a tool-capable model and list it under ci-hub", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: "ci-hub/auto",
      hubModels: [entry("auto"), entry("gemma3:1b")],
      hubTargetId: "gemma3:1b",
      toolSupportById: { ...TOOLS, auto: false },
    });
    assert.strictEqual(d.primary, "ci-hub/qwen3-coder:30b", "first tool-capable model in pool order");
    assert.strictEqual(d.toolless, "gemma3:1b");
    assert.deepStrictEqual(
      d.hubModels.map((m) => m.id),
      ["auto", "gemma3:1b", "qwen3-coder:30b"],
      "the ref must resolve, so the model joins the ci-hub catalog",
    );
  });

  test("a Hub default that cannot call tools, and nothing installed that can: the Hub's pick stands, flagged", () => {
    const d = resolveAgentPrimary({
      ...base,
      existingPrimary: undefined,
      hubModels: [entry("auto"), entry("gemma3:1b")],
      hubTargetId: "gemma3:1b",
      ollamaModels: [entry("gemma3:1b")],
      toolSupportById: { auto: false, "gemma3:1b": false },
    });
    assert.strictEqual(d.primary, "ci-hub/auto");
    assert.strictEqual(d.toolless, "gemma3:1b");
  });
});

// ---------------------------------------------------------------------------
// The Hub handout, end to end: what openclaw.json and the handout record look like
// across boots as the Hub changes its mind.
// ---------------------------------------------------------------------------
describe("reconcileConfig follows the Hub handout", () => {
  // The pool core-4 had: a default that cannot call tools, and one that can.
  const POOL = {
    "gemma3:1b": { capabilities: ["completion"], contextLength: 32768 },
    "qwen3-coder:30b": { capabilities: ["completion", "tools"], contextLength: 262144 },
  };
  const boot = async (dir, env) => {
    const envFile = envPath(dir);
    const kept = fs.existsSync(envFile)
      ? fs.readFileSync(envFile, "utf8").split("\n").filter((l) => l && !/^(DEFAULT_MODEL|OLLAMA_HOST)=/.test(l))
      : [];
    // Like bootstrap-from-hub.sh: Hub-managed keys are rewritten, everything else is kept.
    fs.writeFileSync(envFile, [...kept, ...Object.entries(env).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n");
    const ctx = makeReconciler(dir);
    await ctx.cfg.reconcileConfig();
    return { ...ctx, config: readCfg(dir), record: ctx.cfg.readHandoutRecord() };
  };

  // What an image built from 2026.8.5 left on disk: ci-hub listed every installed model and the
  // primary was the concrete default of the day.
  const LEGACY_8_5 = {
    wizard: { lastRunAt: "2026-08-10T10:15:00.000Z" },
    models: {
      providers: {
        "ci-hub": {
          api: "ollama",
          models: [{ id: "auto" }, { id: "qwen3-coder:30b" }, { id: "gemma3:1b" }],
        },
      },
    },
    agents: { defaults: { model: { primary: "ci-hub/gemma3:1b" } } },
  };

  test("core-4: upgrading onto a Hub that moved off gemma3:1b drops the stale primary", async () => {
    await withOllama(POOL, async (baseUrl) => {
      dataDir = makeDataDir({ config: LEGACY_8_5 });
      const { config, record, logs } = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3-coder:30b" });

      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(config.models.providers["ci-hub"].models.map((m) => m.id), ["auto", "qwen3-coder:30b"]);
      assert.strictEqual(config.models.providers["ci-hub"].models[0].compat.supportsTools, true);
      assert.deepStrictEqual(record, { defaultModel: "qwen3-coder:30b", primary: "ci-hub/auto" });
      assert.ok(
        logs.some((l) => l.includes("set default agent model to ci-hub/auto") && l.includes("ci-hub/gemma3:1b")),
        "the change names what it replaced",
      );
    });
  });

  test("a Hub default without tool support never becomes the primary, and the primary follows when the Hub fixes it", async () => {
    await withOllama(POOL, async (baseUrl) => {
      dataDir = makeDataDir({ config: {} });

      const first = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "gemma3:1b" });
      assert.strictEqual(first.config.agents.defaults.model.primary, "ci-hub/qwen3-coder:30b");
      assert.ok("ci-hub/qwen3-coder:30b" in first.config.agents.defaults.models);
      assert.ok(first.config.models.providers["ci-hub"].models.some((m) => m.id === "qwen3-coder:30b"));
      assert.ok(first.logs.some((l) => l.includes("gemma3:1b cannot call tools")));
      assert.deepStrictEqual(first.record, { defaultModel: "gemma3:1b", primary: "ci-hub/qwen3-coder:30b" });

      const second = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3-coder:30b" });
      assert.strictEqual(second.config.agents.defaults.model.primary, "ci-hub/auto", "ours, so it follows the handout");
      assert.deepStrictEqual(second.record, { defaultModel: "qwen3-coder:30b", primary: "ci-hub/auto" });
    });
  });

  test("an operator's pick survives reboots and handout changes; a stale Hub value does not", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {} });
      await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });

      // The operator pins the concrete default instead of auto.
      const edited = readCfg(dataDir);
      edited.agents.defaults.model.primary = "ci-hub/qwen3:4b";
      fs.writeFileSync(cfgPath(dataDir), JSON.stringify(edited, null, 2));
      const again = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });
      assert.strictEqual(again.config.agents.defaults.model.primary, "ci-hub/qwen3:4b");

      // ...then moves to a cloud model; the Hub changes its default twice.
      edited.agents.defaults.model.primary = "anthropic/claude-sonnet-4-6";
      fs.writeFileSync(cfgPath(dataDir), JSON.stringify({ ...again.config, agents: edited.agents }, null, 2));
      await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "llama3.1:8b" });
      const last = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });
      assert.strictEqual(last.config.agents.defaults.model.primary, "anthropic/claude-sonnet-4-6");
      assert.deepStrictEqual(last.record, { defaultModel: "qwen3:4b", primary: "ci-hub/auto" });
    });
  });

  test("the record is only rewritten when the handout changes", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: {} });
      await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });
      const epoch = new Date(0);
      fs.utimesSync(handoutPath(dataDir), epoch, epoch);

      await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });
      assert.strictEqual(fs.statSync(handoutPath(dataDir)).mtimeMs, 0, "same handout, no write");
      assertPrivateFileMode(handoutPath(dataDir));

      await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "llama3.1:8b" });
      assert.notStrictEqual(fs.statSync(handoutPath(dataDir)).mtimeMs, 0);
      assert.strictEqual(JSON.parse(fs.readFileSync(handoutPath(dataDir), "utf8")).defaultModel, "llama3.1:8b");
    });
  });

  test("an unreadable record is treated as no record", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: { agents: { defaults: { model: { primary: "ci-hub/qwen3:4b" } } } } });
      fs.writeFileSync(handoutPath(dataDir), "{not json");
      const { config, record } = await boot(dataDir, { OLLAMA_HOST: baseUrl, DEFAULT_MODEL: "qwen3:4b" });
      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/qwen3:4b", "agrees with the handout, so it stays");
      assert.deepStrictEqual(record, { defaultModel: "qwen3:4b", primary: "ci-hub/auto" });
    });
  });

  test("with the pool unreachable, nothing about the primary changes and no record is invented", async () => {
    dataDir = makeDataDir({ config: { agents: { defaults: { model: { primary: "ci-hub/gemma3:1b" } } } } });
    const { config, record } = await boot(dataDir, { OLLAMA_HOST: OLLAMA_DOWN, DEFAULT_MODEL: "qwen3-coder:30b" });
    assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/gemma3:1b");
    assert.strictEqual(record, null);
  });
});

// ---------------------------------------------------------------------------
// A chat's own model pick, when reconcile takes the default back (CI-OpenClaw#120).
//
// OpenClaw 2026.9.1's picker writes a pick twice: into the chat's session row
// (providerOverride/modelOverride, source "user") and, as a "sticky" selection, into
// agents.defaults.model.primary. Reconcile returned the default to Hub Auto on the next
// start but left the row, so the chat stayed on the downloaded model the Hub took back.
// ---------------------------------------------------------------------------
describe("releaseSessionModelPick", () => {
  const take = { from: "ollama/llama3.1:8b", to: "ci-hub/auto" };
  const picked = (extra = {}) => ({
    sessionId: "s-1",
    updatedAt: 1000,
    providerOverride: "ollama",
    modelOverride: "llama3.1:8b",
    modelOverrideSource: "user",
    ...extra,
  });

  test("clears the pick and the runtime fields OpenClaw clears when a chat goes back to the default", () => {
    const next = releaseSessionModelPick(
      picked({
        modelOverrideRouteResolution: "resolved",
        modelOverrideFallbackOriginProvider: "ollama",
        modelOverrideFallbackOriginModel: "llama3.1:8b",
        liveModelSwitchPending: true,
        fallbackNotice: { text: "x" },
        modelProvider: "ollama",
        model: "llama3.1:8b",
        contextTokens: 32000,
        contextTokensSource: "model",
        contextBudgetStatus: "ok",
        authProfileOverride: "ollama:default",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 2,
        thinkingLevel: "low",
        label: "Main",
      }),
      take,
      2000,
    );
    assert.deepStrictEqual(next, { sessionId: "s-1", updatedAt: 2000, thinkingLevel: "low", label: "Main" });
  });

  test("matches the bare and :latest spellings of the same model and a provider-less legacy ref", () => {
    assert.ok(releaseSessionModelPick(picked({ modelOverride: "llama3.1:8b" }), { from: "ollama/llama3.1:8b", to: "ci-hub/auto" }, 1));
    assert.ok(releaseSessionModelPick(picked({ modelOverride: "nemotron" }), { from: "ollama/nemotron:latest", to: "ci-hub/auto" }, 1));
    const legacy = { sessionId: "s", updatedAt: 1, modelOverride: "ollama/llama3.1:8b" };
    assert.ok(releaseSessionModelPick(legacy, take, 1), "no providerOverride and no source: an old user pick");
  });

  test("leaves every chat that is not on the model taken back", () => {
    for (const entry of [
      picked({ modelOverride: "qwen3:4b" }),
      picked({ providerOverride: "ci-hub" }),
      picked({ providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" }),
      picked({ modelOverrideSource: "auto" }),
      picked({ modelSelectionLocked: true }),
      { sessionId: "s", updatedAt: 1, modelProvider: "ollama", model: "llama3.1:8b" },
      { sessionId: "s", updatedAt: 1, modelOverride: "llama3.1:8b" },
    ]) {
      assert.strictEqual(releaseSessionModelPick(entry, take, 2), null, JSON.stringify(entry));
    }
  });

  // openclaw 2026.9.1, hasUserPinnedModelSelection: with no source, a row that names the model
  // it fell back from is an automatic fallback. Source "user" wins over the origin fields.
  test("treats a sourceless row with both fallback-origin fields as OpenClaw's own fallback", () => {
    const { modelOverrideSource: _source, ...sourceless } = picked();
    const fellBack = {
      ...sourceless,
      modelOverrideFallbackOriginProvider: "ci-hub",
      modelOverrideFallbackOriginModel: "auto",
    };
    assert.strictEqual(releaseSessionModelPick(fellBack, take, 2), null);
    for (const entry of [
      { ...sourceless, modelOverrideFallbackOriginProvider: "ci-hub" },
      { ...sourceless, modelOverrideFallbackOriginProvider: "ci-hub", modelOverrideFallbackOriginModel: " " },
      { ...fellBack, modelOverrideSource: "user" },
    ]) {
      assert.ok(releaseSessionModelPick(entry, take, 2), `a user pick: ${JSON.stringify(entry)}`);
    }
  });

  // openclaw 2026.9.1 sessions_spawn writes the child's model with source "user" and stamps the
  // row with spawnedBy and createdVia "spawn". A chat opened from the dashboard also gets a
  // parentSessionKey (the agent's main session). Its menu pick does set the default.
  test("leaves a session an agent spawned with its own model, but not a dashboard chat", () => {
    const spawned = picked({ spawnedBy: "agent:main:main", parentSessionKey: "agent:main:main", spawnDepth: 1 });
    assert.strictEqual(releaseSessionModelPick(spawned, take, 2), null);
    assert.strictEqual(releaseSessionModelPick(picked({ createdVia: "spawn" }), take, 2), null);
    const dashboardChat = picked({ parentSessionKey: "agent:main:main", createdVia: "operator" });
    assert.ok(releaseSessionModelPick(dashboardChat, take, 2));
  });

  test("keeps an auth profile that belongs to the provider the chat moves to", () => {
    const next = releaseSessionModelPick(
      picked({ authProfileOverride: "ci-hub:default", authProfileOverrideSource: "user" }),
      take,
      2,
    );
    assert.strictEqual(next.authProfileOverride, "ci-hub:default");
    assert.strictEqual(next.authProfileOverrideSource, "user");
  });
});

describe("reconcileConfig returns chats on the taken-back model to Hub Auto", () => {
  const RECORD = { defaultModel: "qwen3:4b", primary: "ci-hub/auto" };
  // The Main Session the issue shows, as the picker leaves it after one turn on the model.
  const MAIN = {
    sessionId: "6a0d1f43-0000-4000-8000-000000000001",
    updatedAt: 1765100000000,
    sessionStartedAt: 1765000000000,
    chatType: "direct",
    providerOverride: "ollama",
    modelOverride: "llama3.1:8b",
    modelOverrideSource: "user",
    modelOverrideRouteResolution: "resolved",
    modelProvider: "ollama",
    model: "llama3.1:8b",
    contextTokens: 32000,
    thinkingLevel: "off",
  };
  const other = (n, extra) => ({
    sessionId: `6a0d1f43-0000-4000-8000-00000000000${n}`,
    updatedAt: 1765100000000 + n,
    chatType: "direct",
    ...extra,
  });
  // Chats reconcile has no business moving.
  const KEPT = {
    "agent:main:dashboard:other-local": other(2, {
      providerOverride: "ollama",
      modelOverride: "qwen3:4b",
      modelOverrideSource: "user",
      modelProvider: "ollama",
      model: "qwen3:4b",
    }),
    "agent:main:dashboard:cloud": other(3, {
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      modelOverrideSource: "user",
    }),
    "agent:main:dashboard:fallback": other(4, {
      providerOverride: "ollama",
      modelOverride: "llama3.1:8b",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "ci-hub",
      modelOverrideFallbackOriginModel: "auto",
    }),
    "agent:main:dashboard:locked": other(5, {
      providerOverride: "ollama",
      modelOverride: "llama3.1:8b",
      modelOverrideSource: "user",
      modelSelectionLocked: true,
    }),
    // A fallback written before OpenClaw tracked the source: no source, both origin fields.
    "agent:main:dashboard:fallback-unsourced": other(6, {
      providerOverride: "ollama",
      modelOverride: "llama3.1:8b",
      modelOverrideFallbackOriginProvider: "ci-hub",
      modelOverrideFallbackOriginModel: "auto",
    }),
    // A subagent the main chat spawned on that model: its pick never set the default.
    "agent:main:subagent:researcher": other(7, {
      providerOverride: "ollama",
      modelOverride: "llama3.1:8b",
      modelOverrideSource: "user",
      spawnedBy: "agent:main:main",
      parentSessionKey: "agent:main:main",
      spawnDepth: 1,
      createdVia: "spawn",
    }),
  };
  const pickedConfig = (primary) => ({ agents: { defaults: { model: { primary } } } });
  const boot = async (dir, baseUrl) => {
    fs.writeFileSync(envPath(dir), `OLLAMA_HOST=${baseUrl}\nDEFAULT_MODEL=qwen3:4b\n`);
    const ctx = makeReconciler(dir);
    await ctx.cfg.reconcileConfig();
    return { ...ctx, sessionLogs: () => ctx.logs.filter((l) => l.startsWith("Patched sessions:")) };
  };
  // Another connection holding the store's write lock, as a hand-run openclaw command would.
  const holdStore = (dir) => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(agentStorePath(dir));
    db.exec("BEGIN IMMEDIATE");
    return () => {
      db.exec("ROLLBACK");
      db.close();
    };
  };
  const MOVED_LOG =
    "Patched sessions: 1 chat(s) in agent main on ollama/llama3.1:8b follow the default ci-hub/auto again";

  test("the chat the pick came from goes back to Hub Auto with the default", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      fs.writeFileSync(handoutPath(dataDir), JSON.stringify(RECORD));
      writeAgentStore(dataDir, { "agent:main:main": MAIN, ...KEPT });
      const before = readAgentStore(dataDir);

      const { logs } = await boot(dataDir, baseUrl);

      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
      const after = readAgentStore(dataDir);
      const main = after["agent:main:main"];
      for (const key of ["providerOverride", "modelOverride", "modelOverrideSource", "modelOverrideRouteResolution", "modelProvider", "model", "contextTokens"]) {
        assert.ok(!(key in main.entry), `${key} must be gone`);
      }
      assert.strictEqual(main.entry.thinkingLevel, "off", "the chat's other settings stay");
      assert.strictEqual(main.entry.sessionId, MAIN.sessionId);
      assert.strictEqual(main.entryValid, 1, "the gateway refuses to start on a row left at entry_valid 0");
      assert.ok(main.updatedAt > MAIN.updatedAt);
      assert.strictEqual(main.updatedAt, main.entry.updatedAt, "row and entry agree, as the entry writer leaves them");
      assert.deepStrictEqual(main.window, { modelProvider: null, model: null });
      for (const key of Object.keys(KEPT)) {
        assert.deepStrictEqual(after[key], before[key], `${key} is not reconcile's to move`);
      }
      assert.ok(
        logs.some((l) => l.includes("1 chat") && l.includes("ollama/llama3.1:8b") && l.includes("ci-hub/auto")),
        "the change says what moved",
      );
      assert.ok(!fs.existsSync(chatReleasePath(dataDir)), "every store took the move, so nothing is left to retry");
    });
  });

  test("the next start changes nothing", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      fs.writeFileSync(handoutPath(dataDir), JSON.stringify(RECORD));
      writeAgentStore(dataDir, { "agent:main:main": MAIN, ...KEPT });
      await boot(dataDir, baseUrl);
      const settled = readAgentStore(dataDir);

      const { sessionLogs } = await boot(dataDir, baseUrl);
      assert.deepStrictEqual(readAgentStore(dataDir), settled);
      assert.deepStrictEqual(sessionLogs(), []);
    });
  });

  test("with the default already on Hub Auto, a chat's own downloaded model stays", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ci-hub/auto") });
      fs.writeFileSync(handoutPath(dataDir), JSON.stringify(RECORD));
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      const before = readAgentStore(dataDir);

      const { sessionLogs } = await boot(dataDir, baseUrl);
      assert.deepStrictEqual(readAgentStore(dataDir), before);
      assert.deepStrictEqual(sessionLogs(), []);
    });
  });

  test("covers every agent's store", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      writeAgentStore(dataDir, { "agent:work:main": MAIN }, { agentId: "work" });

      await boot(dataDir, baseUrl);
      assert.ok(!("modelOverride" in readAgentStore(dataDir)["agent:main:main"].entry));
      assert.ok(!("modelOverride" in readAgentStore(dataDir, { agentId: "work" })["agent:work:main"].entry));
    });
  });

  test("a store from another OpenClaw schema is left alone and named in the log", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      writeAgentStore(dataDir, { "agent:main:main": MAIN }, { userVersion: 20 });
      const before = readAgentStore(dataDir);

      const { logs } = await boot(dataDir, baseUrl);
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto", "the default still moves");
      assert.deepStrictEqual(readAgentStore(dataDir), before);
      assert.ok(logs.some((l) => l.includes("schema 20")), "a skipped store is named");
      // Left alone on purpose, not failed: no retry, so the warning is not repeated every start.
      assert.ok(!fs.existsSync(chatReleasePath(dataDir)));
      const next = await boot(dataDir, baseUrl);
      assert.ok(!next.logs.some((l) => l.includes("schema 20")));
    });
  });

  test("a write that fails half way leaves the store as it was, with every row still valid", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      const before = readAgentStore(dataDir);
      // Fails after the entry is rewritten and entry_valid dropped, before the commit.
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
      const db = new DatabaseSync(agentStorePath(dataDir));
      db.exec("CREATE TRIGGER fail_window BEFORE UPDATE ON session_windows BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
      db.close();

      const { logs } = await boot(dataDir, baseUrl);
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto", "the default still moves");
      assert.deepStrictEqual(readAgentStore(dataDir), before);
      assert.ok(logs.some((l) => l.includes("Could not return") && l.includes("disk I/O error")));
      assert.ok(fs.existsSync(chatReleasePath(dataDir)), "the move is kept for the next start");
    });
  });

  // The store is locked on the start that takes the default back. The next start finds the
  // default and the handout record already on Hub Auto, so only the saved move brings the
  // chat back.
  test("a store another writer holds is finished by the next start", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      fs.writeFileSync(handoutPath(dataDir), JSON.stringify(RECORD));
      writeAgentStore(dataDir, { "agent:main:main": MAIN, ...KEPT });
      const before = readAgentStore(dataDir);

      const release = holdStore(dataDir);
      let first;
      try {
        first = await boot(dataDir, baseUrl);
      } finally {
        release();
      }
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(readAgentStore(dataDir), before, "nothing moved while the store was held");
      assert.ok(
        first.logs.some((l) => l.includes("Could not return agent main's chats") && l.includes("database is locked")),
        first.logs.join("\n"),
      );
      assert.ok(fs.existsSync(chatReleasePath(dataDir)), "the move is kept for the next start");

      const second = await boot(dataDir, baseUrl);
      const after = readAgentStore(dataDir);
      assert.ok(!("modelOverride" in after["agent:main:main"].entry), "the next start returns the chat");
      assert.strictEqual(after["agent:main:main"].entryValid, 1);
      for (const key of Object.keys(KEPT)) {
        assert.deepStrictEqual(after[key], before[key], `${key} is not reconcile's to move`);
      }
      assert.deepStrictEqual(second.sessionLogs(), [MOVED_LOG]);
      assert.ok(!fs.existsSync(chatReleasePath(dataDir)), "done, so nothing is left to retry");

      const third = await boot(dataDir, baseUrl);
      assert.deepStrictEqual(third.sessionLogs(), []);
      assert.deepStrictEqual(readAgentStore(dataDir), after);
    });
  });

  // writeHandoutRecord throws after openclaw.json is written: here because a directory sits
  // where the record goes. The default is on Hub Auto but the chats are not. The next start
  // has no record of what was taken back except the saved move.
  test("a start that fails between the config write and the chats is finished by the next one", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      const before = readAgentStore(dataDir);
      fs.mkdirSync(handoutPath(dataDir));

      await assert.rejects(boot(dataDir, baseUrl));
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(readAgentStore(dataDir), before);

      fs.rmdirSync(handoutPath(dataDir));
      const { sessionLogs } = await boot(dataDir, baseUrl);
      assert.ok(!("modelOverride" in readAgentStore(dataDir)["agent:main:main"].entry));
      assert.deepStrictEqual(sessionLogs(), [MOVED_LOG]);
      assert.ok(!fs.existsSync(chatReleasePath(dataDir)));
    });
  });

  // node:sqlite is synchronous: while a store is busy, the setup server's event loop waits too.
  test("a held store is left after a short wait, not seconds", () => {
    dataDir = makeDataDir({ config: null });
    writeAgentStore(dataDir, { "agent:main:main": MAIN });
    const { cfg, logs } = makeReconciler(dataDir);

    const release = holdStore(dataDir);
    const started = performance.now();
    let result;
    try {
      result = cfg.releaseSessionModelPicks(["ollama/llama3.1:8b"], "ci-hub/auto");
    } finally {
      release();
    }
    const waited = performance.now() - started;
    assert.deepStrictEqual(result, { moved: 0, settled: false });
    assert.ok(waited < 2000, `blocked for ${Math.round(waited)} ms`);
    assert.ok(logs.some((l) => l.includes("database is locked") && l.includes("The next start tries again")));
  });

  // With modelSelectionScope "session" a pick in a chat stays on that chat (openclaw 2026.9.1,
  // resolveStickyModelSelectionPolicy), so an ollama/ default did not come from any chat.
  test("with modelSelectionScope session, the default moves and every chat keeps its pick", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({
        config: { agents: { defaults: { model: { primary: "ollama/llama3.1:8b" }, modelSelectionScope: "session" } } },
      });
      fs.writeFileSync(handoutPath(dataDir), JSON.stringify(RECORD));
      fs.writeFileSync(
        chatReleasePath(dataDir),
        JSON.stringify({ moves: [{ from: "ollama/qwen3:4b", to: "ci-hub/auto" }] }),
      );
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      const before = readAgentStore(dataDir);

      const { logs, sessionLogs } = await boot(dataDir, baseUrl);
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(readAgentStore(dataDir), before);
      assert.deepStrictEqual(sessionLogs(), []);
      assert.ok(
        logs.some((l) => l.includes("ollama/llama3.1:8b") && l.includes('modelSelectionScope is "session"')),
        "says why the chats stay",
      );
      assert.ok(!fs.existsSync(chatReleasePath(dataDir)), "an earlier move is dropped too");
    });
  });

  test("a saved move waits while the default is not the Hub's", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("anthropic/claude-sonnet-4-6") });
      fs.writeFileSync(
        chatReleasePath(dataDir),
        JSON.stringify({ moves: [{ from: "ollama/llama3.1:8b", to: "ci-hub/auto" }] }),
      );
      writeAgentStore(dataDir, { "agent:main:main": MAIN });
      const before = readAgentStore(dataDir);

      const { sessionLogs } = await boot(dataDir, baseUrl);
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "anthropic/claude-sonnet-4-6");
      assert.deepStrictEqual(readAgentStore(dataDir), before, "a chat never follows a cloud default it did not pick");
      assert.deepStrictEqual(sessionLogs(), []);
      assert.ok(fs.existsSync(chatReleasePath(dataDir)), "the move waits for a Hub default");
    });
  });

  test("no session store yet: the default moves and nothing else happens", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: pickedConfig("ollama/llama3.1:8b") });
      const { sessionLogs } = await boot(dataDir, baseUrl);
      assert.strictEqual(readCfg(dataDir).agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(sessionLogs(), []);
      assert.ok(!fs.existsSync(path.join(dataDir, "agents")), "nothing is created");
    });
  });
});

// ---------------------------------------------------------------------------
// A fresh data dir on a Hub-configured app (core-2 after its data dir was recreated;
// beta-max: "Agent harness runtime \"codex\" is unavailable"). reconcile used to return
// early with no openclaw.json, `doctor --repair` then wrote a config with no models
// section, and the gateway came up on it unconfigured.
// ---------------------------------------------------------------------------
describe("reconcileConfig on a fresh data dir", () => {
  const HANDOUT = (baseUrl) => ({
    OPENAI_API_BASE: `${baseUrl}/v1`,
    OPENAI_API_KEY: "hub-issued",
    OLLAMA_HOST: baseUrl,
    DEFAULT_MODEL: "qwen3:4b",
    CI_LLM_NUM_CTX: "16384",
  });

  test("builds the whole config from the Hub handout, before doctor ever sees the dir", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: null, env: HANDOUT(baseUrl) });
      const { cfg, logs } = makeReconciler(dataDir);
      await cfg.reconcileConfig();

      assert.ok(fs.existsSync(cfgPath(dataDir)), "openclaw.json must exist after the first reconcile");
      const config = readCfg(dataDir);
      assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/auto");
      assert.deepStrictEqual(config.models.providers["ci-hub"].models.map((m) => m.id), ["auto", "qwen3:4b"]);
      assert.strictEqual(config.models.providers["ci-hub"].baseUrl, baseUrl);
      assert.strictEqual(config.gateway.mode, "local");
      assert.match(config.gateway.auth.token, /^[0-9a-f]{48}$/);
      assert.strictEqual(cfg.readEnv().OPENCLAW_GATEWAY_TOKEN, config.gateway.auth.token);
      assert.deepStrictEqual(cfg.readHandoutRecord(), { defaultModel: "qwen3:4b", primary: "ci-hub/auto" });
      assertPrivateFileMode(cfgPath(dataDir));
      assert.ok(logs.some((l) => l.includes("created openclaw.json from the Hub handout")));
      assertNoIndexKeys(config);
    });
  });

  test("the created config is already converged: the next boot patches nothing", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: null, env: HANDOUT(baseUrl) });
      await makeReconciler(dataDir).cfg.reconcileConfig();
      const next = makeReconciler(dataDir);
      await next.cfg.reconcileConfig();
      assert.deepStrictEqual(next.patches(), []);
    });
  });

  test("with the pool unreachable it still writes a startable config naming the Hub default", async () => {
    dataDir = makeDataDir({ config: null, env: { ...HANDOUT(OLLAMA_DOWN) } });
    await makeReconciler(dataDir).cfg.reconcileConfig();
    const config = readCfg(dataDir);
    assert.strictEqual(config.agents.defaults.model.primary, "ci-hub/qwen3:4b");
    assert.strictEqual(config.models.providers["ci-hub"].api, "ollama");
  });

  test("never overwrites an openclaw.json that exists but cannot be parsed", async () => {
    await withOllama(CATALOG, async (baseUrl) => {
      dataDir = makeDataDir({ config: null, env: HANDOUT(baseUrl) });
      fs.writeFileSync(cfgPath(dataDir), "{ half a config");
      await makeReconciler(dataDir).cfg.reconcileConfig();
      assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), "{ half a config");
    });
  });
});

// ---------------------------------------------------------------------------
// gateway.port — where every in-container `openclaw` command dials.
//
// The gateway listens on 18790 (server.cjs passes --port). Without gateway.port the CLI
// defaults to 18789, which in this image is the setup proxy; the proxy's browser-shaped
// Origin makes the gateway refuse the CLI "missing scope: operator.write" (core-3, beta-1,
// core-6 on 2026-09-17), so no headless turn could run on an install's own config.
// ---------------------------------------------------------------------------
describe("gateway.port", () => {
  test("is pinned to the port the gateway really listens on", async () => {
    dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: OLLAMA_DOWN } });
    await makeReconciler(dataDir).cfg.reconcileConfig();
    assert.strictEqual(readCfg(dataDir).gateway.port, 18790);
  });

  test("corrects a port pointing at the setup proxy, and then stays put", async () => {
    dataDir = makeDataDir({ config: { gateway: { port: 18789 } }, env: { OLLAMA_HOST: OLLAMA_DOWN } });
    const first = makeReconciler(dataDir);
    await first.cfg.reconcileConfig();
    assert.strictEqual(readCfg(dataDir).gateway.port, 18790);
    assert.ok(first.patches().some((l) => l.includes("gateway.port")));

    const second = makeReconciler(dataDir);
    await second.cfg.reconcileConfig();
    assert.ok(!second.patches().some((l) => l.includes("gateway.port")));
  });
});

// ---------------------------------------------------------------------------
// Malformed nodes + convergence.
//
// openclaw.json is a file operators hand-edit. Every one of these seeds put a scalar
// or an array where the reconciler expects a record, and each used to fail in one of
// three ways:
//
//   THROWS         — `gateway: "local"` is truthy, so the old `if (!config.gateway)`
//                    passed it through; assigning to a primitive no-ops in sloppy mode
//                    and the next read threw. reconcileConfig's caller swallows the
//                    rejection, so the gateway came up with NO auth token.
//   INDEX-JUNK     — `{...\"http://x\"}` spreads to {"0":"h","1":"t",...}. That is
//                    schema-invalid, so OpenClaw quarantines the ENTIRE file and
//                    reverts everything written in the same pass.
//   NON-CONVERGENT — the assignment silently no-ops, `changed` is set anyway, and the
//                    file is rewritten on EVERY boot, forever.
//
// Convergence is the invariant that generalizes: a config the reconciler rewrites on
// every boot is, by definition, one it is failing to normalize.
// ---------------------------------------------------------------------------
describe("malformed nodes + convergence", () => {
  const HOSTILE = [
    ["gateway is a scalar", { gateway: "local" }],
    ["gateway is an array", { gateway: [] }],
    ["gateway.auth is a scalar", { gateway: { auth: "token" } }],
    ["update is a scalar", { update: 1 }],
    ["models is an array", { models: [] }],
    ["models.providers['ci-hub'] is a string", { models: { providers: { "ci-hub": "http://hand-edited:11434" } } }],
    ["plugins.entries[id] is a scalar", { plugins: { entries: { "ci-runtime": "x" } } }],
    ["plugins.slots is an array", { plugins: { slots: [] } }],
    ["agents is a scalar", { agents: "x" }],
    ["agents.defaults.models is a string", { agents: { defaults: { models: "abc" } } }],
    ["agents.defaults.model is a string", { agents: { defaults: { model: "x" } } }],
    ["memory.search is a scalar", { memory: { search: "openai" } }],
    ["tools.alsoAllow is a string", { tools: { alsoAllow: "memory_store" } }],
    ["hooks is a scalar", { hooks: 1 }],
    ["mcp is a scalar", { mcp: "nope" }],
  ];

  for (const [name, seed] of HOSTILE) {
    test(`${name}: reconciles, normalizes and converges`, async () => {
      await withOllama(CATALOG, async (baseUrl) => {
        dataDir = makeDataDir({
          config: seed,
          env: {
            OLLAMA_HOST: baseUrl,
            EMBEDDINGS_MODEL: "nomic-embed-text",
            ...MEM,
            ...HUB,
          },
        });
        const ctx = makeReconciler(dataDir);

        // 1. It must not throw. A throw here means no gateway token gets written.
        await ctx.cfg.reconcileConfig();

        // 2. The malformed node must be REPLACED with a record, never decorated.
        const config = readCfg(dataDir);
        assertNoIndexKeys(config);
        assert.strictEqual(config.gateway.mode, "local");
        assert.strictEqual(config.gateway.bind, "loopback");
        assert.match(config.gateway.auth.token, /^[0-9a-f]{48}$/, "the gateway token must still be written");

        // 3. The result must survive a JSON round-trip unchanged (no array-with-props).
        assert.deepStrictEqual(JSON.parse(JSON.stringify(config)), config);

        // 4. It must CONVERGE: a second pass patches nothing and rewrites nothing.
        const before = fs.readFileSync(cfgPath(dataDir), "utf8");
        const epoch = new Date(0);
        fs.utimesSync(cfgPath(dataDir), epoch, epoch);
        ctx.logs.length = 0;

        await ctx.cfg.reconcileConfig();

        assert.deepStrictEqual(ctx.patches(), [], "a normalized config must not be re-patched");
        assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), before);
        assert.strictEqual(
          fs.statSync(cfgPath(dataDir)).mtimeMs,
          0,
          "rewriting on every boot means the config was never normalized",
        );
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Malformed nodes on an INACTIVE feature path.
//
// The suite above runs with Ollama reachable and full credentials, so every feature
// path executes and coerces its node. But agents/tools/hooks/mcp/plugins.slots are
// only rewritten on their active path — discovery success, or CI-Server/Hub creds. On
// an appliance with Ollama down and no creds, a hand-edited scalar there would survive
// to writeConfig (the gateway-token write forces the file to be written) and openclaw's
// strict schema would quarantine the WHOLE file. These run with NO creds and Ollama
// unreachable to pin that gap shut.
// ---------------------------------------------------------------------------
describe("malformed nodes on an inactive feature path", () => {
  const INACTIVE = [
    ["agents is a scalar", { agents: "legacy-string" }, (c) => c.agents],
    ["tools is a scalar", { tools: "x" }, (c) => c.tools],
    ["hooks is a scalar", { hooks: "x" }, (c) => c.hooks],
    ["mcp is a scalar", { mcp: "nope" }, (c) => c.mcp],
    ["plugins.slots is an array", { plugins: { slots: [] } }, (c) => c.plugins.slots],
  ];

  for (const [name, seed, pick] of INACTIVE) {
    test(`${name}: coerced to a record even with no creds and Ollama down`, async () => {
      dataDir = makeDataDir({ config: seed, env: { OLLAMA_HOST: OLLAMA_DOWN } });
      const ctx = makeReconciler(dataDir);
      await ctx.cfg.reconcileConfig();

      const config = readCfg(dataDir);
      const node = pick(config);
      assert.ok(
        node === undefined || (typeof node === "object" && !Array.isArray(node)),
        `${name} must be a record or absent, not ${JSON.stringify(node)} — a scalar/array here quarantines the whole file`,
      );
      assertNoIndexKeys(config);
      assert.match(config.gateway.auth.token, /^[0-9a-f]{48}$/, "the gateway token must still be written");
      assert.deepStrictEqual(JSON.parse(JSON.stringify(config)), config);

      // Converges: a second pass rewrites nothing.
      const before = fs.readFileSync(cfgPath(dataDir), "utf8");
      fs.utimesSync(cfgPath(dataDir), new Date(0), new Date(0));
      ctx.logs.length = 0;
      await ctx.cfg.reconcileConfig();
      assert.deepStrictEqual(ctx.patches(), []);
      assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), before);
      assert.strictEqual(fs.statSync(cfgPath(dataDir)).mtimeMs, 0);
    });
  }

  test("a minimal config gains no empty hooks/mcp nodes", async () => {
    dataDir = makeDataDir({ config: {}, env: { OLLAMA_HOST: OLLAMA_DOWN } });
    const { cfg } = makeReconciler(dataDir);
    await cfg.reconcileConfig();
    const config = readCfg(dataDir);
    // tools is intentionally written by ensureWebAccessDefaults (DDG + browser), and
    // agents.defaults by ensureContextBudgetDefaults — both with real values, never empty.
    for (const key of ["hooks", "mcp"]) {
      assert.ok(!(key in config), `${key} must not be conjured onto a config that never had it`);
    }
    assert.strictEqual(config.tools.web.search.provider, "duckduckgo");
    assert.ok(config.tools.alsoAllow.includes("browser"));
    assert.strictEqual("heartbeat" in (config.agents.defaults || {}), false);
    assert.strictEqual(config.agents.defaults.compaction.midTurnPrecheck.enabled, true);
  });

  test("bails cleanly on a non-record top-level config", async () => {
    for (const bad of ["[]", '"a string"', "42"]) {
      dataDir = makeDataDir();
      fs.writeFileSync(cfgPath(dataDir), bad);
      const { cfg } = makeReconciler(dataDir);
      await cfg.reconcileConfig(); // must not throw
      assert.strictEqual(fs.readFileSync(cfgPath(dataDir), "utf8"), bad, "a corrupt top-level config is left for .bak recovery, not churned");
      rmDir(dataDir);
    }
    dataDir = undefined;
  });
});

// ---------------------------------------------------------------------------
// ensureRecordPathTracked — the change report the `changed` protocol depends on.
// ---------------------------------------------------------------------------
describe("ensureRecordPathTracked", () => {
  test("reports replaced=false when every node on the path is already a record", () => {
    const root = { a: { b: {} } };
    const { node, replaced } = ensureRecordPathTracked(root, ["a", "b"]);
    assert.strictEqual(replaced, false, "no replacement means no reason to rewrite the file");
    assert.strictEqual(node, root.a.b, "the existing node is returned, not a copy");
  });

  test("reports replaced=true when a scalar had to be overwritten", () => {
    const root = { a: "scalar" };
    const { replaced } = ensureRecordPathTracked(root, ["a", "b"]);
    assert.strictEqual(replaced, true);
    assert.deepStrictEqual(root, { a: { b: {} } });
  });

  test("reports replaced=true for a missing path, and for an array node", () => {
    assert.strictEqual(ensureRecordPathTracked({}, ["a"]).replaced, true);
    assert.strictEqual(ensureRecordPathTracked({ a: [] }, ["a"]).replaced, true);
  });

  test("ensureRecordPath is the value-only view of the same walk", () => {
    const root = { a: 1 };
    assert.strictEqual(ensureRecordPath(root, ["a"]), root.a);
    assert.ok(isPlainObject(root.a));
  });
});
