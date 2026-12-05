#!/usr/bin/env node
// OP.GG single-battle usage tables -> Cloudflare KV. Use --local for Miniflare's local KV.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const ORIGIN = 'https://op.gg';
const BASE = '/ja/pokemon-champions';
const MAP = new URL('../../config/opgg-champions-pokemon-map.json', import.meta.url);
const NAMESPACE = process.env.OPGG_USAGE_NAMESPACE_ID ?? 'f165418c82fa4eac9dff837ddaa8e4ab';
const execFile = promisify(execFileCallback);
const LABEL = { moves: 'わざ', items: '持ち物', abilities: '特性', natures: '性格補正', evs: '努力値', teammates: '選出ポケモン' };
const EVS = [['hp', 'HP'], ['attack', 'こうげき'], ['defense', 'ぼうぎょ'], ['specialAttack', 'とくこう'], ['specialDefense', 'とくぼう'], ['speed', 'すばやさ']];

function options(argv) {
  const result = { limit: Infinity, delayMs: 350, season: null, local: false, movesOut: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') {
      console.log('Usage: npm run fetch:opgg-champions-usage -- [--local] [--season id] [--limit n] [--delay-ms n] [--moves-out path]');
      console.log('--moves-out writes { pokemon: { name: [move...] } } for scripts/opgg/update-learnset-supplement.mjs.');
      console.log('--local uses Miniflare local KV (OPGG_USAGE) and does not require Cloudflare credentials.');
      console.log('Without --local, requires CLOUDFLARE_API_TOKEN (Workers KV Storage:Edit) and CLOUDFLARE_ACCOUNT_ID.');
      process.exit(0);
    }
    if (flag === '--local') { result.local = true; continue; }
    if (flag === '--moves-out') { result.movesOut = argv[++i]; if (!result.movesOut) throw new Error('--moves-out requires a path'); continue; }
    const key = { '--season': 'season', '--limit': 'limit', '--delay-ms': 'delayMs' }[flag];
    const value = argv[++i];
    if (!key || !value) throw new Error('Invalid option: ' + flag);
    result[key] = key === 'season' ? value : Number(value);
    if (key !== 'season' && (!Number.isInteger(result[key]) || result[key] < 1)) throw new Error(flag + ' must be a positive integer');
  }
  return result;
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function get(url) {
  const res = await fetch(url, { headers: { accept: 'text/html,application/xhtml+xml', 'accept-language': 'ja-JP,ja;q=0.9', cookie: '_opbt=sb' } });
  if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ': ' + url);
  return res.text();
}
function text(html) { return html.replace(/<!--.*?-->/gs, '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ').trim(); }
function section(html, label) {
  const start = html.indexOf('>' + label + '</div>');
  if (start < 0) return '';
  const after = start + label.length + 6;
  // 終端は次のセクション見出し。旧マークアップ(text-indigo-50 の見出し)と新マークアップ(data-slot="card-title")の早い方で切る。
  // 2026-12 の OP.GG 改修で旧マーカーが消え、終端が見つからずページ末尾(勝ちやすい相手 等)まで取り込んでいた。
  const ends = [html.indexOf('text-center text-sm font-semibold text-indigo-50">', after), html.indexOf('data-slot="card-title"', after)].filter((index) => index >= 0);
  return html.slice(after, ends.length ? Math.min(...ends) : html.length);
}
function divAt(html, start) {
  const tags = /<\/?div\b[^>]*>/g; tags.lastIndex = start; let depth = 0; let tag;
  while ((tag = tags.exec(html))) { depth += tag[0][1] === '/' ? -1 : 1; if (depth === 0) return html.slice(start, tags.lastIndex); }
  throw new Error('Unclosed usage entry');
}
function cards(html) {
  const result = []; const re = /<div\b(?=[^>]*\bclass="[^"]*\brelative\b[^"\n]*\bgrid\b[^"\n]*\bmin-h-16\b)[^>]*>/g; let match;
  while ((match = re.exec(html))) { const card = divAt(html, match.index); result.push(card); re.lastIndex = match.index + card.length; }
  return result;
}
// OP.GGは0.05%未満を「0%」と表示する。0 は「非公開」ではなく実測値なので、`|| null` で潰さず match 失敗時のみ null にする。
function rankRate(card) { const value = text(card); const rate = value.match(/(\d+(?:\.\d+)?)%/)?.[1]; return { rank: Number(value.match(/^(\d+)\s/)?.[1]) || null, usageRate: rate === undefined ? null : Number(rate) }; }
// 名前の span は 2026-12 の OP.GG 改修で font-semibold → font-medium に変わった。威力等のバッジ内 span(class="truncate" のみ)を拾わないよう font-* 指定は残す。
function label(card) { const match = card.match(/<span\b[^>]*class="[^"]*\btruncate\b[^"]*\bfont-(?:semibold|medium)\b[^"]*"[^>]*>([^<]+)<\/span>/); return match ? text(match[1]) : null; }
// 選出ポケモン(teammates)カードは対象の /pokedex/<slug> へのリンクを持つ。moves/items等のカードは持たないため slug は null になる。
function cardSlug(card) { const match = card.match(new RegExp(BASE.replaceAll('/', '\\/') + '\\/pokedex\\/([^"?#/]+)')); return match ? match[1] : null; }
// nameMap(opgg-champions-pokemon-map.json)は本来ページ自身の種族名にのみ適用していたが、
// 選出ポケモン欄の種族名はカード内リンクの slug から同じ表記ゆれ(フォルム名の言い回し違い)を持つため、
// ここでも同じ nameMap を適用してjpoke/マスターデータ側の短縮名に揃える。
function entries(html, heading, nameMap) { return cards(section(html, heading)).map((card) => { const slug = cardSlug(card); return { ...rankRate(card), name: (slug && nameMap?.get(slug)) ?? label(card) }; }).filter((entry) => entry.name); }
function evEntries(html) {
  return cards(section(html, LABEL.evs)).map((card) => {
    const values = Object.fromEntries(EVS.map(([key, japanese]) => { const found = card.match(new RegExp('>' + japanese + '</span><span[^>]*>(\\d+)</span>')); return [key, found ? Number(found[1]) : null]; }));
    return { ...rankRate(card), values };
  }).filter((entry) => Object.values(entry.values).some((value) => value !== null));
}
function parse(html, nameMap) {
  const rendered = html.replace(/<!--.*?-->/gs, ' ');
  return { updatedAt: text(rendered.match(/更新日\s*([^<]{1,80})/)?.[1] ?? '') || null, moves: entries(html, LABEL.moves, nameMap), items: entries(html, LABEL.items, nameMap), abilities: entries(html, LABEL.abilities, nameMap), natures: entries(html, LABEL.natures, nameMap), evs: evEntries(html), teammates: entries(html, LABEL.teammates, nameMap) };
}
function name(html) { return text(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '').replace(/^#\d+\s*/, '') || null; }
function slugs(html) { const re = new RegExp(BASE.replaceAll('/', '\\/') + '\\/pokedex\\/([^"?#/]+)', 'g'); return [...new Set([...html.matchAll(re)].map((match) => match[1]))]; }
// tierページの埋め込みJSON(seasons[].formats.single.rankings[])から順位を読む。
// 詳細ページへのリンク出現順は順位の契約ではないため、ここで得たrankを唯一の並び基準にする。
function tierRankings(html) {
  const payload = html.replaceAll('\\"', '"');
  const rankings = new Map();
  for (const match of payload.matchAll(/"rank":(\d+),"key":"([^"]+)"/g)) {
    const rank = Number(match[1]);
    const slug = match[2];
    if (Number.isInteger(rank) && rank > 0 && !rankings.has(slug)) rankings.set(slug, rank);
  }
  return rankings;
}
function seasons(html) {
  const payload = html.replaceAll('\\"', '"');
  const idsMatch = payload.match(/"seasonOptionIds":(\[[^\]]+\])/);
  const currentMatch = payload.match(/"seasons":\[\{"id":"([^"]+)","label":"[^"]+","comparisonLabel"/);
  if (!idsMatch || !currentMatch) throw new Error('Current season was not found in the OP.GG tier payload.');
  const ids = JSON.parse(idsMatch[1]).filter((id) => typeof id === 'string');
  const labels = new Map(ids.map((id) => [id, payload.match(new RegExp('"id":"' + id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '","label":"([^"]+)"'))?.[1] ?? id]));
  return { ids, labels, currentId: currentMatch[1] };
}
function seasonDir(id) { return 'id-' + Buffer.from(id).toString('base64url'); }
function version() { return 'v' + Date.now() + '-' + crypto.randomUUID().slice(0, 8); }
function kv() {
  const token = process.env.CLOUDFLARE_API_TOKEN; const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.');
  const url = (key) => 'https://api.cloudflare.com/client/v4/accounts/' + account + '/storage/kv/namespaces/' + NAMESPACE + '/values/' + encodeURIComponent(key);
  async function request(key, init = {}) {
    const res = await fetch(url(key), { ...init, headers: { authorization: 'Bearer ' + token, ...init.headers } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('KV ' + (init.method ?? 'GET') + ' ' + key + ' failed: ' + res.status + ' ' + await res.text());
    return res;
  }
  return { getJson: async (key) => { const res = await request(key); return res ? res.json() : null; }, putJson: (key, value) => request(key, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }), delete: (key) => request(key, { method: 'DELETE' }) };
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
    putJson: async (key, value) => {
      const directory = await mkdtemp(join(tmpdir(), 'opgg-usage-'));
      const path = join(directory, 'value.json');
      try {
        await writeFile(path, JSON.stringify(value), 'utf8');
        await wrangler(['kv', 'key', 'put', '--binding', 'OPGG_USAGE', '--local', '--path', path, key]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    delete: (key) => wrangler(['kv', 'key', 'delete', '--binding', 'OPGG_USAGE', '--local', key]),
  };
}
async function main() {
  const config = options(process.argv.slice(2)); const storage = config.local ? localKv() : kv();
  const tier = await get(ORIGIN + BASE + '/tier'); const available = seasons(tier);
  config.season ??= available.currentId;
  if (!available.ids.includes(config.season)) throw new Error('--season must be an OP.GG season id from the current tier payload.');
  const rankings = tierRankings(tier);
  const found = slugs(tier)
    .filter((slug) => rankings.has(slug))
    .sort((a, b) => rankings.get(a) - rankings.get(b))
    .slice(0, config.limit);
  if (!found.length) throw new Error('No ranked Pokemon detail URLs found.');
  const directory = seasonDir(config.season); const pendingKey = 'pending:season:' + directory;
  const current = await storage.getJson('current'); const currentManifest = current?.manifestVersion ? await storage.getJson(current.manifestVersion + ':seasons') : null;
  const publishedVersion = currentManifest?.seasons?.find((entry) => entry?.id === config.season)?.version;
  const staged = await storage.getJson(pendingKey);
  const pending = staged?.schemaVersion === 1 && staged.seasonId === config.season && staged.version !== publishedVersion && staged.completed ? staged : { schemaVersion: 1, seasonId: config.season, version: version(), startedAt: new Date().toISOString(), completed: {} };
  await storage.putJson(pendingKey, pending);
  const nameMap = new Map(Object.entries(JSON.parse(await readFile(MAP, 'utf8')).pokemon)); const failures = [];
  console.log('Fetching ' + found.length + ' Pokemon sequentially into ' + pending.version + ' (single only)...');
  for (const [index, slug] of found.entries()) {
    const key = pending.version + ':season:' + directory + ':pokemon:' + slug;
    try {
      const existing = pending.completed[slug] ? await storage.getJson(key) : null;
      if (existing?.schemaVersion === 3 && existing?.formats?.single) { console.log('[' + (index + 1) + '/' + found.length + '] ' + slug + ' already staged'); continue; }
      const html = await get(ORIGIN + BASE + '/pokedex/' + slug); await sleep(config.delayMs);
      const sourceName = name(html); if (!sourceName) throw new Error('Pokemon name was not found in the page.');
      const pokemon = { schemaVersion: 3, fetchedAt: new Date().toISOString(), name: nameMap.get(slug) ?? sourceName, formats: { single: parse(html, nameMap) } };
      await storage.putJson(key, pokemon); pending.completed[slug] = { name: pokemon.name, fetchedAt: pokemon.fetchedAt }; await storage.putJson(pendingKey, pending);
      console.log('[' + (index + 1) + '/' + found.length + '] ' + slug + ' staged');
    } catch (error) { failures.push({ slug, message: error.message }); console.error('[' + (index + 1) + '/' + found.length + '] ' + slug + ' failed: ' + error.message); }
  }
  if (failures.length) throw new Error(failures.length + ' Pokemon could not be staged. Retry to resume ' + pending.version + '. Failed slugs: ' + failures.map(({ slug }) => slug).join(', '));
  const listPokemon = [];
  for (const slug of found) { const value = await storage.getJson(pending.version + ':season:' + directory + ':pokemon:' + slug); if (value?.schemaVersion !== 3 || !value?.formats?.single) throw new Error('Staged data is missing for ' + slug); listPokemon.push({ slug, name: value.name, rank: rankings.get(slug), single: value.formats.single }); }
  const publishedAt = new Date().toISOString();
  await storage.putJson(pending.version + ':season:' + directory + ':list', { schemaVersion: 1, fetchedAt: publishedAt, pokemon: listPokemon });
  const old = Array.isArray(currentManifest?.seasons) ? currentManifest.seasons : [];
  const season = { id: config.season, label: available.labels.get(config.season) ?? config.season, directory, version: pending.version, fetchedAt: publishedAt, isCurrent: config.season === available.currentId, collectionMode: 'current-snapshot', pokemon: listPokemon.map(({ slug, name, rank }) => ({ slug, name, rank })) };
  const manifest = { schemaVersion: 2, currentSeasonId: available.currentId, seasons: [...old.filter((entry) => entry?.id !== config.season), season].map((entry) => ({ ...entry, isCurrent: entry.id === available.currentId })) };
  await storage.putJson(pending.version + ':seasons', manifest);
  // The final pointer swap is the atomic commit; older versions remain for rollback.
  await storage.putJson('current', { schemaVersion: 1, manifestVersion: pending.version, publishedAt });
  await storage.delete(pendingKey);
  console.log('Published ' + found.length + ' Pokemon records as ' + pending.version + '.');
  // learnset 補完(scripts/opgg/update-learnset-supplement.mjs)用に採用技だけを書き出す。KV 公開とは独立させ、補完側の失敗で使用率公開を止めない。
  if (config.movesOut) { await writeFile(config.movesOut, JSON.stringify({ pokemon: Object.fromEntries(listPokemon.map(({ name, single }) => [name, (single.moves ?? []).map((move) => move.name)])) }), 'utf8'); console.log('Wrote OP.GG moves to ' + config.movesOut + '.'); }
}
main().catch((error) => { console.error('Collection failed: ' + error.message); process.exitCode = 1; });
