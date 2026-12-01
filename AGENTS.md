# AGENTS.md — FlashArb 運用ルール

## 実弾（署名・送信）は必ず確認してから

- ユーザーが「fire」「撃って」等と言ったら、**実行前に必ず確認する**: `--prove`（実署名+ブロードキャストのパイプライン実証。REVERT 前提でガスを消費する）か `--bundle`（Flashbots。ゲート通過時のみ送信、revert は取り込まれずガス消費なし）か。
- 確認なしに `--prove` / `--send` / `--fire mempool` を撃たない。`--prove` は 1 発 ≈0.0001 ETH を消費する実弾であり、検証のつもりでも勝手に実行しない。
- 利益フロア（`--min-net 0.46`）を下げての発火は、ユーザーの明示指示がある場合のみ。GHOST（gap/persist）は情報表示のみで発火条件ではない。
- 常駐デーモン（`--quiet --fire bundle`）の自動発火はゲート通過時のみで、これは従来通り。手動の追加射撃は上記の確認ルールに従う。

## 秘密鍵

- 秘密鍵は環境変数 `df_wallet` のみ。値を出力・ファイル化・ログ出力しない。

## 復旧メモ

- VM 復元後は `node_modules` が消えていることがある → `npm ci`（lockfile は変更しない）。

## プレショット → リアル射撃の手順

- 実弾の前に必ず `--pre-shot` を打つ。ゲート（contract_approved / route_approved / key_matches_wallet / gas_under_cap / gas_affordable / profit_above_floor / candidate_executable）と台帳ツリー（`.tmp/ledger/`）を出力し、**署名・ブロードキャストは一切しない**。
- プレショットでゲートが全て true になったら、ユーザーの明示指示を受けてから `--prove`（パイプライン実証、REVERT 前提）または `--bundle`（Flashbots、revert は取り込まれずガス消費なし）を実行する。
- プレショットの台帳 JSON は `.tmp/ledger/seq_<block>.json` + `latest.json`。成功時の MD は `.tmp/ledger/last.md` + `seq_<block>.md`。
- `--prove` は 1 発 ≈0.0001 ETH を消費する実弾。`--bundle` はゲート通過時のみ送信、revert は取り込まれずガス消費なし。
