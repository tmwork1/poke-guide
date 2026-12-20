-- migrations/034_data_sync_state.sql
-- 外部データの取り込みスクリプトが「前回と同じ入力なら何もしない」を判定するための小さなメタ表。
--
-- 現在の利用者: scripts/db/seed-ranked-teams.mjs(key = 'ranked-teams')。pdb-scraper が公開する
-- ranked-teams.json の本文の sha256 を content_sha256 に記録し、同じ値なら再投入をスキップする。
-- 行の更新は seed 本体と同じトランザクションで行うため、投入に失敗したのにハッシュだけ進む
-- ことはない。
--
-- アプリ(anon/authenticated)からは見せない: RLS を有効にしてポリシーを作らない。
-- 書き込むのは DATABASE_URL で直接接続するスクリプト(RLS をバイパスするロール)だけ。
CREATE TABLE IF NOT EXISTS data_sync_state (
  key            text PRIMARY KEY,
  content_sha256 text NOT NULL,
  synced_at      timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE data_sync_state IS
  '外部データ取り込みの最終同期状態。key ごとに、最後に投入した入力の sha256 を持つ(変化なしスキップ用)。';

ALTER TABLE data_sync_state ENABLE ROW LEVEL SECURITY;
