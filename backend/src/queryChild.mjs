// query_log のSQLを1本だけ実行して終わる子プロセス。呼び出し元と理由は queryRunner.ts。
//
// **.ts にしない。**1本ごとに起動するので、tsx の変換を挟むと毎回そのぶん待つ。
// 同じ理由で本体のモジュールも読み込まない (store.ts は読み込むだけで管理DBを開く)。
import Database from "better-sqlite3";
import { Worker } from "node:worker_threads";

/** このプロセスが使ってよいメモリ (起動直後で50MBほど)。並べ替えの一時領域もここに含める
 * (temp_store = MEMORY) ので、重いSQLがディスクを埋めることもない。
 *
 * SQLite の hard_heap_limit は使えない。better-sqlite3 は DEFAULT_MEMSTATUS=0 で
 * ビルドされていて、設定は受け付けるのに効かない (実測) */
const MAX_MEMORY = 160 * 1024 * 1024;

/** 1回の応答で返してよい量の目安 (文字数・バイト数)。件数が少なくても1行が巨大なら、
 * 受け取って JSON にする本体の側が止まる */
const MAX_RESULT_SIZE = 10_000_000;

const WATCHDOG = `
  const { maxMemory, deadline } = require("node:worker_threads").workerData;
  setInterval(() => {
    if (process.memoryUsage.rss() > maxMemory || Date.now() > deadline) process.kill(process.pid, "SIGKILL");
  }, 20);
`;

process.once("message", (req) => {
  // **別スレッドの見張り。**SQLの実行中はこのスレッドのタイマーが動かないので、外から止める。
  // 見るのは2つ: メモリの使いすぎと、本体が先に落ちたとき (ふだんの時間切れは親が止めるが、
  // 親が居なくなると誰も止めない)
  new Worker(WATCHDOG, {
    eval: true,
    workerData: { maxMemory: MAX_MEMORY, deadline: Date.now() + req.timeoutMs + 1000 },
  }).unref();

  let reply;
  try {
    reply = { rows: run(req) };
  } catch (e) {
    reply = { error: e?.message ?? String(e) };
  }
  process.send(reply, () => process.exit(0));
});

function run({ file, sql, maxRows, allowed }) {
  const conn = new Database(file, { readonly: true });
  conn.pragma("temp_store = MEMORY");
  assertAllowed(conn, sql, allowed);

  // .all() は全行をメモリに載せてから返す。必要なぶんだけ読んで、そこでやめる
  const rows = [];
  let size = 0;
  for (const row of conn.prepare(sql).iterate()) {
    for (const v of Object.values(row)) size += v?.length ?? 8;
    if (size > MAX_RESULT_SIZE)
      throw new Error("結果が大きすぎるので止めました。列か件数を絞るか、substr() で短くしてください");
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  return rows;
}

/** 仮想テーブルを見つけて弾いたときの例外。EXPLAIN 自体の失敗と区別するために型で持つ
 * (メッセージで見分けると、文言を直した瞬間に握り潰しへ倒れる) */
class VirtualTableError extends Error {}

/** 引いてよいものだけに触れているか。許可リストの考え方は db.ts の PUBLIC_TABLES の説明を参照。
 *
 * **ここも子プロセスで行う。**文の組み立て (EXPLAIN / prepare) だけでも、書き方しだいで時間がかかる */
function assertAllowed(conn, sql, allowed) {
  // #168: SQLをパースせず、「実在するオブジェクトの名前がSQLに現れたか」で判定する。
  // 名前の抽出をやめたのは、サブクエリ・CTE・JOIN・別名を正しく拾うには本物のパーサが要るため。
  // 実在名との突き合わせなら、書き方が何であれ「触れるのは許可したものだけ」が保てる
  const forbidden = conn
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
    .all()
    .map((r) => r.name)
    .filter((n) => !allowed.includes(n));
  const hit = forbidden.find((t) => new RegExp(`\\b${t}\\b`, "i").test(sql));
  if (hit) throw new Error(`${hit} は参照できません (この窓口から引けるのは ${allowed.join(" / ")} だけです)`);
  // 上の照合は「sqlite_master に載っているもの」から作るので、**sqlite_master 自身は載らない**。
  // 旧実装は名前を直書きして閉じていたぶん、ここだけ許可リスト化で取りこぼした (E2Eが拾った)
  if (/\bsqlite_\w+/i.test(sql))
    throw new Error(
      `sqlite_ で始まる内部の名前は参照できません (この窓口から引けるのは ${allowed.join(" / ")} だけです)`
    );
  // **仮想テーブルは名前で数え上げない。**sqlite_master に載らないので実在名の照合では捕まらず、
  // 名前を並べる方式では「知らないものは開く」から抜け出せない。実際 pragma_* を閉じた直後に
  // dbstat が残っていた (外部レビュー指摘) — dbstat は全テーブル名とページ構成を返すので、
  // このPRが塞ごうとしていた settings の存在漏れがそのまま残っていた。
  //
  // EXPLAIN すると仮想テーブルへのアクセスは必ず VOpen になる (通常のテーブルは OpenRead)。
  // 名前ではなく機構で塞ぐので、SQLiteに仮想テーブルが増えても効く。
  // EXPLAIN は計画を組み立てるだけで問い合わせを実行しない
  try {
    const plan = conn.prepare(`EXPLAIN ${sql}`).all();
    if (plan.some((r) => r.opcode === "VOpen"))
      throw new VirtualTableError(
        `仮想テーブル (dbstat / pragma_* など) は参照できません (この窓口から引けるのは ${allowed.join(" / ")} だけです)`
      );
  } catch (e) {
    // 弾いた本人の例外はそのまま上げる。EXPLAIN 自体が失敗したときは握って先へ進める —
    // 構文エラーなら下の prepare が同じ理由で落ち、そちらの方が直せる材料が多い
    if (e instanceof VirtualTableError) throw e;
  }
}
