---
name: ranker
description: 上位入賞チームの構築データ(ranked_teams / ranked_team_members)をDBへ反映する手順。収集・抽出は ../pdb-scraper の ranker skill で行い、PG 側は日次ワークフロー(sync-ranked-teams.yml)が自動投入する。手動で即時反映したいとき・ローカルDBに入れたいとき・本番へ手動投入したいときに使う。「上位チームのデータをローカルDBに入れて」「rankerを本番に反映して」「ranked-teamsを投入して」といった依頼に使う。
---

# 上位入賞チーム DB 反映

構築記事の収集・抽出(公式ランキング取得 → 記事ダウンロード → 抽出 → シーズン別 `season{NN}_single.json` 生成)は
兄弟リポジトリ `../pdb-scraper`([tmwork1/pdb-scraper](https://github.com/tmwork1/pdb-scraper))の
ranker skill(`pdb-scraper/.claude/skills/ranker`)で行う。生成物・データの意味は
`pdb-scraper/data/player/README.md` を参照。pdb-scraper の更新と push は手動。

PG 側は GitHub Actions `.github/workflows/sync-ranked-teams.yml` が毎日(JST 6:30)
pdb-scraper の main にある `data/player/season01_single.json` から順の全ファイルを取得し、内容(sha256)が
前回投入と変わっていれば本番DBへ seed → 型バックフィル → サジェスト再集計を流す。
日次ワークフローは migrate をしない(スキーマ変更は事前に手動で本番へ適用しておく)。
通常はこれに任せてよい。

## 手動で反映するとき

**ローカルSupabase**(`.env.local` の `DATABASE_URL` / `SUPABASE_URL` / `SUPABASE_SECRET_KEY`):

```bash
npm run migrate
# pdb-scraper をローカルに取っているなら、push 前のファイルも直接渡せる(ディレクトリまたはベースURL。省略時は GitHub の main の data/player)
npm run ranker:seed -- ../pdb-scraper/data/player
npm run backfill-ranked-archetypes
npm run refresh-suggestions
```

- 前回投入と同じ内容なら `ranker:seed` はスキップする。強制するなら `--force`。
- **seed はメンバーを DELETE→INSERT するので `archetype_id` が NULL に戻る。** seed したら必ず
  `backfill-ranked-archetypes` を回す(これを忘れるとサジェストから上位チームの型が消える)。

**本番へ手動投入**(`.env` に本番の `DATABASE_URL` / `SUPABASE_URL` / `SUPABASE_SECRET_KEY`):

```bash
npm run ranker:seed:prod   # migrate → ranker:seed → backfill-ranked-archetypes → refresh-suggestions
```

実行前に出力される `DATABASE_URL host` で接続先を確認する。本番への実書き込みは、ユーザーの
承認を得てから行う。

## 件数照合

投入後、シーズン別件数が `data/player/season*.json` の内容と一致することを確認する:

```bash
psql "$DATABASE_URL" -c "SELECT season, count(*) FROM ranked_teams GROUP BY season ORDER BY season;"
```

JSON 側は `jq -r '[.season_name, (.teams|length)] | @tsv' ../pdb-scraper/data/player/season*_single.json`
等で数える。型が埋まっているかは `SELECT count(*) FILTER (WHERE archetype_id IS NULL), count(*) FROM ranked_team_members;`
(持ち物なしの約30体は NULL のままで正常)。
