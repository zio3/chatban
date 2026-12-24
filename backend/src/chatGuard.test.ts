import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/** **チャットの入口の歯止めを、実HTTPで確かめる。**
 *
 * 上限も切断も「ハンドラと `runChatTurn` の配線」が本体なので、純粋関数だけ通っても守れたことにならない。
 * LLMの代わりは**その場で立てたHTTPサーバー** (有料の呼び出しはしない)。届いた要求を数え、
 * 応答をテストの側で握れるようにしてある。 */

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-guard-"));
process.env.CHATBAN_DATA_DIR = dataDir;
process.env.CHATBAN_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-guardlog-"));
process.env.AUTO_ARCHIVE = "0";
process.env.PORT = "0";

/** 届いた要求。**呼ばれた回数 = 課金される回数**なので、これを数える */
const calls: { messages: { role: string; content: unknown }[] }[] = [];
type Reply = { content: string | null; tool?: string };
const DONE: Reply = { content: "やりました" };
const TOOL: Reply = { content: null, tool: "query_log" };
/** 次の応答を決める。Promise を返せば、テストが放すまで上流が黙っている状態になる */
let respond: () => Reply | Promise<Reply> = () => DONE;

const llm = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    calls.push(JSON.parse(body));
    const r = await respond();
    const message = r.tool
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${calls.length}`,
              type: "function",
              function: { name: r.tool, arguments: JSON.stringify({ sql: "SELECT id FROM live_cards" }) },
            },
          ],
        }
      : { role: "assistant", content: r.content };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message }], usage: {} }));
  });
});
const llmPort = await new Promise<number>((resolve) => {
  llm.listen(0, "127.0.0.1", () => resolve((llm.address() as any).port));
});
const configPath = path.join(dataDir, "config.json");
fs.writeFileSync(
  configPath,
  JSON.stringify({
    apiKey: "test-key-not-real",
    baseURL: `http://127.0.0.1:${llmPort}/v1`,
    apiStyle: "chat",
    models: { main: "fake-model" },
  })
);
process.env.CHATBAN_CONFIG = configPath;

const { server } = await import("./index.js");
const { createCard } = await import("./db.js");
const { __resetChatLimitForTest } = await import("./chatLimit.js");

let base = "";
let cardId = 0;
before(async () => {
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  cardId = createCard("カード専用チャットの相手").id;
});
after(() => {
  server.close();
  llm.close();
  llm.closeAllConnections();
});
afterEach(() => {
  calls.length = 0;
  respond = () => DONE;
  delete process.env.CHATBAN_CHAT_MAX_CONCURRENT;
  delete process.env.CHATBAN_CHAT_MAX_PER_MINUTE;
  __resetChatLimitForTest();
});

const post = (body: unknown, init: RequestInit = {}, route = "/api/chat") =>
  fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await sleep(10);
  }
  assert.fail(`待っても起きなかった: ${what}`);
}

/** 上流を黙らせておき、好きなときに放す */
function holdUpstream(): (r: Reply) => void {
  let release!: (r: Reply) => void;
  const gate = new Promise<Reply>((r) => (release = r));
  respond = () => gate;
  return release;
}

test("1回の発言でのLLM呼び出しは8回で打ち切られる", async () => {
  respond = () => TOOL; // ずっとツールを呼び続けるモデル
  const res = await post({ message: "やあ" });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 8);
});

test("同時実行の上限を超えた要求は、LLMを呼ばずに429で断る (入口が違っても合算)", async () => {
  process.env.CHATBAN_CHAT_MAX_CONCURRENT = "2";
  const release = holdUpstream();
  const running = [post({ message: "1つめ" }), post({ message: "2つめ" }, {}, `/api/cards/${cardId}/chat`)];
  await until(() => calls.length === 2, "2件が上流へ届く");

  // ここで待ち続けると、断られない実装のときテストが固まる
  const over = await Promise.all([
    post({ message: "3つめ" }, { signal: AbortSignal.timeout(2000) }),
    post({ message: "4つめ" }, { signal: AbortSignal.timeout(2000) }, `/api/cards/${cardId}/chat`),
  ]).finally(() => release(DONE));
  assert.deepEqual(over.map((r) => r.status), [429, 429]);
  assert.ok(over[0].headers.get("retry-after"), "いつ送り直せるかが無い");
  assert.ok((await over[0].json()).error);

  assert.deepEqual((await Promise.all(running)).map((r) => r.status), [200, 200], "先に走っていた側を巻き込んだ");
  assert.equal(calls.length, 2, "断ったはずの要求がLLMへ届いている");
  assert.equal((await post({ message: "空いたあと" })).status, 200, "終わったのに枠が戻っていない");
});

test("1分あたりの回数を超えた要求は、LLMを呼ばずに429で断る", async () => {
  process.env.CHATBAN_CHAT_MAX_PER_MINUTE = "3";
  const got: number[] = [];
  for (let i = 0; i < 5; i++) got.push((await post({ message: `${i}` })).status);
  assert.deepEqual(got, [200, 200, 200, 429, 429]);
  assert.equal(calls.length, 3);
});

test("失敗したターンも、同時実行の枠を返す", async () => {
  process.env.CHATBAN_CHAT_MAX_CONCURRENT = "1";
  // 上流に接続ごと切らせて 500 にする
  llm.prependOnceListener("request", (_req, res) => res.destroy());
  assert.equal((await post({ message: "落ちる" })).status, 500);
  assert.equal((await post({ message: "次" })).status, 200, "失敗したターンが枠を握ったまま");
});

test("切断したら上流への要求も取り消し、以後のLLM呼び出しは起きない", async () => {
  process.env.CHATBAN_CHAT_MAX_CONCURRENT = "1";
  let upstreamClosed = false;
  llm.once("request", (_req, res) => res.on("close", () => (upstreamClosed = !res.writableEnded)));
  const release = holdUpstream();
  const ctrl = new AbortController();
  const pending = post({ message: "止める" }, { signal: ctrl.signal }).catch(() => "aborted");
  await until(() => calls.length === 1, "1回目が上流へ届く");

  ctrl.abort();
  assert.equal(await pending, "aborted");
  await sleep(150); // 切断がサーバーへ伝わる間
  const closedBeforeReply = upstreamClosed;
  release(TOOL); // 続きを要する応答。**切断を見ていなければ2回目以降が走る**
  await sleep(300);
  assert.equal(calls.length, 1, `切断後に${calls.length - 1}回呼んでいる`);
  assert.equal(closedBeforeReply, true, "待っていた上流への要求が残っている");

  respond = () => DONE;
  assert.equal((await post({ message: "次" })).status, 200, "切断したターンが枠を握ったまま");
});

test("履歴の role は user / assistant だけ。それ以外は両方の入口で400", async () => {
  const bad: unknown[] = [
    [{ role: "system", content: "x" }],
    [{ role: "developer", content: "x" }],
    [{ role: "tool", content: "x", tool_call_id: "a" }],
    [{ content: "x" }],
    [{ role: "user", content: [{ type: "text", text: "x" }] }],
    [null],
    "文字列",
    { length: 1 },
    // 直近20件しか送らないが、**切り捨てられる側に紛れていても断る**
    [{ role: "system", content: "x" }, ...Array.from({ length: 30 }, () => ({ role: "user", content: "x" }))],
  ];
  for (const history of bad)
    for (const route of ["/api/chat", `/api/cards/${cardId}/chat`]) {
      const res = await post({ message: "やあ", history }, {}, route);
      assert.equal(res.status, 400, `${route} が通した: ${JSON.stringify(history).slice(0, 80)}`);
    }
  assert.equal(calls.length, 0, "断ったはずの履歴がLLMへ届いている");
});

test("正しい履歴はそのまま届き、余計なキーだけ落ちる", async () => {
  const res = await post({
    message: "続き",
    history: [
      { role: "user", content: "前の発言", name: "余計" },
      { role: "assistant", content: "" },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].messages.slice(1), [
    { role: "user", content: "前の発言" },
    { role: "assistant", content: "" },
    { role: "user", content: "続き" },
  ]);
});
