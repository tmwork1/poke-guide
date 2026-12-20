-- migrations/036_season_regulations_m4_m8.sql
-- シーズンとレギュレーションの対応(013_regulation.sql)に M-4〜M-8 を足す。
--
-- 未登録のシーズンは JOIN で落ち、上位チームのレギュレーション別集計に入らない。
-- 対応の出典: champs.pokedb.tokyo の構築記事検索のシーズン選択肢(「シーズンM-8 (M-C)」のように併記。
-- 2026-12-20 取得)。同じ選択肢の M-1〜M-3 は登録済みの値と一致する。
-- 適用後は refresh-suggestions で集計し直すこと。
INSERT INTO season_regulations (season, regulation) VALUES
  ('M-4', 'M-B'),
  ('M-5', 'M-B'),
  ('M-6', 'M-C'),
  ('M-7', 'M-C'),
  ('M-8', 'M-C')
ON CONFLICT (season) DO UPDATE
  SET regulation = EXCLUDED.regulation, updated_at = now();
