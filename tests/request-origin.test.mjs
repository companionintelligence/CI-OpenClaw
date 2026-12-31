// Who may talk to the setup server, and who gets the gateway token. The setup server has no login
// of its own, so on this computer's open port these rules are the only thing between another
// site's page and the agent.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { readAppNames, isAllowedHost, isPageLoad, requestSource } = require("../request-origin.cjs");

const NO_NAMES = readAppNames({});
const get = (headers) => ({ method: "GET", headers });
const source = (headers, env = {}, method = "GET") => requestSource({ method, headers }, readAppNames(env));

describe("isAllowedHost", () => {
  for (const host of [
    "127.0.0.1:18789", // the healthcheck, and the Hub's "Open" on this computer
    "192.168.1.20:18789", // the same port from another device
    "[::1]:18789",
    "localhost:18789",
    "LOCALHOST",
    "ci-openclaw.ci.localhost", // the Hub's own route, tunnel included
    "ci-openclaw:18789", // the Hub's wake and linked apps, over the container network
    "homeserver:18789",
  ]) {
    test(`answers to ${host} with nothing configured`, () => assert.equal(isAllowedHost(host, NO_NAMES), true));
  }

  for (const host of [
    undefined,
    "",
    "other.example",
    "other.example:18789",
    "localhost.other.example",
    "127.0.0.1.other.example",
    "other.example/@localhost",
    "localhost other.example",
    "user@localhost",
  ]) {
    test(`turns away ${JSON.stringify(host)}`, () => assert.equal(isAllowedHost(host, NO_NAMES), false));
  }

  test("answers to the names the Hub works out, and to every name under one with a leading dot", () => {
    const names = readAppNames({ HUB_GATEWAY_ALLOWED_HOSTS: "claw.tail1234.ts.net, .home.lan" });
    assert.equal(isAllowedHost("claw.tail1234.ts.net", names), true);
    assert.equal(isAllowedHost("claw.tail1234.ts.net.", names), true, "the same name with its final dot");
    assert.equal(isAllowedHost("ci-openclaw.home.lan:443", names), true);
    assert.equal(isAllowedHost("other.tail1234.ts.net", names), false);
    assert.equal(isAllowedHost("evilhome.lan", names), false);
  });

  test("answers to names the person adds, for a container run without the Hub", () => {
    const names = readAppNames({ CI_OPENCLAW_ALLOWED_HOSTS: "claw.example.org" });
    assert.equal(isAllowedHost("claw.example.org", names), true);
  });

  test("answers to the app's own address, whether the Hub gives it as a URL or a name", () => {
    const names = readAppNames({ APP_PUBLIC_URL: "https://claw.example.org/", APP_DOMAIN: "claw.example.net:8443" });
    assert.equal(isAllowedHost("claw.example.org", names), true);
    assert.equal(isAllowedHost("claw.example.net:8443", names), true);
  });

  test("an entry that is not a host name allows nothing and is reported", () => {
    const names = readAppNames({ CI_OPENCLAW_ALLOWED_HOSTS: "* https://claw.example.org . ok.example" });
    assert.deepEqual(names.invalid, ["*", "https://claw.example.org", "."]);
    assert.equal(isAllowedHost("other.example", names), false);
    assert.equal(isAllowedHost("ok.example", names), true);
  });
});

describe("requestSource: the wrapper's own page", () => {
  test("a browser opening the app", () => {
    assert.equal(source({ host: "localhost:18789", "sec-fetch-dest": "document", "sec-fetch-site": "none" }), "page");
  });
  test("a link from another site, like Memory's \"Chat in OpenClaw\"", () => {
    assert.equal(source({ host: "localhost:18789", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" }), "page");
  });
  test("a browser on plain http, which sends no Sec-Fetch headers", () => {
    assert.equal(source({ host: "192.168.1.20:18789", accept: "text/html,application/xhtml+xml" }), "page");
  });
  test("a script of the page", () => {
    assert.equal(source({ host: "localhost:18789", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" }), "page");
    assert.equal(source({ host: "192.168.1.20:18789", origin: "http://192.168.1.20:18789" }, {}, "POST"), "page");
  });
  test("behind the tunnel, where the browser's name is only in X-Forwarded-Host", () => {
    const headers = { host: "ci-openclaw.ci.localhost", "x-forwarded-host": "claw.example.org, inner", origin: "https://claw.example.org" };
    assert.equal(source(headers, {}, "POST"), "page");
  });
  test("a proxy that keeps no trace of the browser's name, when the environment has it", () => {
    const headers = { host: "ci-openclaw:18789", origin: "https://claw.example.org" };
    assert.equal(source(headers, { APP_PUBLIC_URL: "https://claw.example.org" }, "POST"), "page");
    assert.equal(source(headers, {}, "POST"), "other-site");
  });
  test("a default port written out is the same address", () => {
    assert.equal(source({ host: "claw.example.org:443", origin: "https://claw.example.org" }, {}, "POST"), "page");
  });
  test("its WebSocket", () => {
    assert.equal(source({ host: "localhost:18789", upgrade: "websocket", origin: "http://localhost:18789" }), "page");
  });
});

describe("requestSource: another site's page", () => {
  for (const [what, headers] of [
    ["another site", { origin: "https://other.example" }],
    ["another app on this computer", { origin: "http://localhost:8123" }],
    ["a sandboxed frame", { origin: "null" }],
    ["a browser extension", { origin: "chrome-extension://abcdef" }],
    ["a script that asks for HTML", { origin: "https://other.example", accept: "text/html" }],
    ["an image or script tag", { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" }],
    ["a frame", { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe", accept: "text/html" }],
    ["another app on a sibling name", { "sec-fetch-site": "same-site", "sec-fetch-dest": "script" }],
  ]) {
    test(what, () => assert.equal(source({ host: "localhost:18789", ...headers }), "other-site"));
  }
  test("a form it submits", () => {
    const headers = { host: "localhost:18789", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site", accept: "text/html" };
    assert.equal(source(headers, {}, "POST"), "other-site");
  });
  test("its WebSocket", () => {
    assert.equal(source({ host: "localhost:18789", upgrade: "websocket", origin: "https://other.example" }), "other-site");
  });
});

describe("requestSource: a program", () => {
  test("no browser headers at all: curl, the Hub's wake, a linked app", () => {
    assert.equal(source({ host: "ci-openclaw:18789", accept: "*/*" }), "program");
    assert.equal(source({ host: "ci-openclaw:18789", authorization: "Bearer x" }, {}, "POST"), "program");
  });
  test("a WebSocket with no Origin, whatever it accepts", () => {
    assert.equal(source({ host: "localhost:18789", upgrade: "websocket", accept: "text/html" }), "program");
  });
});

describe("isPageLoad", () => {
  test("only a browser opening a page", () => {
    assert.equal(isPageLoad(get({ "sec-fetch-dest": "document" })), true);
    assert.equal(isPageLoad(get({ accept: "text/html" })), true);
    assert.equal(isPageLoad(get({ "sec-fetch-dest": "empty", accept: "text/html" })), false);
    assert.equal(isPageLoad(get({ accept: "*/*" })), false);
    assert.equal(isPageLoad({ method: "POST", headers: { accept: "text/html" } }), false);
  });
});
