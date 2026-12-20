// pdb-scraper が公開するシーズン×ルール別の上位チーム JSON(season01_single.json …)を
// ranked_teams / ranked_team_members (migrations/010_ranked_teams.sql) に投入する。
//
// 入力は https://github.com/tmwork1/pdb-scraper の data/player/season{NN}_{rule}.json
// (構築記事の収集・抽出パイプラインは pdb-scraper 側。再生成手順は pdb-scraper の
//  data/player/README.md)。DBの中身は常にそのファイル群から再現できる状態に保つ。
//
// 各ファイルはヘッダー(season=1, season_name='M-1', rule=0|1, updated_at, ev_scale)と
// teams 配列を持つ。ヘッダーから DB 列を復元する:
//   season = season_name / season_number = season / rule = 0→'シングル' 1→'ダブル' /
//   source_updated_at = updated_at
//
// 使い方:
//   node scripts/db/seed-ranked-teams.mjs [source] [--force]
//   node scripts/db/seed-ranked-teams.mjs --reset-sync
//     source  ディレクトリまたはベースURL(末尾スラッシュ有無どちらも可)。省略時は
//             env RANKED_TEAMS_SOURCE、それも無ければ上記リポジトリ main の
//             data/player(DEFAULT_SOURCE)。season01_single.json から順に読み、
//             無い(HTTP 404 / ファイル無し)ところで終了する。1本も無い、または
//             404 以外の読込エラーは失敗。
//             例: ../pdb-scraper/data/player
//     --force 前回投入と同じ内容でも投入する。
//     --reset-sync 入力を取得せず、data_sync_state の key='ranked-teams' の行だけ削除して終了する。
//             seed 後のバックフィル等が失敗したとき、次回実行で再投入させるために使う。
//
// 変化なしスキップ: 読んだ全ファイルのファイル名と本文から1つの sha256 を作り、
// data_sync_state (migrations/034) の key='ranked-teams' に記録し、同じなら何もせず終了する
// (exit 0)。ハッシュの更新は seed と同じトランザクションで行う。GITHUB_OUTPUT があれば
// seeded=true|false を書き出す(.github/workflows/sync-ranked-teams.yml が後続ステップの要否に使う)。
//
// 注意: メンバーは DELETE→INSERT で入れ替えるため ranked_team_members.archetype_id は
// 投入のたびに NULL に戻る。投入したら scripts/db/backfill-ranked-archetypes.mjs を回すこと。
//
// 冪等: (season, rule, rank, tie_no) で upsert し(tie_no は同順位内の連番。migrations/035)、メンバーはチーム単位で全DELETE→全INSERT。
// 1447チーム×6体と小さいため、全シーズンを1トランザクションで流す。
import crypto from 'crypto';
import fs from 'fs/promises';
import { appendFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL not set. Export it (local default: postgresql://postgres:postgres@127.0.0.1:54322/postgres).');
  process.exit(1);
}

const DEFAULT_SOURCE = 'https://raw.githubusercontent.com/tmwork1/pdb-scraper/main/data/player';
const SYNC_KEY = 'ranked-teams';

const args = process.argv.slice(2);
const force = args.includes('--force');
const resetSync = args.includes('--reset-sync');
const source = args.find((a) => !a.startsWith('--')) ?? process.env.RANKED_TEAMS_SOURCE ?? DEFAULT_SOURCE;

const RULE_NAMES = { 0: 'シングル', 1: 'ダブル' };

// 見つからない(HTTP 404 / ENOENT)ときは null、それ以外の失敗は例外。
async function loadFile(src, name) {
  if (/^https?:\/\//.test(src)) {
    const url = `${src.replace(/\/+$/, '')}/${name}`;
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`failed to fetch ${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  try {
    return await fs.readFile(path.resolve(process.cwd(), src, name));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// season01_single.json, season02_single.json … を順に読み、無いところで止める。
// 読んだ全ファイルを1つの sha256 にまとめる(ファイル名と本文を順に混ぜる)。
async function loadAll(src) {
  const hash = crypto.createHash('sha256');
  const files = [];
  for (let n = 1; ; n++) {
    const name = `season${String(n).padStart(2, '0')}_single.json`;
    const raw = await loadFile(src, name);
    if (raw === null) break;
    hash.update(name + '\n');
    hash.update(raw);
    hash.update('\n');
    files.push({ name, doc: JSON.parse(raw.toString('utf8')) });
  }
  if (files.length === 0) throw new Error(`no season files found at ${src} (season01_single.json)`);
  return { files, sha256: hash.digest('hex') };
}

// ヘッダーから従来の DB 値を復元して、チーム単位の行にする。
function flatten({ name, doc }) {
  const ruleName = RULE_NAMES[doc.rule];
  if (!ruleName) throw new Error(`${name}: unknown rule ${JSON.stringify(doc.rule)}`);
  if (!doc.season_name || doc.season == null || !Array.isArray(doc.teams)) {
    throw new Error(`${name}: header missing season/season_name/teams`);
  }
  // レート同値の別チームは同じ rank で並ぶ。ファイル内の出現順に連番を振って両方残す。
  const countByRank = new Map();
  const nextTieNo = (rank) => {
    const n = (countByRank.get(rank) ?? 0) + 1;
    countByRank.set(rank, n);
    return n;
  };
  return doc.teams.map((t) => ({
    ...t,
    tie_no: nextTieNo(t.rank),
    season: doc.season_name,
    season_number: doc.season,
    rule: ruleName,
    source_updated_at: doc.updated_at,
  }));
}

function setOutput(seeded) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `seeded=${seeded}\n`);
}

async function resetSyncState() {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const res = await client.query('DELETE FROM data_sync_state WHERE key = $1', [SYNC_KEY]);
    console.log(`data_sync_state '${SYNC_KEY}' を削除 (${res.rowCount}行)。次回実行で再投入される`);
  } finally {
    await client.end();
  }
}

async function main() {
  if (resetSync) {
    await resetSyncState();
    return;
  }
  const { files, sha256 } = await loadAll(source);
  const teams = files.flatMap(flatten);
  console.log(`loaded ${teams.length} teams from ${files.length} files at ${source} (sha256 ${sha256.slice(0, 12)})`);

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    if (!force) {
      const prev = await client.query('SELECT content_sha256 FROM data_sync_state WHERE key = $1', [SYNC_KEY]);
      if (prev.rows[0]?.content_sha256 === sha256) {
        console.log('ranked-teams: 前回投入と同じ内容のためスキップ (--force で強制)');
        setOutput(false);
        return;
      }
    }
    await client.query('BEGIN');
    let memberCount = 0;
    let issueCount = 0;
    for (const t of teams) {
      const { rows } = await client.query(
        `INSERT INTO ranked_teams
           (season, season_number, rule, rank, tie_no, rating, trainer_name,
            article_url, article_title, article_host, source_updated_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
         ON CONFLICT (season, rule, rank, tie_no) DO UPDATE SET
           season_number = EXCLUDED.season_number,
           rating = EXCLUDED.rating,
           trainer_name = EXCLUDED.trainer_name,
           article_url = EXCLUDED.article_url,
           article_title = EXCLUDED.article_title,
           article_host = EXCLUDED.article_host,
           source_updated_at = EXCLUDED.source_updated_at,
           updated_at = now()
         RETURNING id`,
        [t.season, t.season_number, t.rule, t.rank, t.tie_no, t.rating, t.trainer_name,
          t.article_url, t.article_title, t.article_host, t.source_updated_at]
      );
      const teamId = rows[0].id;

      // upsert 時に前回のメンバーが残らないよう、チーム単位で入れ替える。
      // ranked_team_member_extraction_issues (migrations/026) は
      // ranked_team_member_id への ON DELETE CASCADE を持つので、ここで明示的に
      // DELETE しなくても古いissue行は連動して消える。
      await client.query('DELETE FROM ranked_team_members WHERE ranked_team_id = $1', [teamId]);
      for (const m of t.members) {
        const { rows: memberRows } = await client.query(
          `INSERT INTO ranked_team_members
             (ranked_team_id, slot, dex_no, form_no, species_name, form_name, species_key,
              type1, type2, category, item_name, tera_type, nature, ability,
              move_names, evs, extraction_source, extraction_confidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           RETURNING id`,
          [teamId, m.slot, m.dex_no, m.form_no, m.species_name, m.form_name, m.species_key,
            m.type1, m.type2, m.category, m.item_name, m.tera_type, m.nature, m.ability,
            m.move_names, m.evs, m.extraction_source, m.extraction_confidence]
        );
        memberCount++;

        for (const iss of m.extraction_issues ?? []) {
          await client.query(
            `INSERT INTO ranked_team_member_extraction_issues
               (ranked_team_member_id, field, reason_code, detail)
             VALUES ($1,$2,$3,$4)`,
            [memberRows[0].id, iss.field, iss.reason_code, iss.detail]
          );
          issueCount++;
        }
      }
    }
    await client.query(
      `INSERT INTO data_sync_state (key, content_sha256, synced_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET content_sha256 = EXCLUDED.content_sha256, synced_at = now()`,
      [SYNC_KEY, sha256]
    );
    await client.query('COMMIT');
    setOutput(true);
    console.log(`seeded ${teams.length} teams / ${memberCount} members / ${issueCount} extraction issues`);

    const stats = await client.query(`
      SELECT
        (SELECT count(*) FROM ranked_teams) AS teams,
        (SELECT count(*) FROM ranked_teams WHERE article_url IS NOT NULL) AS teams_with_article,
        (SELECT count(*) FROM ranked_team_members) AS members,
        (SELECT count(*) FROM ranked_team_members WHERE move_names IS NOT NULL) AS members_with_moves,
        (SELECT count(*) FROM ranked_team_members WHERE evs IS NOT NULL) AS members_with_evs,
        (SELECT count(*) FROM ranked_team_members WHERE species_key IS NULL) AS members_without_species_key,
        (SELECT count(*) FROM ranked_team_member_extraction_issues) AS extraction_issues
    `);
    console.table(stats.rows);

    const issuesByReason = await client.query(`
      SELECT reason_code, count(*) AS n
      FROM ranked_team_member_extraction_issues
      GROUP BY reason_code
      ORDER BY n DESC
    `);
    console.table(issuesByReason.rows);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(99);
});
