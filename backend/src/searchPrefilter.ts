/** `searchCards` の下ごしらえ。**当たりうる行だけを安く選び出す** (当たりの確定はしない)。
 *
 * 検索で重いのは照合ではなく、本文を全部 JS の文字列にすること。そこで本文は UTF-8 の
 * バイト列のまま受け取り、語の一部 (かけら) が含まれるかだけを見る。残った行だけを文字列にして、
 * 今までどおり `toLowerCase()` + `includes()` で確定する。
 *
 * **守ること: 取りこぼさない。**余分に残るのは構わない (あとで確定するので結果は変わらない)。
 * SQLite の `lower()` は ASCII しか小文字にしないので、JS の `toLowerCase()` と食い違う文字を
 * かけらに入れると取りこぼす。そういう文字で語を切り、残りのうち最長のものを使う。
 *
 * SQL の `instr` / `LIKE` を語の数だけ OR で並べる形は採らなかった。日本語の語では1語ごとに
 * ほぼ同じ時間が足され、5語で全件を JS で読むのと変わらなくなる (この検索は表記ゆれを並べて使う)。 */

/** 小文字化のあとの1文字が、もとの本文でも (ASCII の大小を除いて) 同じバイト列で現れると言い切れるか */
function isStable(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  // 制御文字は使わない。改行は、カードの各欄をつなぐ境目をまたぐ語になりうる
  if (code < 0x20) return false;
  // `K` (U+212A) は `k` に、`İ` (U+0130) は `i` + U+0307 に小文字化される
  if (ch === "k" || ch === "i" || code === 0x307) return false;
  if (code < 0x80) return true;
  // 片割れのサロゲートと置換文字は、DBの中のバイト列と対応しない
  if ((code >= 0xd800 && code <= 0xdfff) || code === 0xfffd) return false;
  // 大小の区別がある非ASCII (É, Σ, Ａ など) は SQLite の lower() が小文字にしない
  return ch.toLowerCase() === ch && ch.toUpperCase() === ch;
}

/** 語が当たる本文なら必ず含むかけら。作れない語 (`k` だけ、`é` だけ など) は null */
export function stableFragment(word: string): string | null {
  let best = "";
  let run = "";
  for (const ch of word.toLowerCase()) {
    run = isStable(ch) ? run + ch : "";
    if (run.length > best.length) best = run;
  }
  return best || null;
}

/** `CAST(lower(本文) AS BLOB)` を受け取り、どれかの語が当たりうるかを返す。
 * かけらを作れない語が1つでもあれば、全部の行を通す */
export function prefilterFor(words: string[]): (lowered: Buffer) => boolean {
  const needles: Buffer[] = [];
  for (const w of words) {
    const fragment = stableFragment(w);
    if (fragment === null) return () => true;
    needles.push(Buffer.from(fragment, "utf8"));
  }
  return (lowered) => needles.some((n) => lowered.includes(n));
}
