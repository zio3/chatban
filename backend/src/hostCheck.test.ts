import assert from "node:assert/strict";
import http from "node:http";
import test, { after, before } from "node:test";
import { allowedHostnames, hostnameOf, isAllowedHost } from "./origin.js";

/** 許可していないホスト名での要求を、REST・MCP・Socket.IO・画面のどこでも断ることの番人。
 *
 * 判定は純粋関数だが、**配線が入口ごとに分かれている** (Socket.IO は express を通らない) ので、
 * 関数だけ見ていると片方の付け忘れに気づけない。実HTTPで全部の入口を叩く。 */

process.env.AUTO_ARCHIVE = "0";
process.env.PORT = "0";
process.env.CHATBAN_ALLOWED_ORIGINS = "http://localhost:5173,https://board.example:8443";
process.env.CHATBAN_ALLOWED_HOSTS = "agent.example, https://not-a-hostname.example/";

const { server } = await import("./index.js");
let port = 0;

before(async () => {
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as { port: number }).port;
});
after(() => {
  server.close();
  server.closeAllConnections();
});

// fetch は Host を差し替えられないので http.request で送る
function call(host: string, path: string, opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { ...opts.headers, Host: host }, agent: false },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      }
    );
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode!, body: "" });
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const entrances: [name: string, ok: number, send: (host: string) => ReturnType<typeof call>][] = [
  ["REST (読み取り)", 200, (h) => call(h, "/api/board")],
  ["REST (書き込み)", 200, (h) => call(h, "/api/projects/1/activate", { method: "POST" })],
  [
    "MCP",
    200,
    (h) =>
      call(h, "/mcp/1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
  ],
  ["Socket.IO (polling)", 200, (h) => call(h, "/socket.io/?EIO=4&transport=polling")],
  [
    "Socket.IO (WebSocket)",
    101,
    (h) =>
      call(h, "/socket.io/?EIO=4&transport=websocket", {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": Buffer.alloc(16).toString("base64"),
        },
      }),
  ],
];

for (const [name, ok, send] of entrances) {
  // engine.io は WebSocket の接続開始を断るとき 403 ではなく 400 を返す (polling は 403)
  const denied = ok === 101 ? 400 : 403;
  test(`${name}: 知らないホスト名は断る`, async () => {
    for (const host of ["unknown.example", `unknown.example:${port}`, "localhost.unknown.example"]) {
      assert.equal((await send(host)).status, denied, host);
    }
  });

  test(`${name}: 手元の名前・許可済みOriginの名前・設定で足した名前は通る`, async () => {
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "board.example", "agent.example:9999"]) {
      assert.equal((await send(host)).status, ok, host);
    }
  });
}

test("path の書き方で判定を避けられない (全 path に掛ける)", async () => {
  for (const path of ["/", "/API/board", "//api/board"]) {
    assert.equal((await call("unknown.example", path)).status, 403, path);
  }
});

test("hostnameOf: ポート・大文字・末尾のドットを揃え、読めないものは null", () => {
  assert.equal(hostnameOf("LocalHost:8787"), "localhost");
  assert.equal(hostnameOf("board.example."), "board.example");
  assert.equal(hostnameOf("[::1]:8787"), "[::1]");
  for (const bad of [undefined, null, "", "https://board.example", "*.example", ".example", "a@localhost", "localhost:80:90"]) {
    assert.equal(hostnameOf(bad), null, String(bad));
  }
});

test("Host が無い要求は断る / 設定が空でも手元の名前は残る", () => {
  const allowed = allowedHostnames([]);
  assert.equal(isAllowedHost(undefined, allowed), false);
  assert.equal(isAllowedHost("localhost:8787", allowed), true);
  assert.deepEqual([...allowed].sort(), ["127.0.0.1", "[::1]", "localhost"]);
});
