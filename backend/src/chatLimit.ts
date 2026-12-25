/** チャット (有料のLLM呼び出し) の入口に置く歯止め。
 *
 * 1回の発言で LLM は最大8回呼ばれるので、**発言の数を抑えないと呼び出しの数も抑えられない**。
 *
 * **数えるのはプロセス全体で1つ。**相手ごとには分けない — 認証を持たず (#180)、
 * 分ける手がかりが無い。守りたいのは課金なので、全体の量で見れば足りる。
 *
 * **既定値は仮のもの** (実測から決めた値ではない)。環境変数で変えられる。 */
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_PER_MINUTE = 20;
const WINDOW_MS = 60_000;

/** 1以上の整数だけ受ける。**打ち間違いで無制限にならないよう、読めない値は既定に倒す** */
function positiveInt(v: string | undefined, fallback: number): number {
  const s = v?.trim() ?? "";
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** 同時に処理するチャットの数 */
export function chatMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.CHATBAN_CHAT_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT);
}

/** 直近1分に受け付けるチャットの数 */
export function chatMaxPerMinute(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.CHATBAN_CHAT_MAX_PER_MINUTE, DEFAULT_MAX_PER_MINUTE);
}

export type ChatSlot =
  | { ok: true; release: () => void }
  | { ok: false; reason: "concurrent" | "rate"; retryAfterSec: number };

let running = 0;
let startedAt: number[] = [];

/** 枠を1つ取る。取れたら**必ず `release` を呼ぶ** (呼ばないと枠が減ったままになる)。
 * 断った要求は回数に数えない — 数えると、断られて送り直すほど空かなくなる */
export function acquireChatSlot(now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): ChatSlot {
  if (running >= chatMaxConcurrent(env)) return { ok: false, reason: "concurrent", retryAfterSec: 5 };
  startedAt = startedAt.filter((t) => now - t < WINDOW_MS);
  const max = chatMaxPerMinute(env);
  if (startedAt.length >= max) {
    // 枠が1つ空くのは、直近 max 件のうち最も古いものが窓から出たとき
    const freesAt = startedAt[startedAt.length - max] + WINDOW_MS;
    return { ok: false, reason: "rate", retryAfterSec: Math.max(1, Math.ceil((freesAt - now) / 1000)) };
  }
  startedAt.push(now);
  running++;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      running--;
    },
  };
}

/** テスト用。数はプロセスに1つなので、テスト同士が影響しないよう戻す口を開けておく */
export function __resetChatLimitForTest(): void {
  running = 0;
  startedAt = [];
}

export type ChatHistory = { role: "user" | "assistant"; content: string }[];

/** 画面から届いた会話履歴を確かめる。**駄目なら null** (呼び出し側が400で断る)。
 *
 * 型注釈は実行時には何も守らない。履歴はそのままLLMへ渡るので、画面が送る形だけを通す。
 * 決めた2つのキーだけで組み直し、それ以外は持ち込ませない。未指定は空の履歴とみなす */
export function parseChatHistory(raw: unknown): ChatHistory | null {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return null;
  const out: ChatHistory = [];
  for (const h of raw) {
    if (!h || (h.role !== "user" && h.role !== "assistant") || typeof h.content !== "string") return null;
    out.push({ role: h.role, content: h.content });
  }
  return out;
}
