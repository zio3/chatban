import assert from "node:assert/strict";
import test, { before } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/** #285: **MCP に見せる契約が「知らない引数は受け付けない」のままであることを固定する。**
 *
 * zod 3 の頃は、素の形を SDK に渡すだけで `additionalProperties: false` が付いていた。
 * zod 4 に上げたら**何も落ちないまま付かなくなった** (上げる前後の契約を並べて見つけた)。
 * 付かないと、綴りを間違えた引数が**エラーにならず黙って捨てられる**。
 * 型もテストも通るので、ライブラリを上げたときにまた静かに外れる。だから実物を読んで見張る。 */

process.env.CHATBAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-mcpstrict-"));
process.env.AUTO_ARCHIVE = "0";
process.env.CHATBAN_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-logs-"));

const { ensureInitialProject } = await import("./store.js");
ensureInitialProject();

const { buildMcpServer } = await import("./mcp.js");

let client: Client;
let handled = 0;

before(async () => {
  const server = buildMcpServer(
    () => {},
    () => {
      handled++;
    }
  );
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(s), client.connect(c)]);
});

test("どのツールも、引数の一番外側は知らないキーを受け付けない契約になっている", async () => {
  const tools = (await client.listTools()).tools;
  assert.ok(tools.length >= 8, `ツールが読めていない (${tools.length}件)`);
  const loose = tools.filter((t) => (t.inputSchema as any).additionalProperties !== false).map((t) => t.name);
  assert.deepEqual(loose, [], "additionalProperties: false が付いていないツールがある");
});

test("知らない引数を付けた呼び出しは、ハンドラに届く前に断られる (黙って捨てない)", async () => {
  handled = 0;
  const r = (await client.callTool({
    name: "query_log",
    arguments: { sql: "SELECT id FROM live_cards LIMIT 1", zzz: 1 },
  })) as { isError?: boolean; content?: { text?: string }[] };
  assert.equal(r.isError, true, "知らない引数が通ってしまった");
  assert.match(r.content?.[0]?.text ?? "", /zzz/, "どの引数が余計かが分からない");
  assert.equal(handled, 0, "断ったはずの呼び出しがハンドラまで届いている");
});

test("契約どおりの呼び出しは通る (締めすぎていない)", async () => {
  handled = 0;
  const r = (await client.callTool({
    name: "query_log",
    arguments: { sql: "SELECT id FROM live_cards LIMIT 1" },
  })) as { isError?: boolean };
  assert.notEqual(r.isError, true);
  assert.equal(handled, 1);
});
