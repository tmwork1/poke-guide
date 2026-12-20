# rankerパイプライン: 同順位タイのチームが黙って1件消える不具合

> **ステータス: 対応済み(2026-12-20)。以下の経緯は対応前の記録。**
>
> ## 解決内容
> - **pdb-scraper**: 同順位のチームがあるときだけ、チームキーに編成由来の CRC 接尾辞を付ける(例 `M5_00767_dfc5b141`)。同順位が無い既存キー(`M5_00767` 形式)は変わらないので、既存の LLM キャッシュは再抽出にならない。`season{NN}_single.json` では同順位チームが同じ `rank` の要素として複数並ぶ。
> - **poke-guide**: `ranked_teams` に `tie_no`(同順位内の連番、1始まり)を追加し、一意制約を `UNIQUE (season, rule, rank, tie_no)` に変更(`migrations/035_ranked_teams_tie_no.sql`)。`scripts/db/seed-ranked-teams.mjs` がファイル内の出現順で `tie_no` を振り、`ON CONFLICT` の対象も新制約にした。`src/lib/ranked-teams.ts` のページング順序は `rank` の次に `id` を足して固定(同順位でページ境界が揺れない)。アプリ側の他の参照は `ranked_teams.id` 基準で、(season, rank) を一意とみなす箇所は無かった。
> - **本番反映の注意**: 035 の本番適用と seed スクリプトの更新は同時に行うこと。`sync-ranked-teams.yml` は migrate を実行しないため、035 を先に(または同時に)本番へ適用しないと、新 seed の `ON CONFLICT` が一致する一意制約を見つけられず失敗する(トランザクションごと戻るのでデータは壊れない)。逆に 035 だけ先に適用しても旧 seed は `(season, rule, rank)` の制約が無いため失敗する。
> - 検証はローカルの使い捨て DB で実施: 全 migration 適用、034 までの状態へ旧 seed 投入後に 035 を適用して既存行が不変、同順位2チームの投入と `--force` 再投入で行数不変、035 の再実行が冪等。
> **注記(2026-12-20)**: 本文中の `scripts/ranker/` と `docs/ranker/` は [tmwork1/pdb-scraper](https://github.com/tmwork1/pdb-scraper) リポジトリへ移設済み(`scripts/ranker/` → `ranker/`、`docs/ranker/` → `data/ranker/` 相当)。その後 pdb-scraper 側で `ranker/` → `player/`、`data/ranker/` → `data/player/` に改名され、`derived/ranked-teams.json` はシーズン別の `data/player/season{NN}_single.json` に分割された。以下は移設前のパスのまま。

**背景(2026-09-17のセッション)。** `/ranker` でM-5シーズン(シングル・185チーム)を取り込んだ際、
Opusによるダブルチェックで発覚。今回は対応せず、メモを残してセッションを終える。

## 問題

`scripts/ranker/build_ranked_teams.py` の統合処理(`build_ranked_teams()` 内、
`docs/ranker/*.json` を読むループ)で、チームの一意性を次のキーで判定している:

```python
ident = (season, rule, t['rank'])
if ident in seen:
    stats['duplicate_team_skipped'] += 1
    continue
```

公式ランキング(pokedb)はレートが同値のチームに**同じ順位を複数チームへ割り当てる**ことがあり、
この場合 `(season, rule, rank)` が重複するため後発のチームが黙って捨てられる。

M-5では実際に2組が確認されている(rank 767: ブリジュラス軸 vs メタグロス軸 / rank 835:
ビビヨン軸 vs ペリッパー軸)。`stats.duplicate_team_skipped` = 3 のうち2件がこれで、
`s5_single_ranked_teams.json` の185チームのうち183件しか `ranked-teams.json` に入っていない。
(残り1件はM-1〜M4時代からの既知の重複)。

`docs/ranker/derived/articles-index.json` のキー生成(`scripts/ranker/common.py` の
`key_of(season, rank)`)も同じ `(season, rank)` 方式なので、同順位タイのチームは
**記事も1本しか紐づけられない**構造になっている。どちらのチームの記事が採用されるかは
記事索引の生成順(HTML内の出現順)に依存し、決定的ではあるが意図した割り当てではない。

## 影響範囲

- `build_ranked_teams.py`: `ident` のキー生成、`seen` セット
- `scripts/ranker/common.py`: `key_of()`(記事キャッシュキー)
- `scripts/ranker/extract_articles.py`: 記事索引生成(`(season, rank)` で1エントリに畳み込んでいる箇所)
- `scripts/ranker/make_tasks.py` / タスクファイル命名(`<KEY>.md` が `M{n}_{rank:05d}` 形式)
- 既存の `docs/ranker/derived/ranked-teams.json` 内の `llm/*.json` キャッシュファイル名
  (`C:\Users\tmtmp\ranker-cache\llm\` 配下、リポジトリ外)も同キー方式

キーを `(season, rule, rank)` から `(season, rule, rank, 同順位内の連番)` のように拡張する場合、
articles-index・タスクファイル名・LLMキャッシュのキー生成をまとめて変更する必要があり、
過去に生成済みのキャッシュ(`M{n}_{rank:05d}.md` 形式のファイル名)との後方互換も考慮しないと、
既存のllmキャッシュがすべて再抽出対象になってしまう(コスト大)。

## 当時の対応方針案(未着手時のメモ。実際の方式は上の「解決内容」)

1. pokedbの生JSON側で同順位タイをどう区別できるか確認する(チーム内の並び順、レートの小数点以下、
   トレーナー名など、rank以外に安定した一意キーがあるか)。
2. 一意キーが取れるなら `(season, rule, rank)` に加えてそれを使う。取れないなら
   「同じrankの中でJSON内の出現順」を連番として使う(決定的だが、pokedb側の並び順が変わると
   キーが振り直しになりキャッシュが無効化される点に注意)。
3. 既存の `llm/*.json` キャッシュ(M1〜M5、900件超)の再抽出コストを避けるため、
   キー変更は「新たに重複が検出された場合のみ2件目以降に連番を振る」形にして、
   既存キーへの影響を最小化する設計が望ましい。

## 優先度

M-5時点での実害は185件中2件(約1%)。次シーズン以降も同程度の頻度で起こりうるが、
`/ranker` を回すたびに`stats.duplicate_team_skipped`をP6で確認すれば見逃しはしない。
緊急度は低いが、シーズンを重ねるごとに欠落チームが積み上がる点は留意。
