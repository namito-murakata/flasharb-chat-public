# SVIX.md — 送信Webhook（Svix）

ゲーム／射撃のイベントを、顧客エンドポイントへ Svix 経由で送る。
Svix が Standard Webhooks 仕様（`svix-id` / `svix-timestamp` / `svix-signature`）で署名し、
失敗時のリトライ・バックオフ・配信ログも Svix 側で持つ。こちらにリトライ実装はない。
Docs: https://docs.svix.com/quickstart

## セットアップ

1. https://dashboard.svix.com/api-access で API キーを作る。
2. `.env.local`（git-ignore 済み）に `SVIX_API_KEY=...` を入れる。`.env.example` には空で宣言済み。
3. 動作確認: `npm run webhooks:test`

```
$ npm run webhooks:test
svix: sent arb.fill to app "flasharb-game"
message: msg_...
signature: standard-webhooks (svix-id / svix-timestamp / svix-signature)
delivery log + retries: https://dashboard.svix.com
```

## 仕組み

`scripts/svix-webhooks.js` が `new Svix(apiKey)` でクライアントを作り、
`application.getOrCreate` でアプリ（顧客ごとに1つ）とイベントタイプを用意してから
`message.create(appUid, { eventType, eventId, payload })` で送る。
`eth_game.js` は `emit()`（投げっぱなし・失敗してもゲームは止まらない）で発火し、
終了前に `flush()` で送信中の分を待つ。

- アプリUID: `SVIX_APP_UID`（既定 `flasharb-game`）。顧客IDをそのまま使う想定。
- イベント: `arb.fill` / `arb.game_over`（payload に `type` を同梱）
- `eventId` はゲームID + ターン。Svix 側の重複検知（409）で二重送信を防げる。

## エンドポイントとログ

メッセージはアプリに登録されたエンドポイントへ fan-out される。顧客のURL登録は
ダッシュボード、App Portal、または `svix.endpoint.create(appUid, { url })` で行う。
配信状況・リトライ・手動リプレイはダッシュボードの Message Logs で確認できる。

## 受信側の署名検証

エンドポイントの署名シークレット（`whsec_...`）で検証する。生のリクエストボディを渡すこと。

```js
const { Webhook } = require('svix');
const wh = new Webhook(process.env.SVIX_WEBHOOK_SECRET);
const event = wh.verify(rawBody, req.headers); // 失敗時は WebhookVerificationError
```
