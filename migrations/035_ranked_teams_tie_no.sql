-- migrations/035_ranked_teams_tie_no.sql
-- 同順位の別チームを ranked_teams に両方保持できるようにする。
--
-- 公式ランキングはレートが同値の別人に同じ順位を付けることがある(M-5 の 767位 / 835位、M-6 の 626位)。
-- 010 の UNIQUE (season, rule, rank) ではこれを2行にできず、片方が失われていた。
-- 同順位内の連番 tie_no (1始まり。同順位が無ければ常に1)を足し、一意制約に含める。
--
-- tie_no は scripts/db/seed-ranked-teams.mjs が、pdb-scraper の season{NN}_{rule}.json に並ぶ順で振る
-- (JSON 側で同順位内の並びは固定されている)。表示する値ではない。
--
-- 注意: seed の ON CONFLICT はこの制約を対象にするため、seed の更新と同時に適用すること。
-- 片方だけだと seed が「一致する一意制約が無い」で失敗する(トランザクションごと戻るのでデータは壊れない)。
ALTER TABLE ranked_teams ADD COLUMN IF NOT EXISTS tie_no int NOT NULL DEFAULT 1 CHECK (tie_no >= 1);

ALTER TABLE ranked_teams DROP CONSTRAINT IF EXISTS ranked_teams_season_rule_rank_key;
ALTER TABLE ranked_teams DROP CONSTRAINT IF EXISTS ranked_teams_season_rule_rank_tie_no_key;
ALTER TABLE ranked_teams ADD CONSTRAINT ranked_teams_season_rule_rank_tie_no_key
  UNIQUE (season, rule, rank, tie_no);

COMMENT ON COLUMN ranked_teams.tie_no IS
  '同じ (season, rule, rank) の中での連番(1始まり)。レート同値で同順位になった別チームを区別する。';
