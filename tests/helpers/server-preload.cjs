// Lets tests/server-requests.test.mjs run the real server.cjs outside its image. Loaded with
// `node -r`. It stands in for the two modules server.cjs requires by their path in the image, and
// sends the gateway's fixed port (18790, which a real OpenClaw on this computer may hold) to the
// test's own gateway.
const Module = require("node:module");
const http = require("node:http");
const net = require("node:net");

const GATEWAY_PORT = 18790;
const testPort = Number(process.env.TEST_GATEWAY_PORT);

class TerminalServer {
  on() {}
  // The setup terminal opened. No test needs a terminal behind it.
  handleUpgrade(_req, socket) {
    socket.end("HTTP/1.1 101 Switching Protocols\r\nX-Test: terminal\r\n\r\n");
  }
}
const STUBS = {
  "/app/node_modules/node-pty": { spawn: () => { throw new Error("no terminal in tests"); } },
  "/app/node_modules/ws": { Server: TerminalServer, OPEN: 1 },
};

const load = Module._load;
Module._load = function (request, ...rest) {
  return Object.hasOwn(STUBS, request) ? STUBS[request] : load.call(this, request, ...rest);
};

const request = http.request;
http.request = (options, ...rest) =>
  request(options?.port === GATEWAY_PORT ? { ...options, port: testPort } : options, ...rest);
const connect = net.connect;
net.connect = (port, ...rest) => connect(port === GATEWAY_PORT ? testPort : port, ...rest);
