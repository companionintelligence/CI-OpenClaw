/**
 * Who sent a request to the setup server: the wrapper's own page, another site's page, or a
 * program. server.cjs adds the gateway token only for the first.
 *
 * The setup server has no login of its own. Behind the Hub the Hub's login stands in front of it,
 * but the published port on this computer reaches it directly. It used to add the gateway token to
 * every request and rewrite Origin to the gateway's own, which switched off OpenClaw's own check
 * for other sites. So any page open in a browser on this computer could act on the agent.
 *
 * Pure, like proxy-headers.cjs: no side effects on require, so tests/request-origin.test.mjs can
 * cover it. server.cjs cannot be required from a test.
 *
 * A program that copies a browser's headers still passes as the page. Nothing in a request can
 * tell the two apart. What this stops is other sites, and programs that never asked for the token.
 */

/** Names the Hub works out for the app's routes, and names the person adds themselves. */
const ALLOWED_HOSTS_ENV_KEYS = ["HUB_GATEWAY_ALLOWED_HOSTS", "CI_OPENCLAW_ALLOWED_HOSTS"];

/** The app's own addresses, as the Hub sets them. Each is a URL or a bare `host[:port]`. */
const OWN_ADDRESS_ENV_KEYS = ["APP_PUBLIC_URL", "APP_URL", "APP_DOMAIN", "APP_LOCAL_DOMAIN"];

/** A DNS name, or one after a dot, which stands for every name under it. */
const HOST_ENTRY = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** First value of a header that proxies may have appended to. */
function firstValue(header) {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === "string" ? value.split(",")[0].trim().toLowerCase() : "";
}

/** `host[:port]` parsed under `protocol`, so a default port written out equals none. Null if it is not one. */
function parseAuthority(authority, protocol = "http:") {
  // Only a host and port: a path, credentials or a space would let new URL() pick another host.
  if (!authority || /[\s/\\?#@]/.test(authority)) return null;
  try {
    return new URL(`${protocol}//${authority}`);
  } catch {
    return null;
  }
}

/** The authority of a URL or a bare `host[:port]`, or "" when it is neither. */
function authorityOf(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return "";
  if (!text.includes("://")) return parseAuthority(text) ? text : "";
  try {
    return new URL(text).host;
  } catch {
    return "";
  }
}

/**
 * What the environment says about the names this app is opened under.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {{names: Set<string>, suffixes: string[], ownAuthorities: string[], invalid: string[]}}
 */
function readAppNames(env) {
  const names = new Set();
  const suffixes = [];
  const invalid = [];
  for (const key of ALLOWED_HOSTS_ENV_KEYS) {
    for (const entry of String(env[key] || "").toLowerCase().split(/[\s,]+/).filter(Boolean)) {
      if (!HOST_ENTRY.test(entry)) invalid.push(entry);
      else if (entry.startsWith(".")) suffixes.push(entry);
      else names.add(entry);
    }
  }
  const ownAuthorities = OWN_ADDRESS_ENV_KEYS.map((key) => authorityOf(env[key])).filter(Boolean);
  for (const authority of ownAuthorities) {
    const parsed = parseAuthority(authority);
    if (parsed) names.add(parsed.hostname);
  }
  return { names, suffixes, ownAuthorities, invalid };
}

/**
 * Whether the setup server answers to this Host header.
 *
 * A page on any site can point its own name at this computer (DNS rebinding). The browser then
 * takes the setup server for that site and lets the page read the answers, token included. Only
 * the Host gives it away. The rules are the ones Companion Memory's gateway uses: an IP address, a
 * localhost name and a name with no dot always pass, because no other site can own one. They
 * cover the open port, the Hub's `*.localhost` route, and other containers (`http://ci-openclaw:18789`).
 * Any other name has to come from the environment (see readAppNames).
 */
function isAllowedHost(hostHeader, { names, suffixes }) {
  const parsed = parseAuthority(firstValue(hostHeader));
  if (!parsed) return false;
  const host = parsed.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^[a-z0-9_-]+$/.test(host)) return true;
  return names.has(host) || suffixes.some((suffix) => host.endsWith(suffix));
}

/**
 * Whether an Origin header names this app. Behind the Hub's tunnel the Host is the internal
 * `*.localhost` name and the browser's own arrives as X-Forwarded-Host, so either counts, as do the
 * app's addresses from the environment. The port counts too: a page on another port of this
 * computer is another app.
 */
function isOwnOrigin(origin, headers, ownAuthorities) {
  let from;
  try {
    from = new URL(origin);
  } catch {
    return false; // "null": a sandboxed frame, or a redirect across sites.
  }
  if (from.protocol !== "http:" && from.protocol !== "https:") return false;
  return [firstValue(headers.host), firstValue(headers["x-forwarded-host"]), ...ownAuthorities].some(
    (authority) => parseAuthority(authority, from.protocol)?.host === from.host,
  );
}

/**
 * Whether a browser is opening a page, rather than a script or another page fetching something.
 * Browsers leave Sec-Fetch-* out on plain http to anything but localhost, so an address like
 * `http://192.168.1.20:18789` is told by its Accept header.
 */
function isPageLoad(req) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const dest = firstValue(req.headers["sec-fetch-dest"]);
  return dest ? dest === "document" : String(req.headers.accept || "").includes("text/html");
}

/**
 * Who sent the request:
 *
 * - "page": the wrapper's own page, or a browser opening it. A link from another site counts
 *   (Memory's "Chat in OpenClaw" is one): that site cannot read what the new page shows.
 * - "other-site": a page of another site or another app. Refused.
 * - "program": no browser headers at all. The Hub's wake, a linked app, curl. It goes through with
 *   whatever credentials it brought, and OpenClaw decides.
 *
 * @param {{method?: string, headers: Record<string, string|string[]|undefined>}} req
 * @param {{ownAuthorities: string[]}} appNames
 * @returns {"page"|"other-site"|"program"}
 */
function requestSource(req, { ownAuthorities }) {
  // Browsers send no Origin when they open a page with GET, so one from elsewhere is always a script.
  const origin = req.headers.origin;
  if (origin !== undefined) return isOwnOrigin(origin, req.headers, ownAuthorities) ? "page" : "other-site";
  if (!req.headers.upgrade && isPageLoad(req)) return "page";
  const site = firstValue(req.headers["sec-fetch-site"]);
  if (!site) return "program";
  // "none" is the person's own doing: a typed address, a bookmark.
  return site === "same-origin" || site === "none" ? "page" : "other-site";
}

module.exports = { readAppNames, isAllowedHost, isPageLoad, requestSource };
