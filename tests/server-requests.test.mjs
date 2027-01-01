// The real server.cjs in front of a stand-in gateway: which requests get through, and which carry
// the gateway token. tests/request-origin.test.mjs has the rules; this checks that server.cjs
// asks them everywhere it should.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { REPO, OLLAMA_DOWN } from "./helpers/reconcile-fixture.mjs";

const TOKEN = "test-gateway-token";
const SEED = "test-app-seed";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function freePort() {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Raw, because fetch() will not send a Host or Origin of our choosing. Resolves with the head and body as text. */
function send(port, { method = "GET", target = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const lines = Object.entries({ Host: `127.0.0.1:${port}`, Connection: "close", ...headers }).map(([k, v]) => `${k}: ${v}`);
      socket.write(`${method} ${target} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    });
    let raw = "";
    socket.on("data", (chunk) => (raw += chunk));
    socket.on("end", () => resolve({ status: Number(raw.split(" ")[1]), raw }));
    socket.on("error", reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error(`no answer to ${method} ${target}`)));
  });
}

async function startServer({ config, gatewayPort = 1, hubEnv = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-openclaw-server-"));
  const data = path.join(home, ".openclaw");
  const bin = path.join(home, "bin");
  fs.mkdirSync(data);
  fs.mkdirSync(bin);
  if (config) fs.writeFileSync(path.join(data, "openclaw.json"), JSON.stringify(config));
  // `openclaw doctor` returns at once; `openclaw gateway` stays up like the real one. It notes
  // what a command of the agent would see.
  const fake = `#!/bin/sh
[ "$1" = gateway ] || exit 0
env > "$HOME/gateway.env"
"$SHELL" -c env > "$HOME/command.tmp" && mv "$HOME/command.tmp" "$HOME/command.env"
exec sleep 600
`;
  fs.writeFileSync(path.join(bin, "openclaw"), fake, { mode: 0o755 });
  const configured = Boolean(config);
  const port = await freePort();
  const child = spawn(process.execPath, ["-r", path.join(REPO, "tests/helpers/server-preload.cjs"), path.join(REPO, "server.cjs")], {
    // Only what is listed: the environment of whoever runs the tests must not decide the result.
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      OPENCLAW_DATA_DIR: data,
      SETUP_PORT: String(port),
      ...hubEnv,
      TEST_GATEWAY_PORT: String(gatewayPort),
      APP_SEED: SEED,
      OLLAMA_HOST: OLLAMA_DOWN,
      OPENAI_API_KEY: configured ? "test-provider-key" : "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  await new Promise((resolve, reject) => {
    const read = (chunk) => {
      log += chunk;
      if (log.includes("Setup server listening")) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", () => reject(new Error(`server.cjs stopped:\n${log}`)));
  });
  return {
    port,
    home,
    stop: async () => {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await gone;
      clearTimeout(timer);
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

const PAGE_LOAD = { "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none" };
const UPGRADE = { Connection: "Upgrade", Upgrade: "websocket" };

describe("server.cjs in front of the gateway", () => {
  let gateway, server;
  const reached = []; // What the stand-in gateway was sent.

  before(async () => {
    gateway = http.createServer((req, res) => {
      reached.push(req.headers);
      res.end("from the gateway");
    });
    gateway.on("upgrade", (req, socket) => {
      reached.push(req.headers);
      socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
    });
    const gatewayPort = await listen(gateway);
    server = await startServer({
      gatewayPort,
      config: {
        wizard: { lastRunAt: "2026-01-01T00:00:00.000Z" }, // Setup is done.
        gateway: { auth: { token: TOKEN } },
        agents: { defaults: { model: { primary: "ollama/test" } } },
        models: { providers: { ollama: { baseUrl: OLLAMA_DOWN, api: "ollama", models: [{ id: "test", name: "test" }] } } },
      },
    });
  });
  after(async () => {
    await server?.stop();
    gateway?.close();
  });

  /** The Authorization the gateway saw, or "nothing" when the request never got there. */
  async function gatewaySaw(request) {
    reached.length = 0;
    const answer = await send(server.port, request);
    return { ...answer, auth: reached.length ? (reached[0].authorization ?? "none") : "nothing" };
  }

  test("a browser opening the app is signed in", async () => {
    const answer = await send(server.port, { headers: PAGE_LOAD });
    assert.equal(answer.status, 302);
    assert.match(answer.raw, new RegExp(`#token=${TOKEN}`));
  });

  test("the page's own requests carry the token", async () => {
    const own = { Origin: `http://127.0.0.1:${server.port}` };
    assert.equal((await gatewaySaw({ target: "/api/x", headers: own })).auth, `Bearer ${TOKEN}`);
    assert.equal((await gatewaySaw({ headers: { ...UPGRADE, ...own } })).auth, `Bearer ${TOKEN}`);
  });

  test("a program gets through with its own credentials and never sees the token", async () => {
    const root = await gatewaySaw({});
    assert.equal(root.auth, "none");
    assert.ok(!root.raw.includes(TOKEN));
    assert.equal((await gatewaySaw({ target: "/api/x", headers: { Authorization: "Bearer mine" } })).auth, "Bearer mine");
    assert.equal((await gatewaySaw({ headers: UPGRADE })).auth, "none");
  });

  test("another site's page does not reach the gateway", async () => {
    const foreign = { Origin: "https://other.example" };
    for (const request of [
      { headers: foreign },
      { target: "/api/x", method: "POST", headers: foreign },
      { headers: { ...UPGRADE, ...foreign } },
    ]) {
      const answer = await gatewaySaw(request);
      assert.deepEqual([answer.status, answer.auth], [403, "nothing"]);
    }
  });

  test("a name this app does not answer to reaches nothing", async () => {
    const foreign = { Host: "other.example", Origin: "http://other.example" };
    for (const headers of [{ ...foreign, ...PAGE_LOAD }, { ...foreign, ...UPGRADE }]) {
      const answer = await gatewaySaw({ headers });
      assert.deepEqual([answer.status, answer.auth], [421, "nothing"]);
      assert.ok(!answer.raw.includes(TOKEN));
    }
  });

  test("the gateway has its keys, the agent's commands do not, and neither has the setup secret", async () => {
    await send(server.port, { headers: PAGE_LOAD }); // The first request starts the gateway.
    const commandEnv = path.join(server.home, "command.env");
    for (let i = 0; i < 100 && !fs.existsSync(commandEnv); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const command = fs.readFileSync(commandEnv, "utf8");
    const gatewayEnv = fs.readFileSync(path.join(server.home, "gateway.env"), "utf8");
    assert.match(gatewayEnv, /^OPENAI_API_KEY=test-provider-key$/m);
    assert.match(command, /^HOME=/m);
    assert.ok(!command.includes("test-provider-key"));
    assert.ok(!gatewayEnv.includes(SEED) && !command.includes(SEED));
  });

  test("the healthcheck still answers", async () => {
    assert.equal((await send(server.port, { target: "/__ci_health" })).status, 200);
  });
});

describe("server.cjs before setup", () => {
  let server;
  before(async () => {
    server = await startServer({ config: null });
  });
  after(() => server?.stop());

  test("the page a browser opens can start the setup terminal", async () => {
    const page = await send(server.port, { headers: PAGE_LOAD });
    assert.equal(page.status, 200);
    assert.ok(page.raw.includes(SEED));
    const own = { ...UPGRADE, Origin: `http://127.0.0.1:${server.port}` };
    assert.equal((await send(server.port, { target: `/api/terminal?token=${SEED}`, headers: own })).status, 101);
  });

  test("nothing else is given the terminal's secret", async () => {
    for (const headers of [{}, { ...PAGE_LOAD, Host: "other.example" }, { Origin: "https://other.example" }]) {
      assert.ok(!(await send(server.port, { headers })).raw.includes(SEED), JSON.stringify(headers));
    }
  });

  test("another site cannot open the terminal, even with the secret", async () => {
    const headers = { ...UPGRADE, Origin: "https://other.example" };
    assert.equal((await send(server.port, { target: `/api/terminal?token=${SEED}`, headers })).status, 403);
  });
});

test("the reconnect link reaches Hub consent despite dismissal, with the app key kept on the server", async () => {
  let request;
  const launcher = "https://hub.example/api/memory-connect/start?app=ci-openclaw%3Atest";
  const hub = http.createServer((req, res) => {
    request = { auth: req.headers.authorization, path: req.url };
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Connection", "close");
    res.end(JSON.stringify({ state: "skipped", connectedByOther: false, connectUrl: launcher }));
  });
  const port = await listen(hub);
  let server;
  try {
    server = await startServer({
      config: {
        wizard: { lastRunAt: "2026-01-01T00:00:00.000Z" },
        gateway: { auth: { token: TOKEN } },
      },
      hubEnv: {
        HUB_MCP_API_KEY: "private-hub-key",
        CI_APP_URN: "ci-openclaw:test",
        CI_HUB_URL: `http://127.0.0.1:${port}`,
      },
    });
    const response = await send(server.port, {
      target: "/__ci_memory/reconnect?next=https://untrusted.invalid",
      headers: { ...PAGE_LOAD, Cookie: "ci_memory_deferred=1" },
    });
    assert.equal(response.status, 303, response.raw);
    assert.ok(response.raw.includes(`Location: ${launcher}`));
    assert.doesNotMatch(response.raw, /private-hub-key|test-gateway-token|untrusted/);
    assert.equal(request.auth, "Bearer private-hub-key");
    assert.match(request.path, /^\/api\/memory-connect\/apps\/ci-openclaw%3Atest\/state\?/);
  } finally {
    await server?.stop();
    hub.close();
  }
});
