import assert from "node:assert/strict";
import test, { before } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/** #284: **引数の要素数の上限が、本物の入口で効いていることを確かめる。**
 *
 * SDK の上限は初期値が無制限で、`McpServer` に渡して初めて効く (CVE-2026-111768)。
 * **渡し忘れても何も壊れない**ので、定数があるだけでは守れているか分からない。
 * だから本物のクライアントから、上限をまたぐ大きさで叩く。 */

process.env.CHATBAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-mcplimit-"));
process.env.AUTO_ARCHIVE = "0";
process.env.CHATBAN_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatban-logs-"));

const { ensureInitialProject } = await import("./store.js");
ensureInitialProject();

const { buildMcpServer, MCP_MAX_TOOL_INPUT_ELEMENTS } = await import("./mcp.js");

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

/** 断られ方は SDK の版で変わりうる (例外 / isError の結果)。どちらでも本文を取り出す */
async function call(ids: number[]): Promise<{ failed: boolean; text: string }> {
  try {
    const r = (await client.callTool({ name: "get_cards", arguments: { ids } })) as {
      isError?: boolean;
      content?: { type: string; text?: string }[];
    };
    return { failed: r.isError === true, text: (r.content ?? []).map((c) => c.text ?? "").join("\n") };
  } catch (e) {
    return { failed: true, text: String((e as Error).message) };
  }
}

// 引数は { ids: [...] } なので、数えられるのは「ids という項目1つ + 配列の要素数」
test("上限ちょうどの引数は通る (普段の一括操作を巻き込まない)", async () => {
  handled = 0;
  const r = await call(Array.from({ length: MCP_MAX_TOOL_INPUT_ELEMENTS - 1 }, (_, i) => i + 1));
  assert.equal(r.failed, false, `上限以内なのに断られた: ${r.text.slice(0, 200)}`);
  assert.equal(handled, 1, "ハンドラまで届いていない");
});

test("上限を1つ超えた引数は、ハンドラに届く前に断られる", async () => {
  handled = 0;
  const r = await call(Array.from({ length: MCP_MAX_TOOL_INPUT_ELEMENTS }, (_, i) => i + 1));
  assert.equal(r.failed, true, "上限を超えたのに通った (McpServer に上限が渡っていない)");
  assert.match(r.text, new RegExp(`maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`), r.text.slice(0, 200));
  assert.equal(handled, 0, "断ったはずの呼び出しがハンドラまで届いている");
});
