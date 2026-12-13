# talkrr

ブラウザだけで使う、PIN つきの秘密のチャット。Cloudflare Workers と Durable Objects だけで動く（R2・D1 は不要）。

公開先: https://talkrr.ikuyama.net （管理画面は `/admin`）

- `/admin` 管理画面。チャットの作成・QR コードの表示・PIN の変更・削除
- `/r/<22 文字>` チャット。開くたびに PIN 4 桁が要る

## 決まりごと

- PIN を 3 回続けて間違えると 30 秒止まる（回線ごと）。さらにチャット全体で、1 時間に 30 回の失敗で新しい入室を止める。PIN を変えると解除される。
- PIN を変えると、入室中の人も全員 PIN の入れ直しになる。
- 名前はチャットごとに初回に入力し、ブラウザに保存する（チャットごとに別の名前にできる）。チャット画面の上の名前を押すと変えられる。過去の発言の名前は変わらない。
- 画像は縮小して送る。位置情報などは落ちる（GIF はそのまま）。1 枚 1.9MB まで。
- 通知はページを開いている間だけ。内容と名前は出さない。
- 端から端までの暗号化はしていない。Cloudflare の管理者は、保存された発言を読める。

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
