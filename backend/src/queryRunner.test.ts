import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

/** query_log のSQLに時間と量の上限があること。上限が無いと、重いSQL1本の間
 * 板の取得もチャットも全部止まる (理由と形は queryRunner.ts の説明) */

const { ensureInitialProject, projectReadonly } = await import("./store.js");
ensureInitialProject();
const { createCard, queryLogHelp, queryProjectData } = await import("./db.js");

const count = (n: number) =>
  `WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n < ${n}) SELECT`;
/** 数分かかるもの。上限が効かなければテストが終わらない */
const HEAVY = `${count(5_000_000_000)} count(*) FROM t`;

test("重いSQLは時間切れで止まり、その間も本体は動いている", async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const started = Date.now();
  await assert.rejects(queryProjectData(HEAVY, 200, 600), /秒で終わらなかった/);
  clearInterval(timer);

  assert.ok(Date.now() - started < 3000, "時間切れになっても返ってこない");
  assert.ok(ticks >= 10, `SQLの実行中に本体が止まっている (${ticks}回しか動いていない)`);
});

test("重いSQLを並べても枠は戻り、あとのSQLが通る", async () => {
  const heavy = Array.from({ length: 4 }, () => assert.rejects(queryProjectData(HEAVY, 200, 400), /秒で終わらなかった/));
  // 待っている間は持ち時間を使わない。使うと、普通のSQLが順番待ちだけで時間切れになる
  const light = queryProjectData("SELECT 1 AS one");
  await Promise.all(heavy);
  assert.deepEqual((await light).rows, [{ one: 1 }]);
});

test("行は必要なぶんだけ読む (全部読んでから切らない)", async () => {
  // 全行を読むなら時間切れになる件数
  const r = await queryProjectData(`${count(5_000_000_000)} n FROM t`);
  assert.equal(r.rows.length, 200);
  assert.equal(r.truncated, true);

  assert.equal((await queryProjectData(`${count(200)} n FROM t`)).truncated, false, "ちょうど200行は切れていない");
  assert.equal((await queryProjectData(`${count(201)} n FROM t`)).truncated, true);
});

test("1行が巨大な結果と、メモリを使いすぎるSQLは断る", async () => {
  await assert.rejects(queryProjectData("SELECT zeroblob(20000000) AS b"), /結果が大きすぎる/);
  // 結果は数字1つでも、途中で数百MBを使う
  await assert.rejects(queryProjectData("SELECT length(hex(randomblob(400000000))) AS n"), /途中で落ちました/);
});

test("結果の中身は、同じ接続で直接引いたときと変わらない", async () => {
  createCard("日本語のタイトル", "todo");
  const sql = "SELECT *, 1.5 AS f, NULL AS z, x'00ff' AS b, 9007199254740991 AS big FROM cards ORDER BY id";
  const direct = new Database(projectReadonly().name, { readonly: true });
  const expected = direct.prepare(sql).all();
  direct.close();

  const { rows } = await queryProjectData(sql);
  assert.ok(rows.length > 0);
  assert.equal(JSON.stringify(rows), JSON.stringify(expected));
});

test("引けないものの断り方と、直すための材料は前と同じ", async () => {
  await assert.rejects(queryProjectData("SELECT * FROM chat_messages"), /chat_messages は参照できません/);
  await assert.rejects(queryProjectData("SELECT * FROM sqlite_master"), /sqlite_ で始まる内部の名前/);
  await assert.rejects(queryProjectData("SELECT name FROM pragma_table_list"), /仮想テーブル/);
  await assert.rejects(queryProjectData("DELETE FROM cards"), /SELECT か WITH/);
  await assert.rejects(queryProjectData("SELECT 1; SELECT 2"), /複数の文/);
  await assert.rejects(queryProjectData("WITH x AS (SELECT 1) DELETE FROM cards"), /does not return data|readonly/);

  const e = await queryProjectData("SELECT titel FROM live_cards").then(
    () => assert.fail("通ってしまった"),
    (e: Error) => e
  );
  assert.match(e.message, /no such column: titel/);
  assert.ok(queryLogHelp(e.message).schema);
});
