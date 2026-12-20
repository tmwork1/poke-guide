// pdb-scraper が公開する ranked-teams.json を ranked_teams / ranked_team_members
// (migrations/010_ranked_teams.sql) に投入する。
//
// 入力は https://github.com/tmwork1/pdb-scraper の data/ranker/derived/ranked-teams.json
// (構築記事の収集・抽出パイプラインは pdb-scraper 側。再生成手順は pdb-scraper の
//  data/ranker/README.md)。DBの中身は常にそのファイルから再現できる状態に保つ。
//
// 使い方:
//   node scripts/db/seed-ranked-teams.mjs [source] [--force]
//   node scripts/db/seed-ranked-teams.mjs --reset-sync
//     source  URL またはローカルパス。省略時は env RANKED_TEAMS_SOURCE、それも無ければ
//             上記の raw.githubusercontent.com の main(DEFAULT_SOURCE)。
//             例: ../pdb-scraper/data/ranker/derived/ranked-teams.json
//     --force 前回投入と同じ内容でも投入する。
//     --reset-sync 入力を取得せず、data_sync_state の key='ranked-teams' の行だけ削除して終了する。
//             seed 後のバックフィル等が失敗したとき、次回実行で再投入させるために使う。
//
// 変化なしスキップ: 取得した本文の sha256 を data_sync_state (migrations/034) の
// key='ranked-teams' に記録し、同じなら何もせず終了する(exit 0)。ハッシュの更新は
// seed と同じトランザクションで行う。GITHUB_OUTPUT があれば seeded=true|false を書き出す
// (.github/workflows/sync-ranked-teams.yml が後続ステップの要否に使う)。
//
// 注意: メンバーは DELETE→INSERT で入れ替えるため ranked_team_members.archetype_id は
// 投入のたびに NULL に戻る。投入したら scripts/db/backfill-ranked-archetypes.mjs を回すこと。
//
// 冪等: (season, rule, rank) で upsert し、メンバーはチーム単位で全DELETE→全INSERT。
// 1041チーム×6体=6252行と小さいため、全体を1トランザクションで流す。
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

const DEFAULT_SOURCE = 'https://raw.githubusercontent.com/tmwork1/pdb-scraper/main/data/ranker/derived/ranked-teams.json';
const SYNC_KEY = 'ranked-teams';

const args = process.argv.slice(2);
const force = args.includes('--force');
const resetSync = args.includes('--reset-sync');
const source = args.find((a) => !a.startsWith('--')) ?? process.env.RANKED_TEAMS_SOURCE ?? DEFAULT_SOURCE;

async function loadSource(src) {
  if (/^https?:\/\//.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`failed to fetch ${src}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  return fs.readFile(path.resolve(process.cwd(), src));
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
  const raw = await loadSource(source);
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const doc = JSON.parse(raw.toString('utf8'));
  const teams = doc.teams;
  console.log(`loaded ${teams.length} teams from ${source} (sha256 ${sha256.slice(0, 12)})`);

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
           (season, season_number, rule, rank, rating, trainer_name,
            article_url, article_title, article_host, source_updated_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
         ON CONFLICT (season, rule, rank) DO UPDATE SET
           season_number = EXCLUDED.season_number,
           rating = EXCLUDED.rating,
           trainer_name = EXCLUDED.trainer_name,
           article_url = EXCLUDED.article_url,
           article_title = EXCLUDED.article_title,
           article_host = EXCLUDED.article_host,
           source_updated_at = EXCLUDED.source_updated_at,
           updated_at = now()
         RETURNING id`,
        [t.season, t.season_number, t.rule, t.rank, t.rating, t.trainer_name,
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
