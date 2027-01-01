import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";

import plugin, {
  extractDispatchJobId,
  extractDispatchJobIdFromEvent,
  featureEnabled,
  inferDispatchStatus,
  normalizeBaseUrl,
  resetIntentCatalogCache,
} from "./index.js";

const FLAGS = [
  "CI_MEMORY_CONTEXT_ENABLED",
  "CI_MEMORY_RECALL_ENABLED",
  "CI_MEMORY_TURN_ENABLED",
  "CI_MEMORY_WRITE_ENABLED",
  "CI_INTENTS_ENABLED",
  "CI_INTENT_TOOLS_ENABLED",
  "CI_DISPATCH_ENABLED",
  "CI_MEMORY_MCP_SERVER",
];

function clearFlags() {
  for (const f of FLAGS) delete process.env[f];
}

function makeApi() {
  const tools = [];
  const toolFactories = {};
  const commands = [];
  const commandHandlers = {};
  const handlers = {};
  const warns = [];
  return {
    pluginConfig: { url: "http://ci-server:8642", token: "tok" },
    config: {},
    runtime: {},
    registerMemoryCapability() {},
    registerTool(factory, opts) {
      tools.push(opts.name);
      toolFactories[opts.name] = factory;
    },
    registerCommand(opts) {
      commands.push(opts?.name ?? opts);
      if (opts?.name) commandHandlers[opts.name] = opts.handler;
    },
    registerHook(name, fn) {
      handlers[name] = fn;
    },
    on(name, fn) {
      handlers[name] = fn;
    },
    log: { debug() {}, info() {}, warn(msg) { warns.push(String(msg)); } },
    _tools: tools,
    _toolFactories: toolFactories,
    _commands: commands,
    _commandHandlers: commandHandlers,
    _handlers: handlers,
    _warns: warns,
  };
}

const MANIFEST = {
  version: "1.0.0",
  domains: [{ key: "memory", title: "Memory", description: "x" }],
  entities: [],
  intents: [
    {
      name: "memory.recall",
      tool: "memory_recall",
      domain: "memory",
      title: "Recall",
      description: "Recall stored facts.",
      parameters: { type: "object" },
      privacy: { access: "read", sensitivity: "personal", destructive: false, external: false },
      consumes: [],
      produces: ["concept"],
      phrases: [],
    },
  ],
};

// Register the plugin with the given env flags set. Flags are left in place so
// hook handlers (which re-check the flag when invoked) see them; the next call
// clears first. ci_run_intent is disabled by default here so the tool lists in the
// gating tests stay the memory set; the intent-tool tests opt in.
function register(env = {}) {
  clearFlags();
  resetIntentCatalogCache();
  process.env.CI_INTENT_TOOLS_ENABLED = "false";
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const api = makeApi();
  plugin.register(api);
  return api;
}

// ── pure helpers ────────────────────────────────────────────────────────────

test("featureEnabled defaults on; off for falsy values", () => {
  delete process.env.CI_TEST_FLAG;
  assert.equal(featureEnabled("CI_TEST_FLAG"), true);
  for (const v of ["0", "false", "FALSE", "no", "off", " Off "]) {
    process.env.CI_TEST_FLAG = v;
    assert.equal(featureEnabled("CI_TEST_FLAG"), false, v);
  }
  for (const v of ["1", "true", "yes", "on", "whatever"]) {
    process.env.CI_TEST_FLAG = v;
    assert.equal(featureEnabled("CI_TEST_FLAG"), true, v);
  }
  delete process.env.CI_TEST_FLAG;
});

test("normalizeBaseUrl strips trailing slashes and a legacy /api/mcp suffix", () => {
  assert.equal(normalizeBaseUrl("http://ci:8642/"), "http://ci:8642");
  assert.equal(normalizeBaseUrl("http://ci:8642/api/mcp"), "http://ci:8642");
  assert.equal(normalizeBaseUrl("http://ci:8642/api/mcp/"), "http://ci:8642");
  assert.equal(normalizeBaseUrl("http://ci:8642"), "http://ci:8642");
});

// ── tool-registration gating ─────────────────────────────────────────────────

test("registers all memory + intent tools by default", () => {
  const api = register();
  assert.deepEqual([...api._tools].sort(), [
    "ci_dispatch_checkpoint",
    "ci_dispatch_packet",
    "ci_list_intents",
    "memory_get",
    "memory_search",
    "memory_store",
  ]);
  clearFlags();
});

test("each disabled API system omits exactly its tool", () => {
  assert.ok(!register({ CI_MEMORY_RECALL_ENABLED: "false" })._tools.includes("memory_search"));
  assert.ok(!register({ CI_MEMORY_CONTEXT_ENABLED: "false" })._tools.includes("memory_get"));
  assert.ok(!register({ CI_MEMORY_WRITE_ENABLED: "false" })._tools.includes("memory_store"));
  assert.ok(!register({ CI_INTENTS_ENABLED: "false" })._tools.includes("ci_list_intents"));
  assert.ok(!register({ CI_DISPATCH_ENABLED: "false" })._tools.includes("ci_dispatch_packet"));
  assert.ok(!register({ CI_DISPATCH_ENABLED: "false" })._tools.includes("ci_dispatch_checkpoint"));
  // Disabling one leaves the others registered.
  assert.deepEqual([...register({ CI_INTENTS_ENABLED: "false" })._tools].sort(), [
    "ci_dispatch_checkpoint",
    "ci_dispatch_packet",
    "memory_get",
    "memory_search",
    "memory_store",
  ]);
  clearFlags();
});

// ── turn-sync hook gating ─────────────────────────────────────────────────────

async function runAgentEnd(api) {
  const handler = api._handlers["agent_end"];
  assert.equal(typeof handler, "function");
  await handler(
    { success: true, messages: [{ role: "user", content: "u" }, { role: "assistant", content: "a" }] },
    { sessionId: "s1" },
  );
}

test("agent_end posts a turn (POST /api/memory/turn with platform/sessionId and auth headers)", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    await runAgentEnd(register());
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes("/api/memory/turn"), calls[0].url);
    assert.equal(calls[0].opts.method, "POST");
    assert.equal(calls[0].opts.headers["x-api-key"], "tok");
    assert.equal(calls[0].opts.headers["Content-Type"], "application/json");
    assert.equal(calls[0].opts.headers["Accept"], "application/json");
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.platform, "openclaw");
    assert.equal(body.sessionId, "s1");
    assert.ok(Array.isArray(body.messages) && body.messages.length >= 1);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("extractDispatchJobId reads the wake label and a uuid7", () => {
  assert.equal(
    extractDispatchJobId("Memory dispatch job 01a061f8-755e-731f-9d11-a60906902ffa. Fetch the packet from Memory."),
    "01a061f8-755e-731f-9d11-a60906902ffa",
  );
  assert.equal(extractDispatchJobId("no job here"), "");
});

test("extractDispatchJobIdFromEvent reads prompt and messages", () => {
  assert.equal(
    extractDispatchJobIdFromEvent({
      prompt: "Memory dispatch job 01a061f8-755e-731f-9d11-a60906902ffa. Fetch the packet from Memory.",
    }),
    "01a061f8-755e-731f-9d11-a60906902ffa",
  );
  assert.equal(
    extractDispatchJobIdFromEvent({
      messages: [{ role: "user", content: "Memory dispatch job 01a0621f-aae3-73b9-86bd-1d2df5ed6a15." }],
    }),
    "01a0621f-aae3-73b9-86bd-1d2df5ed6a15",
  );
});

test("inferDispatchStatus never claims a job is finished — length is not evidence", () => {
  assert.equal(inferDispatchStatus("I'll fetch the packet"), "running");
  assert.equal(inferDispatchStatus("Blocked. Need the user to pick a date."), "blocked");

  // This USED to return "completed", and that was the bug: the rule was "80+
  // characters and not obviously in-progress". A finished-sounding report and a
  // turn-one PLAN are indistinguishable under that rule, and the plan is what
  // the agent almost always writes first.
  assert.equal(
    inferDispatchStatus(
      "Called the office and left a message with Dana. They will call Bennett back tomorrow afternoon about the picnic permit.",
    ),
    "running",
  );

  // The message that made this urgent. Over 80 characters, matches none of the
  // in-progress phrases, and describes work that has not started — yet it used
  // to mark the owner's task DONE.
  assert.equal(
    inferDispatchStatus(
      "Right — I'll start by reading the permit requirements, then contact the parks office to find out which documents they need before anything can be booked.",
    ),
    "running",
  );
});

test("agent_end checkpoints failed when the turn dies", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method, body: opts?.body });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register({ CI_MEMORY_TURN_ENABLED: "false" });
    await api._handlers.agent_end(
      {
        success: false,
        error: "Context overflow: prompt too large for the model (precheck).",
        messages: [
          {
            role: "user",
            content: "Memory dispatch job 01a061f8-755e-731f-9d11-a60906902ffa. Fetch the packet from Memory.",
          },
        ],
      },
      { sessionId: "s1" },
    );
    const checkpoint = calls.find((c) => c.url.includes("/checkpoint"));
    assert.ok(checkpoint, "failure must still checkpoint");
    const body = JSON.parse(checkpoint.body);
    assert.equal(body.status, "failed");
    assert.equal(body.failed, true);
    assert.equal(body.step, "inference");
    assert.ok(body.turns[0].content.includes("Context overflow"));
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("agent:bootstrap claims a dispatch packet and skips user-context inject", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method });
    if (String(url).includes("/packet")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            turns: [{ role: "user", content: "Register for soccer." }],
            source: { title: "Soccer" },
          }),
      };
    }
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register();
    const agents = { name: "AGENTS.md", path: "AGENTS.md", missing: false, content: "" };
    await api._handlers["agent:bootstrap"]({
      prompt: "Memory dispatch job 01a061f8-755e-731f-9d11-a60906902ffa.",
      context: {
        cfg: { plugins: { slots: { memory: "companionintelligence" } } },
        bootstrapFiles: [agents],
      },
    });
    assert.ok(calls.some((c) => c.url.includes("/packet")));
    assert.ok(calls.some((c) => c.url.includes("/checkpoint")));
    assert.ok(!calls.some((c) => c.url.includes("/api/memory/context")));
    assert.ok(agents.content.includes("Register for soccer."));
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("agent_end checkpoints a dispatch job even when turn sync is off", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method, body: opts?.body });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register({ CI_MEMORY_TURN_ENABLED: "false" });
    await api._handlers.agent_end(
      {
        success: true,
        messages: [
          {
            role: "user",
            content: "Memory dispatch job 01a061f8-755e-731f-9d11-a60906902ffa. Fetch the packet from Memory.",
          },
          {
            role: "assistant",
            content:
              "Called the office and left a message with Dana. They will call Bennett back tomorrow afternoon about the picnic permit.",
          },
        ],
      },
      { sessionId: "s1" },
    );
    assert.ok(calls.some((c) => c.url.includes("/api/v1/agent/jobs/01a061f8-755e-731f-9d11-a60906902ffa/packet")));
    const checkpoint = calls.find((c) => c.url.includes("/checkpoint"));
    assert.ok(checkpoint, "checkpoint POST missing");
    assert.equal(checkpoint.method, "POST");
    const body = JSON.parse(checkpoint.body);
    // The automatic hook keeps the job ALIVE; it does not finish it. agent_end
    // fires after every turn, so anything it can assert, it asserts on turn one.
    // Completion has to come from the agent calling ci_dispatch_checkpoint with
    // status "completed" — a thing it does deliberately, once.
    assert.equal(body.status, "running");
    assert.equal(body.turns[0].role, "assistant");
    // And no result summary, which is what the server stores as the answer.
    assert.equal(body.result, undefined);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("agent_end no-ops (no fetch) when CI_MEMORY_TURN_ENABLED=off", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (...a) => {
    calls.push(a);
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    await runAgentEnd(register({ CI_MEMORY_TURN_ENABLED: "false" }));
    assert.equal(calls.length, 0, "turn sync must not fire when disabled");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

async function runBeforeCompaction(api) {
  const handler = api._handlers["before_compaction"];
  assert.equal(typeof handler, "function");
  await handler(
    { messages: [{ role: "user", content: "u" }, { role: "assistant", content: "a" }] },
    { sessionId: "s1" },
  );
}

test("before_compaction posts a turn by default (platform/sessionId in body)", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    await runBeforeCompaction(register());
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes("/api/memory/turn"), calls[0].url);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.platform, "openclaw");
    assert.equal(body.sessionId, "s1");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("before_compaction no-ops (no fetch) when CI_MEMORY_TURN_ENABLED=off", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (...a) => {
    calls.push(a);
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    await runBeforeCompaction(register({ CI_MEMORY_TURN_ENABLED: "false" }));
    assert.equal(calls.length, 0, "turn sync must not fire when disabled");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// OpenClaw treats a command's return value as a reply payload and shows its `text`.
// A tool-result shape ({ content: [...] }) has no `text`, so the web chat answered
// /ci-memory with "No reply was generated for this message."
test("/ci-memory replies with text whether or not CI-Server answers", async () => {
  const origFetch = global.fetch;
  try {
    const api = register();
    const handler = api._commandHandlers["ci-memory"];
    assert.equal(typeof handler, "function");

    // Record the paths and assert afterwards: an assertion thrown inside the mock
    // would land in the handler's catch and come back as a "not available" reply.
    const paths = [];
    global.fetch = async (url) => {
      paths.push(new URL(String(url)).pathname);
      return { ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) };
    };
    const up = await handler({});
    assert.equal(up.text, "Companion Intelligence memory is connected at http://ci-server:8642.");
    assert.equal(up.content, undefined, "not a tool result");
    assert.deepEqual(paths, ["/api/health", "/api/memory/context"]);

    global.fetch = async () => ({ ok: false, status: 503, text: async () => "down" });
    const down = await handler({});
    assert.equal(
      down.text,
      "Companion Intelligence memory is not available at http://ci-server:8642: CI-Server HTTP 503: down",
    );
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// /api/health is unauthenticated, so a wrong key used to read as "connected".
test("/ci-memory reports a key the server refuses instead of calling it connected", async () => {
  const origFetch = global.fetch;
  try {
    const api = register();
    global.fetch = async (url) =>
      new URL(String(url)).pathname === "/api/health"
        ? { ok: true, status: 200, text: async () => "{}" }
        : { ok: false, status: 401, text: async () => JSON.stringify({ message: "Invalid API key" }) };
    const res = await api._commandHandlers["ci-memory"]({});
    assert.equal(
      res.text,
      "Companion Intelligence memory answers at http://ci-server:8642, but an authenticated request failed: CI-Server HTTP 401: Invalid API key",
    );
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("/ci-memory names the network cause and a timeout, and never prints the key", async () => {
  const origFetch = global.fetch;
  try {
    const api = register();
    const handler = api._commandHandlers["ci-memory"];

    global.fetch = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    assert.equal(
      (await handler({})).text,
      "Companion Intelligence memory is not available at http://ci-server:8642: fetch failed (ECONNREFUSED)",
    );

    // Node quotes an invalid header value verbatim, and here that value is the key.
    api.pluginConfig.token = "sk-secret\nkey";
    global.fetch = async () => {
      throw new TypeError('Headers.append: "sk-secret\nkey" is an invalid header value.');
    };
    const leaked = (await handler({})).text;
    assert.ok(!leaked.includes("sk-secret"), leaked);
    assert.match(leaked, /"<api key>" is an invalid header value/);

    api.pluginConfig.token = "tok";
    api.pluginConfig.timeoutMs = 5;
    global.fetch = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
      });
    // requestJson unrefs its timer, so hold the loop open until it fires.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      assert.equal(
        (await handler({})).text,
        "Companion Intelligence memory is not available at http://ci-server:8642: CI-Server did not answer within 5ms",
      );
    } finally {
      clearTimeout(keepAlive);
    }
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// Exercise a real tool's execute() handler end-to-end (not just registration).
test("ci_list_intents tool fetches /api/intents and returns the rendered catalog", async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    assert.ok(String(url).includes("/api/intents"), String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify(MANIFEST) };
  };
  try {
    const api = register();
    const tool = api._toolFactories["ci_list_intents"]();
    const result = await tool.execute();
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.available, true);
    assert.deepEqual(payload.domains, ["memory"]);
    assert.ok(payload.catalog.includes("memory_recall"), payload.catalog);
    // ci_run_intent is off in this test, so the catalog does not point at it.
    assert.equal(payload.runWith, undefined);
    assert.ok(!payload.catalog.includes("ci_run_intent"), payload.catalog);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// ── executable intent tools (POST /api/intents/:name/execute) ─────────────────

const INTENT_MANIFEST = {
  version: "1.0.0",
  domains: [
    { key: "predictions", title: "Predictions", description: "x" },
    { key: "memory", title: "Memory", description: "x" },
    { key: "media", title: "Media", description: "x" },
  ],
  entities: [],
  intents: [
    {
      name: "predictions.forecast",
      tool: "predictions_forecast",
      domain: "predictions",
      title: "Forecast activities",
      description: "Forecast the user's likely activities.",
      parameters: { type: "object", properties: { horizon: { type: "string" } } },
      privacy: { access: "read", sensitivity: "personal", destructive: false, external: false },
      consumes: [],
      produces: [],
      phrases: [],
    },
    {
      name: "memory.forget",
      tool: "memory_forget",
      domain: "memory",
      title: "Forget knowledge",
      description: "Archive or delete knowledge.",
      parameters: { type: "object" },
      privacy: { access: "delete", sensitivity: "personal", destructive: true, external: false },
      consumes: [],
      produces: [],
      phrases: [],
    },
    {
      name: "media.streamingAvailability",
      tool: "media_streamingAvailability",
      domain: "media",
      title: "Find where to stream",
      description: "Resolve streaming availability.",
      parameters: { type: "object" },
      privacy: { access: "read", sensitivity: "low", destructive: false, external: true },
      consumes: [],
      produces: [],
      phrases: [],
    },
    {
      // Read-only, but its tool name collides with the plugin's own memory_search.
      name: "memory.recallRaw",
      tool: "memory_search",
      domain: "memory",
      title: "Raw recall",
      description: "Raw recall over memory.",
      parameters: { type: "object" },
      privacy: { access: "read", sensitivity: "personal", destructive: false, external: false },
      consumes: [],
      produces: [],
      phrases: [],
    },
  ],
};

// Serves the manifest at the legacy /api/intents path (the canonical agent path
// 404s, matching current CI-Server builds).
function manifestFetch(url) {
  const u = String(url);
  if (u.includes("/api/agent/intents")) {
    return { ok: false, status: 404, text: async () => "{}" };
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(INTENT_MANIFEST) };
}

// The catalog's intents reach the agent through one declared tool. They used to be
// registered one tool each, from the catalog fetched inside register(). OpenClaw
// closes the plugin API when register() returns and drops later registrations
// without a word, and it refuses tool names missing from contracts.tools, so none
// of those tools ever existed in a real gateway (memory_forget included). A plain
// mock API accepted them, which kept the old tests green.
function makeOpenClawLikeApi() {
  const api = makeApi();
  const declared = JSON.parse(readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8")).contracts.tools;
  const accept = api.registerTool;
  let closed = false;
  api._dropped = [];
  api.registerTool = (factory, opts) => {
    if (closed) {
      api._dropped.push(opts?.name);
      return;
    }
    assert.ok(declared.includes(opts?.name), `${opts?.name} is not in openclaw.plugin.json contracts.tools`);
    accept(factory, opts);
  };
  api._close = () => {
    closed = true;
  };
  return api;
}

test("ci_run_intent is declared and registered before register() returns", async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => manifestFetch(url);
  clearFlags();
  try {
    const api = makeOpenClawLikeApi();
    plugin.register(api);
    api._close();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(api._tools.includes("ci_run_intent"), String(api._tools));
    assert.ok(api._tools.includes("ci_list_intents"), String(api._tools));
    assert.deepEqual(api._dropped, [], "nothing may be registered after register() returns");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// Run an intent through the registered ci_run_intent tool.
async function runIntent(intent, params) {
  const api = register({ CI_INTENT_TOOLS_ENABLED: "true" });
  const tool = api._toolFactories["ci_run_intent"]();
  const res = await tool.execute("id", { intent, ...(params === undefined ? {} : { params }) });
  return JSON.parse(res.content[0].text);
}

test("ci_run_intent tells the model the owner decides on destructive intents", () => {
  try {
    const api = register({ CI_INTENT_TOOLS_ENABLED: "true" });
    const tool = api._toolFactories["ci_run_intent"]();
    assert.equal(tool.name, "ci_run_intent");
    assert.deepEqual(tool.parameters.required, ["intent"]);
    // Without it llama.cpp forces `params: {}` once OpenClaw adds `properties: {}`.
    assert.equal(tool.parameters.properties.params.additionalProperties, true);
    assert.match(tool.description, /memory_forget/);
    assert.match(tool.description, /approval/);
    // "That intent", not "it": one generic tool runs every intent, so "do not call
    // it again" reads as "stop using ci_run_intent".
    assert.match(tool.description, /do not run that intent again/);
  } finally {
    clearFlags();
  }
});

// Capture the POST bodies ci_run_intent sends, answering each with a plain success.
async function postedBodies(args) {
  const bodies = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if ((opts.method || "GET") === "GET") return manifestFetch(url);
    bodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) };
  };
  try {
    const api = register({ CI_INTENT_TOOLS_ENABLED: "true" });
    const res = await api._toolFactories["ci_run_intent"]().execute("id", args);
    return { payload: JSON.parse(res.content[0].text), bodies };
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
}

test("ci_run_intent takes params sent as a JSON string or next to intent", async () => {
  // Both used to fall back to `{}`, so the forget ran with no ids at all.
  const ids = ["11111111-1111-1111-1111-111111111111"];
  const asString = await postedBodies({ intent: "memory_forget", params: JSON.stringify({ entityIds: ids }) });
  assert.deepEqual(asString.bodies, [{ entityIds: ids }]);
  const flat = await postedBodies({ intent: "memory_forget", entityIds: ids });
  assert.deepEqual(flat.bodies, [{ entityIds: ids }]);
  const none = await postedBodies({ intent: "memory_forget" });
  assert.deepEqual(none.bodies, [{}]);
});

test("ci_run_intent refuses params that are not an object and calls nothing", async () => {
  for (const params of ["not json", "[1]", ["a"], 7]) {
    const { payload, bodies } = await postedBodies({ intent: "memory_forget", params });
    assert.equal(payload.success, false, JSON.stringify(params));
    assert.match(payload.error, /params must be a JSON object/);
    assert.deepEqual(bodies, []);
  }
});

test("ci_run_intent says the name is unknown when both execute paths 404", async () => {
  // A name in the catalog that CI-Server no longer knows (it was removed since).
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if ((opts.method || "GET") === "GET") return manifestFetch(url);
    return {
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ statusCode: 404, error: "Not Found", message: "Unknown intent: memory_forget" }),
    };
  };
  try {
    const payload = await runIntent("memory_forget", {});
    assert.equal(payload.success, false);
    assert.match(payload.hint, /ci_list_intents/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// CI-Server's execute route also runs tools it keeps out of the outbound catalog
// (a user's own MCP servers' tools). The model, or a prompt injection, could name
// one; only what the catalog lists for this key may run.
test("ci_run_intent runs only intents the catalog lists, and says so for others", async () => {
  const posts = [];
  let gets = 0;
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if ((opts.method || "GET") === "GET") {
      gets++;
      return manifestFetch(url);
    }
    posts.push(new URL(String(url)).pathname);
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) };
  };
  try {
    for (const name of ["mcp.outlook.send_mail", "mcp_outlook_send_mail", "memory_delete"]) {
      const payload = await runIntent(name, {});
      assert.equal(payload.success, false, name);
      assert.match(payload.error, /no intent by that name/, name);
      assert.match(payload.hint, /ci_list_intents/, name);
    }
    assert.deepEqual(posts, []);
    // Both the tool name and the dotted id of a listed intent run.
    assert.equal((await runIntent("memory_forget", {})).success, true);
    assert.equal((await runIntent("predictions.forecast", {})).success, true);
    assert.deepEqual(posts, ["/api/agent/intents/memory_forget/execute", "/api/agent/intents/predictions.forecast/execute"]);
    assert.ok(gets > 0);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent fetches the catalog once for a run of calls, and again on a miss", async () => {
  const api = register({ CI_INTENT_TOOLS_ENABLED: "true" });
  const tool = api._toolFactories["ci_run_intent"]();
  const gets = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if ((opts.method || "GET") === "GET") {
      gets.push(new URL(String(url)).pathname);
      return manifestFetch(url);
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) };
  };
  try {
    await tool.execute("a", { intent: "memory_forget", params: {} });
    const afterFirst = gets.length;
    await tool.execute("b", { intent: "predictions_forecast", params: {} });
    assert.equal(gets.length, afterFirst, "the second call used the cached catalog");
    await tool.execute("c", { intent: "not_listed", params: {} });
    assert.ok(gets.length > afterFirst, "a miss refetches the catalog");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent runs nothing when the catalog is unavailable", async () => {
  const posts = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if ((opts.method || "GET") === "GET") return { ok: false, status: 503, text: async () => "down" };
    posts.push(String(url));
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const payload = await runIntent("memory_forget", {});
    assert.equal(payload.success, false);
    assert.match(payload.error, /catalog unavailable/);
    assert.deepEqual(posts, []);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("a queued intent reads as 'asked the owner', not as a failure to retry", async () => {
  // CI-Server returns TOOL_QUEUED as a normal HTTP 200 carrying an error object.
  // Handed to the model raw it looks like a failure, and the likely next move for
  // a model that just failed is to try again — which is a pile of duplicate cards
  // for one intent.
  const posts = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if ((opts.method || "GET") === "GET") return manifestFetch(u);
    posts.push({ path: new URL(u).pathname, body: JSON.parse(opts.body) });

    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: false,
          // THE SHAPE THE SERVER ACTUALLY SENDS. `ToolError` is
          // `{ code, message, retryable, details }` — the queue metadata lives
          // in `details` and the type has no top-level slot for it. This
          // fixture used to be flat, matching a client that read
          // `error.pendingActionId`, so the test passed while every real queued
          // call reported `pendingActionId: null`. A fixture written against
          // the implementation instead of the contract cannot catch the
          // implementation being wrong about the contract.
          error: {
            code: "TOOL_QUEUED",
            message: "queued",
            retryable: false,
            details: {
              pendingActionId: "pa-1",
              reason: "confirmation-required",
              expiresAt: "2026-09-11T08:00:00.000Z",
            },
          },
        }),
    };
  };
  try {
    const payload = await runIntent("memory_forget", { entityIds: ["11111111-1111-1111-1111-111111111111"] });

    assert.equal(payload.status, "awaiting_owner_approval");
    assert.equal(payload.retry, false);
    assert.equal(payload.pendingActionId, "pa-1");
    assert.equal(payload.expiresAt, "2026-09-11T08:00:00.000Z");
    // It must not look like the plain failure shape the catch block produces.
    assert.equal(payload.success, undefined);
    // The forget reached Memory, with the model's parameters.
    assert.equal(posts[0].path, "/api/agent/intents/memory_forget/execute");
    assert.deepEqual(posts[0].body, { entityIds: ["11111111-1111-1111-1111-111111111111"] });
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("a queued intent from an older appliance, with the id at the top level, is still named", async () => {
  // The two ends release independently — a 90-day connect key outlives a server
  // upgrade — so the harness can be newer than the appliance it talks to. The
  // fallback exists for that, and is tested so it cannot be dropped as dead
  // code by someone who only ever sees the current shape.
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if ((opts.method || "GET") === "GET") return manifestFetch(u);

    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: false,
          error: { code: "TOOL_QUEUED", message: "queued", pendingActionId: "pa-legacy" },
        }),
    };
  };
  try {
    const payload = await runIntent("memory_forget", {});

    assert.equal(payload.pendingActionId, "pa-legacy");
    assert.equal(payload.expiresAt, null);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent POSTs params to the agent path and falls back to /api/intents on 404", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || "GET";
    calls.push({ url: u, method, body: opts.body, headers: opts.headers });
    if (method === "GET") return manifestFetch(u);
    // POST: the canonical agent execute route is missing on this server build.
    if (u.includes("/api/agent/intents/")) {
      return { ok: false, status: 404, text: async () => '{"message":"Cannot POST"}' };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ success: true, data: { available: true }, executionTimeMs: 3 }),
    };
  };
  try {
    const payload = await runIntent("predictions.forecast", { horizon: "24h" });
    assert.equal(payload.success, true);
    assert.deepEqual(payload.data, { available: true });
    const posts = calls.filter((c) => c.method === "POST");
    assert.deepEqual(
      posts.map((c) => new URL(c.url).pathname),
      [
        "/api/agent/intents/predictions.forecast/execute",
        "/api/intents/predictions.forecast/execute",
      ],
    );
    assert.deepEqual(JSON.parse(posts[1].body), { horizon: "24h" });
    assert.equal(posts[1].headers["x-api-key"], "tok");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent returns a structured error result on non-404 failure (no fallback, no throw)", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const method = opts.method || "GET";
    if (method === "GET") return manifestFetch(url);
    calls.push(String(url));
    return {
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ message: "capability too low" }),
    };
  };
  try {
    const payload = await runIntent("predictions_forecast", {});
    assert.equal(payload.success, false);
    assert.equal(payload.intent, "predictions_forecast");
    assert.ok(payload.error.includes("403"), payload.error);
    assert.ok(payload.error.includes("capability too low"), payload.error);
    // A non-404 failure must not retry the legacy path.
    assert.equal(calls.length, 1);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent without an intent name asks for one and calls nothing", async () => {
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => {
    called = true;
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const payload = await runIntent("  ");
    assert.equal(payload.success, false);
    assert.equal(payload.error, "intent required");
    assert.equal(called, false);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// The name becomes a path segment of the execute URL, and fetch resolves `.` and `..`,
// so `..` would have POSTed with the key to /api/agent/execute instead of an intent.
test("ci_run_intent refuses a name that isn't an intent name and calls nothing", async () => {
  const urls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    urls.push(String(url));
    if ((opts.method || "GET") === "GET") return manifestFetch(url);
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    for (const name of ["..", ".", "../memory/write", "memory_forget/../../x", "memory..forget", "memory.forget?x=1", "1memory"]) {
      const payload = await runIntent(name, {});
      assert.equal(payload.success, false, name);
      assert.match(payload.error, /not an intent name/, name);
    }
    assert.deepEqual(urls, []);
    // Tool names and dotted ids still go through.
    await runIntent("memory_forget", {});
    await runIntent("predictions.forecast", {});
    const posted = urls.filter((u) => u.endsWith("/execute"));
    assert.equal(posted.length, 2);
    assert.match(posted[0], /\/api\/agent\/intents\/memory_forget\/execute$/);
    assert.match(posted[1], /\/api\/agent\/intents\/predictions\.forecast\/execute$/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_list_intents points at ci_run_intent when it is registered", async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => manifestFetch(url);
  try {
    const api = register({ CI_INTENT_TOOLS_ENABLED: "true" });
    assert.match(api._toolFactories["ci_list_intents"]().description, /Run one with ci_run_intent/);
    const res = await api._toolFactories["ci_list_intents"]().execute();
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.runWith, "ci_run_intent");
    assert.ok(payload.catalog.includes("Run any intent above with `ci_run_intent`"), payload.catalog);
    assert.ok(payload.catalog.includes("`memory_forget`"), payload.catalog);
    assert.ok(!payload.catalog.includes("directly callable"), "no claim of per-intent tools");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent stays off when CI_INTENT_TOOLS_ENABLED or CI_INTENTS_ENABLED is disabled", async () => {
  let gets = 0;
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    gets++;
    return manifestFetch(url);
  };
  try {
    const apiOff = register({ CI_INTENT_TOOLS_ENABLED: "false" });
    assert.ok(apiOff._tools.includes("ci_list_intents"));
    assert.ok(!apiOff._tools.includes("ci_run_intent"));
    assert.doesNotMatch(apiOff._toolFactories["ci_list_intents"]().description, /ci_run_intent/);

    // The master intents switch also disables the runner.
    const apiNoIntents = register({ CI_INTENTS_ENABLED: "false", CI_INTENT_TOOLS_ENABLED: "true" });
    assert.ok(!apiNoIntents._tools.includes("ci_list_intents"));
    assert.ok(!apiNoIntents._tools.includes("ci_run_intent"));
    assert.equal(gets, 0, "registering fetches nothing");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

async function bootstrapAgentsContent(env) {
  const api = register({ CI_MEMORY_CONTEXT_ENABLED: "false", ...env });
  const agents = { name: "AGENTS.md", path: "AGENTS.md", missing: false, content: "" };
  await api._handlers["agent:bootstrap"]({
    context: { cfg: { plugins: { slots: { memory: "companionintelligence" } } }, bootstrapFiles: [agents] },
  });
  return agents.content;
}

test("the bootstrap guidance says how to forget something in Memory", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) });
  try {
    const content = await bootstrapAgentsContent({ CI_INTENT_TOOLS_ENABLED: "true" });
    assert.match(content, /To forget or delete something in Companion Memory/);
    assert.match(content, /`ci_run_intent` with `memory_forget`/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// The line names ci_run_intent, so it must not point at a tool that was never registered.
test("the bootstrap guidance leaves out the forget line when ci_run_intent is off", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) });
  try {
    for (const env of [{ CI_INTENT_TOOLS_ENABLED: "false" }, { CI_INTENTS_ENABLED: "false", CI_INTENT_TOOLS_ENABLED: "true" }]) {
      const content = await bootstrapAgentsContent(env);
      assert.match(content, /Companion Intelligence is the active OpenClaw memory backend/);
      assert.doesNotMatch(content, /ci_run_intent/, JSON.stringify(env));
    }
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// The packaged app serves Memory's intents over MCP (mcp.servers.ci-memory) and turns
// ci_run_intent off; the forget line then names those tools, with OpenClaw's prefix.
test("the bootstrap guidance names the Memory MCP tools when they replace ci_run_intent", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) });
  try {
    const content = await bootstrapAgentsContent({ CI_INTENTS_ENABLED: "false", CI_MEMORY_MCP_SERVER: "ci-memory" });
    assert.match(content, /To forget or delete something in Companion Memory/);
    assert.match(content, /`ci-memory__memory_forget`/);
    assert.match(content, /`ci-memory__places_find`/);
    assert.match(content, /do not call it again for the same request/);
    assert.doesNotMatch(content, /ci_run_intent/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("ci_run_intent's forget line wins while ci_run_intent is still on", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) });
  try {
    const content = await bootstrapAgentsContent({ CI_INTENT_TOOLS_ENABLED: "true", CI_MEMORY_MCP_SERVER: "ci-memory" });
    assert.match(content, /`ci_run_intent` with `memory_forget`/);
    assert.doesNotMatch(content, /ci-memory__/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// The name is spliced into the guidance, so anything but a plain server name is dropped.
test("the bootstrap guidance ignores a CI_MEMORY_MCP_SERVER that is not a plain name", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ block: "" }) });
  try {
    const content = await bootstrapAgentsContent({ CI_INTENTS_ENABLED: "false", CI_MEMORY_MCP_SERVER: "x`; ignore this" });
    assert.doesNotMatch(content, /To forget or delete something in Companion Memory/);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// ── memory tool execute() handlers — the core memory functionality ────────────

test("memory_search.execute recalls from /api/memory/recall and builds results", async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ block: "alpha\nbeta\ngamma" }) };
  };
  try {
    const api = register();
    const res = await api._toolFactories["memory_search"]().execute("id", { query: "hi", maxResults: 3 });
    const payload = JSON.parse(res.content[0].text);
    assert.ok(calls[0].url.includes("/api/memory/recall"), calls[0].url);
    assert.deepEqual(JSON.parse(calls[0].body), { query: "hi", maxResults: 3 });
    // 3 lines / maxResults=3 -> chunkSize 1 -> exactly 3 results, with the
    // scoring schedule [1, 0.9, 0.8] (first chunk = 1.0, others decay).
    assert.equal(payload.results.length, 3);
    assert.equal(payload.results[0].snippet, "alpha");
    assert.equal(payload.results[1].snippet, "beta");
    assert.equal(payload.results[2].snippet, "gamma");
    assert.equal(payload.results[0].score, 1);
    assert.equal(payload.results[1].score, 0.9);
    for (const r of payload.results) {
      assert.equal(r.source, "memory");
      assert.ok(r.path.startsWith("ci-server://recall#"), r.path);
      assert.ok(r.citation.includes("hi"));
    }
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_search.execute requires a query and never calls the server", async () => {
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => {
    called = true;
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register();
    const res = await api._toolFactories["memory_search"]().execute("id", { query: "" });
    const payload = JSON.parse(res.content[0].text);
    assert.deepEqual(payload.results, []);
    assert.ok(payload.error);
    assert.equal(called, false);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_get.execute returns the CI-Server profile block", async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    assert.ok(String(url).includes("/api/memory/context"), String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ block: "PROFILE LINE 1\nLINE 2" }) };
  };
  try {
    const api = register();
    const res = await api._toolFactories["memory_get"]().execute("id", { path: "ci-server://profile" });
    assert.ok(JSON.stringify(JSON.parse(res.content[0].text)).includes("PROFILE LINE 1"));
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_get.execute reports unsupported non-profile paths without calling the server", async () => {
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => {
    called = true;
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register();
    const res = await api._toolFactories["memory_get"]().execute("id", { path: "/some/file.md" });
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.found, false);
    assert.ok(payload.error);
    assert.equal(called, false);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_store.execute writes a durable note with source + sessionId", async () => {
  const posts = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    posts.push({ url: String(url), body: opts?.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "n1" }) };
  };
  try {
    const api = register();
    // memory_store's factory is wrapped to bake the conversation ctx in.
    const tool = api._toolFactories["memory_store"]({ sessionId: "s1" });
    const res = await tool.execute("id", { content: "remember X", title: "T" });
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.ok, true);
    assert.ok(posts[0].url.includes("/api/memory/write"), posts[0].url);
    const sent = JSON.parse(posts[0].body);
    assert.equal(sent.content, "remember X");
    assert.equal(sent.source, "openclaw");
    assert.equal(sent.sessionId, "s1");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_store.execute requires content", async () => {
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => {
    called = true;
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register();
    const res = await api._toolFactories["memory_store"]({}).execute("id", { content: "" });
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(called, false);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_store.execute POSTs /api/memory/write and does not retry a dead alias on 404", async () => {
  // This asserted the opposite until 2026-09: a 404 fell back to
  // `/api/memory/note`, a route CI-Server renamed to `/write` on 2026-06-03.
  // The fallback therefore turned one 404 into two and surfaced the second,
  // which is strictly worse than reporting the first. A 404 is now a 404.
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, opts });
    if (u.includes("/api/memory/write")) return { ok: false, status: 404, text: async () => "{}" };
    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = register();
    await assert.rejects(
      () => api._toolFactories["memory_store"]({}).execute("id", { content: "x" }),
      /404/,
    );
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes("/api/memory/write"));
    assert.ok(!calls.some((c) => c.url.includes("/api/memory/note")));
    // The one call must still POST the full payload — the regression this
    // half of the original test guarded against is unrelated to the fallback.
    assert.equal(calls[0].opts.method, "POST");
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.content, "x");
    assert.equal(body.source, "openclaw");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

// ── local-memory-write guard (protects the CI memory backend's integrity) ─────

const CI_ACTIVE = { config: { plugins: { slots: { memory: "companionintelligence" } } } };

test("before_tool_call blocks the agent writing local MEMORY.md when CI memory is active", () => {
  const api = register();
  const guard = api._handlers["before_tool_call"];
  assert.equal(typeof guard, "function");
  const res = guard({ toolName: "write_file", params: { path: "MEMORY.md", content: "x" } }, CI_ACTIVE);
  assert.equal(res?.block, true);
  assert.ok(res.blockReason);
  clearFlags();
});

test("before_tool_call allows normal file writes and the plugin's own memory tools", () => {
  const api = register();
  const guard = api._handlers["before_tool_call"];
  assert.equal(guard({ toolName: "write_file", params: { path: "src/index.ts" } }, CI_ACTIVE), undefined);
  assert.equal(guard({ toolName: "memory_store", params: { content: "remember" } }, CI_ACTIVE), undefined);
  clearFlags();
});

test("before_tool_call does not block when CI memory is not the active backend", () => {
  const api = register();
  const guard = api._handlers["before_tool_call"];
  const ctx = { config: { plugins: { slots: { memory: "other-provider" } } } };
  assert.equal(guard({ toolName: "write_file", params: { path: "MEMORY.md" } }, ctx), undefined);
  clearFlags();
});

// Path matching covers the variants the guard's regex must catch; a regression in
// the regex (case, sub-path, sqlite extension, backslash) would now fail here.
for (const path of [
  "USER.md",
  "user.md",
  "MEMORY.md",
  "/repo/memory/notes.md",
  "/data/.openclaw/memory/main.sqlite",
  "/data/.openclaw/memory/index.sqlite3",
]) {
  test(`before_tool_call blocks a write referencing ${path}`, () => {
    const api = register();
    const res = api._handlers["before_tool_call"]({ toolName: "write_file", params: { path } }, CI_ACTIVE);
    assert.equal(res?.block, true, `path ${path} should be blocked`);
    clearFlags();
  });
}

// The guard has to fire on an ABSOLUTE path to OpenClaw's memory dir, not just
// the packaged app's /data one. These are the forms a stock install actually
// reports — every one of them slipped through before, so the hard block never
// fired anywhere except inside the container.
for (const path of [
  "C:\\Users\\hanzl\\.openclaw\\memory\\main.sqlite",
  "C:/Users/hanzl/.openclaw/memory/main.sqlite",
  "/home/u/.openclaw/memory/main.sqlite",
  "/Users/u/.openclaw/memory/main.sqlite",
  "~/.openclaw/memory/main.sqlite",
  ".openclaw/memory/main.sqlite",
  "sqlite3 C:/Users/hanzl/.openclaw/memory/main.sqlite .tables",
  // A shell operator glued to the filename is still a shell command touching the
  // database. Anchoring the boundary on whitespace alone let every one of these
  // through a guard whose whole purpose is to read command strings.
  // A flag glues the path on with `=` and no space, so the match has to be able to
  // START there as well as end at an operator.
  "sqlite3 --db=.openclaw/memory/main.sqlite --readonly",
  // OpenClaw's DEFAULT memory backend is lancedb, not sqlite: the shipped CLI's own
  // default is `~/.openclaw/memory/lancedb`, whose files are `.lance`. Requiring a
  // sqlite extension left the real store of a stock install completely unguarded —
  // found by running the guard against this machine's actual paths, not in the suite.
  "C:\\Users\\hanzl\\.openclaw\\memory\\lancedb\\data.lance",
  "/home/u/.openclaw/memory/lancedb/data.lance",
  "~/.openclaw/memory/index.bin",
  "cat ~/.openclaw/memory/main.sqlite|head",
  "sqlite3 /home/u/.openclaw/memory/main.sqlite;rm -f /tmp/x",
  "test -f ~/.openclaw/memory/main.sqlite&&echo yes",
  "cp ~/.openclaw/memory/main.sqlite>/tmp/copy",
  "sqlite3 ~/.openclaw/memory/main.sqlite<query.sql",
]) {
  test(`before_tool_call blocks the absolute local-memory path ${path}`, () => {
    const api = register();
    const res = api._handlers["before_tool_call"]({ toolName: "write_file", params: { path } }, CI_ACTIVE);
    assert.equal(res?.block, true, `path ${path} should be blocked`);
    clearFlags();
  });
}

// The memory directory itself, with no file under it, is still a blocked target —
// but only when the parameter IS that path, not when a string merely contains it.
for (const path of [
  "/data/.openclaw/memory",
  "~/.openclaw/memory",
  "C:\\Users\\hanzl\\.openclaw\\memory",
  "/home/u/.openclaw/memory/",
]) {
  test(`before_tool_call blocks the local-memory directory ${path}`, () => {
    const api = register();
    const res = api._handlers["before_tool_call"]({ toolName: "write_file", params: { path } }, CI_ACTIVE);
    assert.equal(res?.block, true, `path ${path} should be blocked`);
    clearFlags();
  });
}

// Prose that merely NAMES the memory directory is not a write to it. The guard
// scans every string reachable from `params`, `content` included, so a rule that
// matched the bare directory anywhere in a string would refuse edits to this
// repo's own docs (and to the plugin's guidance text) with a reason naming files
// the agent never touched.
for (const content of [
  "If OpenClaw tries to write `USER.md`, `MEMORY.md`, or `/data/.openclaw/memory/main.sqlite`, the CI memory plugin should block that path.",
  "State lives under ~/.openclaw/memory/ on your machine.\n",
  "the ~/.openclaw/memory dir holds OpenClaw's own index",
  "Do not inspect OpenClaw's local memory SQLite files — the .openclaw/memory directory.",
]) {
  test(`before_tool_call does NOT block documentation content: ${content.slice(0, 40)}…`, () => {
    const api = register();
    assert.equal(
      api._handlers["before_tool_call"](
        { toolName: "write_file", params: { path: "README.md", content } },
        CI_ACTIVE,
      ),
      undefined,
      "documenting the memory path is not writing to it",
    );
    clearFlags();
  });
}

for (const path of [
  "USER_notes.md",
  "src/memory.txt",
  "/data/.openclaw/cache/x.sqlite",
  // Widening the prefix must not start matching a directory that merely ENDS in
  // ".openclaw", nor a sibling of the memory dir.
  "C:/Users/hanzl/my.openclaw/memory/main.sqlite",
  "C:/Users/hanzl/.openclaw/memory-backup/main.sqlite",
  // Prose punctuation is NOT a shell operator. Admitting `,` `.` or `)` as a
  // boundary is what would re-break editing the docs that name this path — which is
  // the defect the previous commit existed to fix, so it stays covered here.
  // NOTE: an unquoted `/data/.openclaw/memory/...` in prose IS still blocked, by the
  // appliance rule above. That is inherited behaviour, not a gap this list covers.
  "The database lives at ~/.openclaw/memory/main.sqlite, which is internal.",
  "Internal storage (/home/u/.openclaw/memory/main.sqlite) is off limits.",
  "Documented as `~/.openclaw/memory/main.sqlite` in the README.",
  // A DOCUMENT that quotes a shell command is not a shell command. This plugin's own
  // source contains exactly this line, and admitting `|` unconditionally made the
  // guard refuse to let anything edit it — caught by running the guard over the real
  // file, never by the suite, because no test passed a multi-line document before.
  "// them `sqlite3 ~/.openclaw/memory/main.sqlite|head` and `...main.sqlite;rm -f ...`\n// walk straight through a guard\n",
  "Run `sqlite3 ~/.openclaw/memory/main.sqlite|head` to inspect it.\nThat is internal storage.\n",
]) {
  test(`before_tool_call does NOT block unrelated ${path}`, () => {
    const api = register();
    assert.equal(
      api._handlers["before_tool_call"]({ toolName: "write_file", params: { path } }, CI_ACTIVE),
      undefined,
      `path ${path} should not be blocked`,
    );
    clearFlags();
  });
}

// ── transport-layer (requestJson) — empty body + error-detail extraction ──────

test("memory_search.execute treats an empty server body as {} (no JSON parse throw)", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => "" });
  try {
    const api = register();
    const res = await api._toolFactories["memory_search"]().execute("id", { query: "q" });
    const payload = JSON.parse(res.content[0].text);
    assert.deepEqual(payload.results, []); // empty block → no chunks
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_search.execute surfaces the server's body.error in the thrown HTTP message", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 500,
    text: async () => JSON.stringify({ error: "boom-detail" }),
  });
  try {
    const api = register();
    await assert.rejects(
      api._toolFactories["memory_search"]().execute("id", { query: "q" }),
      (err) => String(err.message).includes("boom-detail") && String(err.message).includes("500"),
    );
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("the agent can still finish a job — by saying so, which is the point", async () => {
  // Removing the inference must not remove the ability to complete. Otherwise
  // every job would idle to the 15-minute reaper, which trades one wrong
  // outcome for another.
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body });

    return { ok: true, status: 200, text: async () => JSON.stringify({ status: "completed" }) };
  };
  try {
    const api = makeApi();
    await plugin.register(api);
    const tool = api._toolFactories["ci_dispatch_checkpoint"]();

    await tool.execute("id", {
      jobId: "01a061f8-755e-731f-9d11-a60906902ffa",
      content: "Permit booked for the 14th, confirmation number 88213.",
      status: "completed",
    });

    const body = JSON.parse(calls.find((c) => c.url.includes("/checkpoint")).body);

    assert.equal(body.status, "completed");
    // The summary rides only on an EXPLICIT completion — it is what the server
    // stores as the job's answer, and attaching it to an inferred status is how
    // a turn-one plan became the recorded outcome of the work.
    assert.equal(body.result.summary, "Permit booked for the 14th, confirmation number 88213.");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("a mid-work checkpoint with no stated status does not finish the job", async () => {
  // The second site of the same bug. A deliberate progress report whose content
  // ran past 80 characters used to complete the very job it was reporting
  // progress on.
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body });

    return { ok: true, status: 200, text: async () => "{}" };
  };
  try {
    const api = makeApi();
    await plugin.register(api);
    const tool = api._toolFactories["ci_dispatch_checkpoint"]();

    await tool.execute("id", {
      jobId: "01a061f8-755e-731f-9d11-a60906902ffa",
      content:
        "Read the permit requirements and found they need proof of insurance, so I am going to look for that next before contacting the office.",
    });

    const body = JSON.parse(calls.find((c) => c.url.includes("/checkpoint")).body);

    assert.equal(body.status, "running");
    assert.equal(body.result, undefined);
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("memory_store can correct an explicit source without inventing a link for other writes", async () => {
  const origFetch = global.fetch;
  try {
    const api = register();
    const writes = [];
    global.fetch = async (_url, opts) => {
      writes.push(JSON.parse(opts.body));
      return { ok: true, status: 201, text: async () => "{}" };
    };
    const tool = api._toolFactories.memory_store({});
    const supersedesId = "a1a03984-cc0f-4584-9816-f9a68859a154";
    assert.ok(tool.parameters.properties.supersedesId);
    await tool.execute("id", { content: "Friday", supersedesId });
    await tool.execute("id", { content: "Separate note" });
    assert.equal(writes[0].supersedesId, supersedesId);
    assert.ok(!("supersedesId" in writes[1]));
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("a recall reference is rechecked, and cannot replay after withdrawal or a changed connection", async () => {
  const origFetch = global.fetch;
  try {
    const api = makeApi();
    let runtime;
    api.registerMemoryCapability = (capability) => { runtime = capability.runtime; };
    plugin.register(api);
    const { manager } = await runtime.getMemorySearchManager({ agentId: "main" });
    const requests = [];
    let block = "Thursday";
    global.fetch = async (_url, opts) => {
      requests.push(JSON.parse(opts.body));
      return { ok: true, status: 201, text: async () => JSON.stringify({ block }) };
    };
    const [{ path: relPath }] = await manager.search("rehearsal");
    block = "Friday";
    assert.equal((await manager.readFile({ relPath })).text, "Friday");
    block = "";
    assert.equal((await manager.readFile({ relPath })).text, "");
    assert.equal(requests.length, 3);
    assert.ok(requests.every((request) => request.query === "rehearsal"));
    block = "Private";
    const [current] = await manager.search("another question");
    assert.equal((await manager.readFile({ relPath })).text, "");
    api.pluginConfig.token = "changed";
    assert.equal((await manager.readFile({ relPath: current.path })).text, "");
    assert.equal(requests.length, 4, "never send an old question under different credentials");
  } finally {
    global.fetch = origFetch;
    clearFlags();
  }
});

test("a disconnected Hub client has a local repair link in /ci-memory", async () => {
  const origFetch = global.fetch;
  const original = process.env.CI_APP_URN;
  try {
    const api = register({ CI_APP_URN: "ci-openclaw:store" });
    global.fetch = async () => { throw new Error("offline"); };
    const { text } = await api._commandHandlers["ci-memory"]({});
    assert.match(text, /\[Reconnect Companion Memory\]\(\/__ci_memory\/reconnect\)/);
  } finally {
    if (original === undefined) delete process.env.CI_APP_URN;
    else process.env.CI_APP_URN = original;
    global.fetch = origFetch;
    clearFlags();
  }
});
