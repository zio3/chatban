import assert from "node:assert/strict";
import test from "node:test";

/** 検索の下ごしらえ (searchPrefilter.ts) が**取りこぼさない**ことを守る。
 * ここが外れても検索は動き、件数が黙って減るだけなので、使っていても気づけない */

const { stableFragment, prefilterFor } = await import("./searchPrefilter.js");
const { ensureInitialProject } = await import("./store.js");
ensureInitialProject();
const { createCard, saveChatMessage, searchCards } = await import("./db.js");

/** SQLite の lower() と同じ (ASCII だけ小文字にする) */
const sqliteLower = (s: string) => Buffer.from(s.replace(/[A-Z]/g, (c) => c.toLowerCase()), "utf8");

test("どの1文字も、当たる本文を取りこぼさない (全コードポイント)", () => {
  const missed: string[] = [];
  for (let c = 1; c < 0x110000; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const ch = String.fromCodePoint(c);
    // 本文に ch があるとき、小文字化した各文字を語にしても必ず候補に残ること
    const text = sqliteLower(ch);
    for (const word of new Set([ch, ch.toLowerCase(), ...ch.toLowerCase()])) {
      if (!prefilterFor([word])(text)) missed.push(`U+${c.toString(16)} ← ${word}`);
    }
  }
  assert.deepEqual(missed, []);
});

test("食い違う文字で語を切り、残りの最長を使う", () => {
  assert.equal(stableFragment("検索"), "検索");
  assert.equal(stableFragment("SQLite"), "sql");
  assert.equal(stableFragment("École"), "cole");
  assert.equal(stableFragment("題名\n要約です"), "要約です");
  assert.equal(stableFragment("k"), null);
});

test("かけらを作れない語が混ざったら全部通す", () => {
  const text = sqliteLower("無関係");
  assert.equal(prefilterFor(["検索"])(text), false);
  assert.equal(prefilterFor(["検索", "é"])(text), true);
});

test("会話は新しい順に6件で止まり、大小の違いも今までどおり当たる", () => {
  for (let i = 1; i <= 8; i++) saveChatMessage("user", `ÉCOLE の話 ${i}`, undefined, undefined, null);
  saveChatMessage("user", "関係ない発言", undefined, undefined, null);
  const { chatHits } = searchCards(["école"]);
  assert.deepEqual(chatHits!.map((h: any) => h.snippet), [8, 7, 6, 5, 4, 3].map((i) => `ÉCOLE の話 ${i}`));

  // 途中で読むのをやめたあとも、同じ接続に書ける (反復が閉じている)
  assert.ok(createCard("検索のあとに作ったカード").id);
});

test("LIKE の特殊文字はただの文字として扱い、全角半角は区別する", () => {
  const id = createCard("進捗50%の a_b と ＡＢＣ").id;
  const ids = (w: string) => searchCards([w]).hits.map((h: any) => h.id);
  assert.deepEqual(ids("50%"), [id]);
  assert.deepEqual(ids("a_b"), [id]);
  assert.deepEqual(ids("axb"), []);
  assert.deepEqual(ids("ａｂｃ"), [id], "全角どうしの大小は区別しない");
  assert.deepEqual(ids("abc"), [], "全角と半角は別の文字");
});
