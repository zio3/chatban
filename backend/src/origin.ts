/** #180: 認証を廃止したので、境界は「待ち受けを 127.0.0.1 に閉じる」ことと、
 * 「知らないページからの呼び出しを断る」ことの2つだけになった。
 *
 * **`cors()` の許可リストは境界にならない** (Codexレビュー指摘・実測)。
 * express の cors は許可しない Origin に対して `Access-Control-Allow-Origin` を
 * **付けないだけ**で、リクエストはハンドラまで到達する。ブラウザが遮るのは
 * 「レスポンスを読むこと」であって「送ること」ではないので、単純リクエストなら
 * 悪意あるページから localhost の板を書き換えられる (実測: `Origin: https://evil.example` で
 * `POST /api/projects/1/activate` が 200、状態も変わった)。
 * さらに **WebSocket のハンドシェイクはそもそも CORS の対象外**なので、
 * Socket.IO の `cors` 設定は接続の可否に効かない (実測: CONNECTED)。
 *
 * なので「ヘッダを付けない」ではなく **明示的に断る** 側に倒す。REST は 403、
 * Socket.IO は `allowRequest` でハンドシェイクごと拒否する。
 *
 * 判定を純粋関数にしてあるのは、REST と Socket.IO で書き分けるとズレるため
 * (#92 #108 #114 #125 #126 と同じ形。**入口が2つあるものは1つの関数にする**)。 */
export function isAllowedOrigin(origin: string | undefined | null, allowed: string[]): boolean {
  // Origin が無い呼び出しは通す。curl・スクリプト・MCP (Claude Code) がこれで、
  // 塞ぐと Claude Code から /mcp に繋がらなくなる (ローカルのエージェント用の口)。
  //
  // **ここだけでは足りない。**Origin が付かないブラウザ要求が2種類ある —
  // トップレベルのGETナビゲーション (リンクを踏む) と、`<img src>` のような subresource GET。
  // 後者は悪意あるページから撃てるので、Origin の有無だけを見ていると素通りする。
  // それを塞ぐのが下の isBrowserCrossSite (自動レビュー指摘で追加)。
  //
  // 併せて **課金・外部アクセスを伴う処理は GET に置かない** (POSTにしてある)。
  // 「GETは一切副作用なし」ではない — 例えば /api/projects はプロジェクトDBを開くときに
  // スキーマ適用が走る。守っているのは「開いただけでお金が動いたり外部を叩いたりしない」線
  if (!origin) return true;
  return allowed.includes(origin);
}

/** **Origin が付かないブラウザ要求**を捕まえるための第2の判定。
 *
 * 悪意あるページは `<img src="http://localhost:8787/api/...">` で GET を撃てる。
 * この要求に Origin は付かないので `isAllowedOrigin` は通してしまう。発覚時の実例は
 * 旧 `GET /api/suggestions` (#271で撤去) — **有料のLLM呼び出しを起こす**ので、
 * 開いているだけで課金と記録を増やされる経路だった (自動レビュー指摘)。
 *
 * `Sec-Fetch-Site` は**ブラウザが自分で付ける**ヘッダ (ページ側から偽装できない)。
 * `cross-site` を断れば、他所のページからの要求は方式を問わず落ちる。
 * curl・スクリプト・MCP はこのヘッダを送らないので影響を受けない。
 *
 * 「課金・外部アクセスを伴う処理を GET に置かない」設計は**それはそれで守る**
 * (該当する3本は POST にした)。ここは、うっかり戻したときに事故らないための二重化 */
export function isBrowserCrossSite(secFetchSite: string | undefined | null): boolean {
  return secFetchSite === "cross-site";
}

/** Hostヘッダ (または設定に書かれたホスト名) から、比較に使うホスト名だけを取り出す。
 *
 * ポートは落とす — 守りたいのは「どの名前で呼ばれたか」で、ポート転送やプロキシを挟むと
 * 番号は正当に変わる。末尾のドットは同じ名前の別表記なので1つだけ落とす。
 * 読めないもの (URLまるごと・ワイルドカード・空) は null。**推測で直さず、許可しない側に倒す** */
export function hostnameOf(host: string | undefined | null): string | null {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9_][a-z0-9._-]*)(?::\d*)?$/i.exec(host?.trim() ?? "");
  return m ? m[1].toLowerCase().replace(/\.$/, "") : null;
}

/** 手元から呼ぶときの名前。設定に関わらず常に通す
 * (Claude Code の MCP・start-dev.ps1 とデプロイのヘルスチェック・Vite の proxy・SSHポートフォワード) */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** 許可するホスト名の一覧を作る。
 *
 * **許可済みの Origin のホスト名は自動で入れる。**その名前で画面を開くと決めてあるなら、
 * Host も同じ名前で来る。別々に書かせると、片方だけ直して「画面は出るのに全部403」になるうえ、
 * 既に動いている配置が更新しただけで止まる。
 * `extra` (CHATBAN_ALLOWED_HOSTS) は、ブラウザ以外が別の名前で呼ぶときのためのもの。 */
export function allowedHostnames(origins: string[], extra: string[] = []): Set<string> {
  const fromOrigins = origins.map((o) => (URL.canParse(o) ? new URL(o).host : null));
  const names = [...LOCAL_HOSTS, ...fromOrigins, ...extra].map(hostnameOf);
  return new Set(names.filter((n): n is string => n !== null));
}

/** 第3の判定: **この板が自分の名前として知っているホスト名で呼ばれたか。**
 *
 * 上の2つは「どのページから来たか」を見るが、そのページと同じ生成元とみなされる要求には
 * Origin が付かないことがあり、curl や MCP と区別できない。
 * 呼ばれた名前のほうを確かめれば、送り手の種類に関わらず同じ1行で判定できる。
 * Host が無い・読めない要求も断る (正当な呼び出し元は必ず送ってくる) */
export function isAllowedHost(host: string | undefined | null, allowed: Set<string>): boolean {
  const name = hostnameOf(host);
  return name !== null && allowed.has(name);
}

/** 画面 (静的配信) ではなく backend が答える path か。Origin / Sec-Fetch-Site の検査を掛ける範囲を決める。
 *
 * **express の経路は大文字小文字を区別しない** (既定) ので、こちらも同じ読み方をする。
 * 判定と経路で読み方が違うと、経路には届くのに検査の対象から外れる path ができる */
export function isBackendPath(path: string): boolean {
  const p = path.toLowerCase();
  return p.startsWith("/api/") || p.startsWith("/mcp") || p.startsWith("/socket.io");
}
