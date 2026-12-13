# talkrr

ブラウザだけで使う、PIN つきの秘密のチャット。Cloudflare Workers と Durable Objects だけで動く（R2・D1 は不要）。

公開先: https://talkrr.ikuyama.net （管理画面は `/admin`）

- `/admin` 管理画面。チャットの作成・QR コードの表示・PIN の変更・削除
- `/r/<22 文字>` チャット。`#` の後ろに鍵が付く。開くたびに PIN 4 桁が要る

## 決まりごと

- PIN を 3 回続けて間違えると 30 秒止まる（回線ごと）。さらにチャット全体で、1 時間に 30 回の失敗で新しい入室を止める。PIN を変えると解除される。
- PIN を変えると、入室中の人も全員 PIN の入れ直しになる。
- 入室画面は「ENTER PIN」と入力欄だけ。何のページか分からないよう、タブの名前やエラーにもチャットと書かない。4 桁そろうと自動で入室する。「退室」を押すとこの画面に戻る。
- 名前はチャットごとに、初めて入室した時に入力し、ブラウザに保存する（チャットごとに別の名前にできる）。チャット画面の上の名前を押すと変えられる。過去の発言の名前は変わらない。
- 発言の「返信」を押すと、引用を付けて返信できる。引用を押すと元の発言へ移る。引用も暗号化する。
- 画像は縮小して送る。位置情報などは落ちる（GIF はそのまま）。1 枚 1.9MB まで。
- 通知はページを開いている間だけ。内容と名前は出さない。
- URL は `/r/<22 文字>#<鍵>`。発言・名前・画像は、ブラウザが `#` の後ろの鍵で暗号化してから送る（AES-256-GCM、`public/crypto.js`）。鍵はサーバーに送らないので、保存されたデータだけを見ても読めない。
  - サーバーに見えるもの: チャットの名前、発言の時刻・件数・長さ、同じ端末の発言かどうか、接続元の IP アドレス。
  - 防げないもの: URL の漏れ（PIN は別に要る）と、配信する JavaScript 自体の書き換え。
  - 鍵は、チャットを作ったブラウザと、一度入室したブラウザに、部屋ごとに保存する。保存後は `#` がない URL でも PIN だけで入れる。部屋が削除されたと分かった時に消す。なくすと誰も元に戻せない。別のブラウザの管理画面では、控えてある URL を登録すると表示できる。
  - 鍵を持たない人には、PIN を試させない。

## 同梱しているもの

- `public/qrcode.js`: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4（MIT）の `dist/qrcode.mjs` をそのまま置いたもの

## 開発

```sh
npm install
cp .dev.vars.example .dev.vars   # vi でパスワードを書き換える
npm run dev                      # http://localhost:8787/admin
npm run typecheck && npm test
```

## 公開

管理画面のパスワードは secret の `ADMIN_PASSWORD`。初回は、パスワードを書いたファイルを渡して公開する。

```sh
npx wrangler deploy --secrets-file .dev.vars
```

2 回目からは `npm run deploy`。パスワードの変更は `npx wrangler secret put ADMIN_PASSWORD`。
