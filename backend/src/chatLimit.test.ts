import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  __resetChatLimitForTest,
  acquireChatSlot,
  chatMaxConcurrent,
  chatMaxPerMinute,
} from "./chatLimit.js";

const env = (o: Record<string, string> = {}) => o as NodeJS.ProcessEnv;
beforeEach(() => __resetChatLimitForTest());

test("上限は環境変数で変えられる。読めない値は既定に倒す (無制限にしない)", () => {
  assert.equal(chatMaxConcurrent(env({ CHATBAN_CHAT_MAX_CONCURRENT: "7" })), 7);
  assert.equal(chatMaxPerMinute(env({ CHATBAN_CHAT_MAX_PER_MINUTE: " 7 " })), 7);
  for (const v of ["", "0", "-1", "1.5", "abc", "Infinity", "9".repeat(400)]) {
    assert.equal(chatMaxConcurrent(env({ CHATBAN_CHAT_MAX_CONCURRENT: v })), chatMaxConcurrent(env()), v);
    assert.equal(chatMaxPerMinute(env({ CHATBAN_CHAT_MAX_PER_MINUTE: v })), chatMaxPerMinute(env()), v);
  }
});

test("1分たてば回数の枠が戻る。断った要求は回数に数えない", () => {
  const e = env({ CHATBAN_CHAT_MAX_PER_MINUTE: "2" });
  const take = (now: number) => {
    const s = acquireChatSlot(now, e);
    if (s.ok) s.release();
    return s;
  };
  assert.equal(take(0).ok, true);
  assert.equal(take(10_000).ok, true);
  assert.deepEqual(take(20_000), { ok: false, reason: "rate", retryAfterSec: 40 });
  assert.equal(take(59_999).ok, false);
  assert.equal(take(60_000).ok, true, "最初の1件が窓から出たのに空かない");
  assert.equal(take(60_001).ok, false);
});

test("release を2回呼んでも、枠は1つしか戻らない", () => {
  const e = env({ CHATBAN_CHAT_MAX_CONCURRENT: "2" });
  const a = acquireChatSlot(0, e);
  const b = acquireChatSlot(0, e);
  assert.ok(a.ok && b.ok);
  a.release();
  a.release();
  assert.equal(acquireChatSlot(0, e).ok, true);
  assert.equal(acquireChatSlot(0, e).ok, false, "二重の release で枠が増えている");
});
