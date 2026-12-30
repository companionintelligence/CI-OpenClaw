// The agent's commands run without the app's keys in their environment, and otherwise as before.
// Runs the real agent-shell/bash, the way OpenClaw does: [SHELL, "-c", command].

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { REPO } from "./helpers/reconcile-fixture.mjs";

const require = createRequire(import.meta.url);
const { AGENT_SHELL, withAgentShell } = require("../agent-shell.cjs");

const KEYS = {
  CI_SERVER_TOKEN: "memory",
  HUB_API_KEY: "hub",
  HUB_MCP_API_KEY: "hub-mcp",
  HUB_WAKE_SECRET: "wake",
  HUB_APP_KEY: "app",
  CI_HUB_FORWARD_AUTH_SECRET: "forward",
  OPENCLAW_GATEWAY_TOKEN: "gateway",
  CI_CLOUD_OPENAI_API_KEY: "cloud-openai",
  CI_CLOUD_GITHUB_COPILOT_API_KEY: "cloud-copilot",
  OPENAI_API_KEY: "openai",
  ANTHROPIC_API_KEY: "anthropic with = and ' and * in it",
  GOOGLE_API_KEY: "google",
  COPILOT_GITHUB_TOKEN: "copilot",
};
const OTHERS = {
  PATH: process.env.PATH,
  HOME: "/tmp",
  CI_SERVER_URL: "http://memory",
  HUB_URL: "http://hub",
  HUB_MCP_URL: "http://hub/api/mcp",
  HUB_MCP_ENABLED: "true",
  CI_CLOUD_OPENAI_MODEL: "gpt",
  OPENAI_API_BASE: "http://pool/v1",
  DEFAULT_MODEL: "auto",
  GITHUB_TOKEN: "the person's own",
  NOTION_API_KEY: "for the notion skill",
};

/** What OpenClaw does for one command: the gateway's environment, plus what the call adds. */
function run(command, { env = { ...KEYS, ...OTHERS }, extra = {}, args = [] } = {}) {
  const gateway = withAgentShell(env);
  const { SHELL: shell, ...inherited } = gateway;
  return spawnSync(shell, ["-c", command, ...args], { env: { ...inherited, ...extra }, encoding: "utf8" });
}

/** The variables a command sees, without the ones bash adds itself. */
function envSeen(options) {
  const { stdout } = run("env -0", options);
  const seen = Object.fromEntries(stdout.split("\0").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  for (const name of ["PWD", "SHLVL", "_", "OLDPWD"]) delete seen[name];
  return seen;
}

describe("the agent's shell", () => {
  test("commands see none of the app's keys and everything else", () => {
    assert.deepEqual(envSeen(), OTHERS);
  });

  test("a key given to one command, or by a skill's settings, still arrives", () => {
    assert.equal(envSeen({ extra: { OPENAI_API_KEY: "for this command" } }).OPENAI_API_KEY, "for this command");
  });

  test("CI_AGENT_SHELL_KEEP leaves the keys it names", () => {
    const seen = envSeen({ env: { ...KEYS, ...OTHERS, CI_AGENT_SHELL_KEEP: "OPENAI_API_KEY, GOOGLE_API_KEY" } });
    assert.equal(seen.OPENAI_API_KEY, "openai");
    assert.equal(seen.GOOGLE_API_KEY, "google");
    assert.equal(seen.CI_SERVER_TOKEN, undefined);
  });

  test("the command, its arguments, output and exit code pass through unchanged", () => {
    const result = run('printf "%s|" "$0" "$@" "a  b" "*"; echo err >&2; exit 7', { args: ["zero", "one  two", "*", "three\nfour"] });
    assert.equal(result.stdout, "zero|one  two|*|three\nfour|a  b|*|");
    assert.equal(result.stderr, "err\n");
    assert.equal(result.status, 7);
  });

  test("no trace of the hiding is left for the command", () => {
    const { stdout } = run('echo "[${CI_AGENT_SHELL_HIDE-unset}] [${__line-unset}] [$-]"; set -- a b; echo "$IFS" | wc -c');
    assert.match(stdout, /^\[unset\] \[unset\] \[[^f]*\]\n4\n$/, "no leftover variables, no `set -f`, the usual IFS");
  });

  test("a program that starts $SHELL again gets bash itself", () => {
    const env = withAgentShell(OTHERS);
    assert.equal(execFileSync(env.SHELL, ["-c", "echo $SHELL"], { env, encoding: "utf8" }), "/bin/bash\n");
  });

  test("works with nothing to hide", () => {
    assert.deepEqual(envSeen({ env: OTHERS }), OTHERS);
  });
});

describe("withAgentShell", () => {
  test("the gateway keeps every key", () => {
    const env = withAgentShell(KEYS);
    for (const [name, value] of Object.entries(KEYS)) assert.equal(env[name], value);
  });

  test("the shell is in the image, executable, and called bash", () => {
    assert.equal(path.basename(AGENT_SHELL), "bash", "OpenClaw picks its shell features by this name");
    assert.ok(fs.statSync(AGENT_SHELL).mode & 0o100);
    const dockerfile = fs.readFileSync(path.join(REPO, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^COPY .*agent-shell\/bash \/app\/agent-shell\/bash$/m);
    assert.match(dockerfile, /^RUN sudo chmod \+x .*\/app\/agent-shell\/bash/m);
  });
});
