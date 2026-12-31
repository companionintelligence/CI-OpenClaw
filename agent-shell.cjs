/**
 * Keeps the app's keys out of the commands the agent runs.
 *
 * OpenClaw starts each command with a copy of the gateway's environment, and has no setting to
 * leave variables out. The gateway needs the keys there: openclaw.json refers to the Hub and Memory
 * ones as ${NAME}, plugins read them, and providers look for their own. So a command that prints
 * its environment, a package's install script or a crash report could carry every key the app has.
 *
 * OpenClaw does run commands in the shell that SHELL names. agent-shell/bash is that shell: it
 * drops the variables listed here and starts the real bash.
 *
 * This keeps keys from leaking by accident. It is not a wall. Commands run as the same user as the
 * gateway, so one that goes looking can still read openclaw.json and .env in the data directory.
 *
 * Pure, so tests/agent-shell.test.mjs can cover it.
 */

const path = require("path");
const { PROVIDER_KEY_ENV_KEYS } = require("./config-reconcile.cjs");

const AGENT_SHELL = path.join(__dirname, "agent-shell", "bash");

/** Every secret the Hub, Memory and the wrapper hand this app, whatever the Hub adds later. */
const APP_SECRET = /^(HUB|CI_HUB|CI_CLOUD|CI_SERVER|OPENCLAW_GATEWAY|CLAWDBOT_GATEWAY)_(.*_)?(KEY|TOKEN|SECRET|PASSWORD)$/;

/** Provider keys that do not count as finished setup, so config-reconcile.cjs does not list them. */
const MORE_PROVIDER_KEYS = ["GOOGLE_API_KEY", "ANTHROPIC_OAUTH_TOKEN"];

/** Names of keys the agent's commands should see after all, set by the person. */
const KEEP_ENV_KEY = "CI_AGENT_SHELL_KEEP";

/**
 * The gateway's environment, with the agent's commands set to run without the keys in it.
 *
 * Other secrets, like a GITHUB_TOKEN or NOTION_API_KEY the person added, stay visible: nothing but
 * the agent's commands would use them. CI_AGENT_SHELL_KEEP names keys to leave visible as well.
 *
 * @param {Record<string, string|undefined>} env
 */
function withAgentShell(env) {
  const keep = new Set(String(env[KEEP_ENV_KEY] || "").split(/[\s,]+/));
  const hide = Object.entries(env).filter(
    ([name, value]) =>
      value &&
      // The list has one line per key. Keys are single-line; .env cannot hold any other kind.
      !value.includes("\n") &&
      !keep.has(name) &&
      (APP_SECRET.test(name) || PROVIDER_KEY_ENV_KEYS.includes(name) || MORE_PROVIDER_KEYS.includes(name)),
  );
  return {
    ...env,
    SHELL: AGENT_SHELL,
    CI_AGENT_SHELL_HIDE: hide.map(([name, value]) => `${name}=${value}`).join("\n"),
  };
}

module.exports = { AGENT_SHELL, withAgentShell };
