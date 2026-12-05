#!/usr/bin/env node
// OP.GG single-battle usage snapshot (tmwork1/opgg-poke-champ) -> Cloudflare KV. Use --local for Miniflare's local KV.
//
// OP.GG のスクレイピングは独立リポジトリ tmwork1/opgg-poke-champ に移した。あちらが毎日 JST 4:00 に
// data/latest.json(1種族1行のスナップショット)をコミットするので、ここではそれを読んで
// src/lib/opgg-usage.ts が読む KV のキー構造へ変換・公開するだけにする。
// HTML 解析・種族名の正規化(opgg-champions-pokemon-map.json)は opgg-poke-champ 側の責務。
//
// KV のキー構造(変更しない):
//   current                                   -> { manifestVersion, publishedAt }
//   <version>:seasons                         -> シーズン一覧 (schemaVersion: 2)
//   <version>:season:<dir>:list               -> 全種族のシングルデータ (schemaVersion: 1)
//   <version>:season:<dir>:pokemon:<slug>     -> 1種族 (schemaVersion: 3)
// current ポインタの差し替えが公開のコミット点。旧バージョンのキーはロールバック用に残る。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const SOURCE = 'https://raw.githubusercontent.com/tmwork1/opgg-poke-champ/main/data/latest.json';
const NAMESPACE = process.env.OPGG_USAGE_NAMESPACE_ID ?? 'f165418c82fa4eac9dff837ddaa8e4ab';
const execFile = promisify(execFileCallback);

function options(argv) {
  const result = { source: SOURCE, local: false, movesOut: null, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') {
      console.log('Usage: npm run fetch:opgg-champions-usage -- [--local] [--source url|path] [--force] [--moves-out path]');
      console.log('--source defaults to ' + SOURCE + ' (a local file path or another date\'s data/YYYY-MM-DD.json URL also works).');
      console.log('--force publishes even if the same snapshot is already published.');
      console.log('--moves-out writes { pokemon: { name: [move...] } } for scripts/opgg/update-learnset-supplement.mjs.');
      console.log('--local uses Miniflare local KV (OPGG_USAGE) and does not require Cloudflare credentials.');
      console.log('Without --local, requires CLOUDFLARE_API_TOKEN (Workers KV Storage:Edit) and CLOUDFLARE_ACCOUNT_ID.');
      process.exit(0);
    }
    if (flag === '--local') { result.local = true; continue; }
    if (flag === '--force') { result.force = true; continue; }
    const key = { '--source': 'source', '--moves-out': 'movesOut' }[flag];
    const value = argv[++i];
    if (!key || !value) throw new Error('Invalid option: ' + flag);
    result[key] = value;
  }
  return result;
}

async function loadSnapshot(source) {
  if (!/^https?:\/\//.test(source)) return JSON.parse(await readFile(source, 'utf8'));
  const res = await fetch(source, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ': ' + source);
  return res.json();
}

function validate(snapshot) {
  if (snapshot?.schemaVersion !== 1) throw new Error('Unsupported snapshot schemaVersion: ' + snapshot?.schemaVersion);
  if (snapshot.format !== 'single') throw new Error('Unsupported snapshot format: ' + snapshot.format);
  if (typeof snapshot.season?.id !== 'string') throw new Error('Snapshot season id is missing.');
  if (!Array.isArray(snapshot.pokemon) || !snapshot.pokemon.length) throw new Error('Snapshot has no Pokemon.');
  for (const entry of snapshot.pokemon) {
    if (typeof entry?.slug !== 'string' || typeof entry.name !== 'string' || typeof entry.single !== 'object' || !entry.single) throw new Error('Malformed snapshot entry: ' + JSON.stringify(entry)?.slice(0, 120));
  }
}

function seasonDir(id) { return 'id-' + Buffer.from(id).toString('base64url'); }
function version() { return 'v' + Date.now() + '-' + crypto.randomUUID().slice(0, 8); }

function kv() {
  const token = process.env.CLOUDFLARE_API_TOKEN; const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.');
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/storage/kv/namespaces/' + NAMESPACE;
  async function request(path, init = {}) {
    const res = await fetch(base + path, { ...init, headers: { authorization: 'Bearer ' + token, ...init.headers } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('KV ' + (init.method ?? 'GET') + ' ' + path + ' failed: ' + res.status + ' ' + await res.text());
    return res;
  }
  return {
    getJson: async (key) => { const res = await request('/values/' + encodeURIComponent(key)); return res ? res.json() : null; },
    // bulk 書き込みは 1 リクエスト 10,000 件まで。
    putMany: async (pairs) => {
      for (let i = 0; i < pairs.length; i += 10000) {
        const body = pairs.slice(i, i + 10000).map(([key, value]) => ({ key, value: JSON.stringify(value) }));
        await request('/bulk', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      }
    },
  };
}

function localKv() {
  async function wrangler(args) {
    return execFile('npx', ['wrangler', ...args], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, shell: process.platform === 'win32' });
  }
  return {
    getJson: async (key) => {
      const { stdout } = await wrangler(['kv', 'key', 'get', '--binding', 'OPGG_USAGE', '--local', '--text', key]);
      const value = stdout.trim();
      return value === 'Value not found' ? null : JSON.parse(value);
    },
    putMany: async (pairs) => {
      const directory = await mkdtemp(join(tmpdir(), 'opgg-usage-'));
      const path = join(directory, 'bulk.json');
      try {
        await writeFile(path, JSON.stringify(pairs.map(([key, value]) => ({ key, value: JSON.stringify(value) }))), 'utf8');
        await wrangler(['kv', 'bulk', 'put', '--binding', 'OPGG_USAGE', '--local', path]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

async function main() {
  const config = options(process.argv.slice(2)); const storage = config.local ? localKv() : kv();
  const snapshot = await loadSnapshot(config.source); validate(snapshot);
  const seasonId = snapshot.season.id; const directory = seasonDir(seasonId);
  console.log('Snapshot ' + snapshot.date + ' (fetched ' + snapshot.fetchedAt + '), season ' + seasonId + ', ' + snapshot.pokemon.length + ' Pokemon.');

  const current = await storage.getJson('current');
  const currentManifest = current?.manifestVersion ? await storage.getJson(current.manifestVersion + ':seasons') : null;
  const old = Array.isArray(currentManifest?.seasons) ? currentManifest.seasons : [];
  const published = old.find((entry) => entry?.id === seasonId);
  if (!config.force && published?.sourceFetchedAt && published.sourceFetchedAt === snapshot.fetchedAt) {
    console.log('Snapshot is already published as ' + published.version + '. Skipping (use --force to republish).');
  } else {
    const nextVersion = version(); const publishedAt = new Date().toISOString();
    // 種族ごとのキーの fetchedAt はスナップショットの取得時刻にする(旧形式では種族ページの取得時刻だった)。
    const listPokemon = snapshot.pokemon.map(({ slug, name, rank, single }) => ({ slug, name, rank, single }));
    const pairs = listPokemon.map(({ slug, name, single }) => [nextVersion + ':season:' + directory + ':pokemon:' + slug, { schemaVersion: 3, fetchedAt: snapshot.fetchedAt, name, formats: { single } }]);
    pairs.push([nextVersion + ':season:' + directory + ':list', { schemaVersion: 1, fetchedAt: publishedAt, pokemon: listPokemon }]);
    const season = { id: seasonId, label: snapshot.season.label ?? seasonId, directory, version: nextVersion, fetchedAt: publishedAt, sourceFetchedAt: snapshot.fetchedAt, isCurrent: true, collectionMode: 'current-snapshot', pokemon: listPokemon.map(({ slug, name, rank }) => ({ slug, name, rank })) };
    // スナップショットは常に取得時点の現行シーズンなので、そのシーズンを current にする。過去シーズンのエントリは残す。
    pairs.push([nextVersion + ':seasons', { schemaVersion: 2, currentSeasonId: seasonId, seasons: [...old.filter((entry) => entry?.id !== seasonId), season].map((entry) => ({ ...entry, isCurrent: entry.id === seasonId })) }]);
    await storage.putMany(pairs);
    // The final pointer swap is the atomic commit; older versions remain for rollback.
    await storage.putMany([['current', { schemaVersion: 1, manifestVersion: nextVersion, publishedAt }]]);
    console.log('Published ' + listPokemon.length + ' Pokemon records as ' + nextVersion + '.');
  }

  // learnset 補完(scripts/opgg/update-learnset-supplement.mjs)用に採用技だけを書き出す。KV 公開とは独立させ、補完側の失敗で使用率公開を止めない。
  if (config.movesOut) { await writeFile(config.movesOut, JSON.stringify({ pokemon: Object.fromEntries(snapshot.pokemon.map(({ name, single }) => [name, (single.moves ?? []).map((move) => move.name)])) }), 'utf8'); console.log('Wrote OP.GG moves to ' + config.movesOut + '.'); }
}
main().catch((error) => { console.error('Publish failed: ' + error.message); process.exitCode = 1; });
