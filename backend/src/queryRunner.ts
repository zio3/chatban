import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

/** query_log のSQLを**別プロセスで**実行する。
 *
 * SQLを書くのはLLMなので、重いものが来ることは防げない。better-sqlite3 は同期APIで、
 * 本体で実行するとその間は板の取得もチャットも全部止まる。
 *
 * **ワーカースレッドでは足りない。**実行中のSQLはネイティブコードの中に居て、
 * terminate() してもSQLが自分で終わるまで止まらない (better-sqlite3 に中断のAPIは無い)。
 * 確実に止められるのはプロセスを落とすことだけ。
 *
 * 1本ごとに起動して使い捨てる。使い回せば起動ぶん (数十ms) は浮くが、DBのハンドルを
 * 掴み続ける場所が増え、プロジェクト削除のとき閉じる相手がまた1つ増える (closeProjectDb の注記)。 */

/** 起動も含めた1本ぶんの持ち時間。普通の集計は数msなので、当たるのは書き間違いか無茶なSQL */
export const QUERY_TIMEOUT_MS = 5000;

/** 同時に走らせる本数。1本だと重いSQLの後ろで普通のSQLが待たされ、
 * 無制限だと重いSQLを並べられたときにCPUとメモリを使い切る */
const MAX_RUNNING = 2;

const CHILD = fileURLToPath(new URL("./queryChild.mjs", import.meta.url));

export interface QueryRequest {
  file: string;
  sql: string;
  /** 読むのをやめる行数 */
  maxRows: number;
  allowed: readonly string[];
  timeoutMs: number;
}

let running = 0;
const waiting: Array<() => void> = [];

export async function runQuery(req: QueryRequest): Promise<unknown[]> {
  // 空いた枠は release() が次の1本へ直接渡す (running は減らさない)。
  // いったん減らすと、待っていた側が起きるまでの間に別の1本が割り込んで上限を超える
  if (running >= MAX_RUNNING) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  return start(req, release);
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

function start(req: QueryRequest, onGone: () => void): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], {
      // 親の execArgv (tsx のローダー) を引き継がない。引き継ぐと起動が遅くなるだけ
      execArgv: ["--max-old-space-size=128"],
      // JSON 経由だと BLOB などの値の型が変わる
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(`SQLが${req.timeoutMs / 1000}秒で終わらなかったので止めました。期間や条件で対象を絞ってください`)
      );
    }, req.timeoutMs);

    // 枠を返すのは、答えが届いたときではなく**プロセスが居なくなったとき**
    let gone = false;
    const finish = (error: Error) => {
      clearTimeout(timer);
      reject(error); // 答えか時間切れが先に決まっていれば何も起きない
      if (!gone) onGone();
      gone = true;
    };
    child.once("message", (reply: { rows?: unknown[]; error?: string }) => {
      clearTimeout(timer);
      if (reply.rows) resolve(reply.rows);
      else reject(new Error(reply.error));
    });
    child.once("exit", () => finish(new Error("SQLの実行が途中で落ちました。メモリを使いすぎた可能性があるので、対象か列を絞ってください")));
    child.once("error", (e) => {
      // 起動そのものに失敗したときは exit が来ない。それ以外 (送信の失敗など) は exit を待つ
      if (child.pid === undefined) finish(e);
    });
    // 子が受け取る前に落ちた場合の失敗は exit 側で拾う
    child.send(req, () => {});
  });
}
