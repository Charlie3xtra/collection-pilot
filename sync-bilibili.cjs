const { chromium } = require('playwright-core');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

process.umask(0o077);
const root = __dirname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
let context;
let lock;
const started = now();
const report = { platform: 'bilibili', started, scope: 'user-created-favorites', status: 'running' };
function saveReport() {
  const temporary = path.join(root, 'last-run.json.tmp');
  fs.writeFileSync(temporary, JSON.stringify(report, null, 2));
  fs.renameSync(temporary, path.join(root, 'last-run.json'));
  fs.appendFileSync(path.join(root, 'runs.jsonl'), JSON.stringify(report) + '\n');
}
async function main() {
  try { lock = fs.openSync(path.join(root, 'sync.lock'), 'wx'); }
  catch (error) { throw new Error('Another run or stale sync.lock exists; inspect before retrying.'); }
  fs.writeFileSync(lock, String(process.pid));
  context = await chromium.launchPersistentContext(path.join(root, 'headless-profile'), {
    executablePath: '/usr/bin/chromium', headless: true,
    args: ['--disable-gpu', '--disable-dev-shm-usage'], timeout: 20000,
  });
  async function get(endpoint, params = {}) {
    const url = new URL(endpoint, 'https://api.bilibili.com');
    Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
    const response = await context.request.get(url.href, {
      timeout: 20000, headers: { Referer: 'https://www.bilibili.com/' },
    });
    if (!response.ok()) throw new Error(`HTTP ${response.status()} for ${endpoint}`);
    const json = await response.json();
    if (json.code !== 0) throw new Error(`Platform code ${json.code} for ${endpoint}`);
    return json.data;
  }
  const auth = await get('/x/web-interface/nav');
  if (!auth?.isLogin) throw new Error('LOGIN_REQUIRED');
  // Private cookie snapshot for same-platform read-only investigation requests.
  // Never include this file in public exports or agent material payloads.
  await context.storageState({path:path.join(root,'research-cookies-bilibili.json')});
  fs.chmodSync(path.join(root,'research-cookies-bilibili.json'),0o600);
  report.loginVerified = true;
  const cookie = (await context.cookies('https://www.bilibili.com')).find(c => c.name === 'SESSDATA');
  report.cookieExpires = cookie?.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null;
  const foldersData = await get('/x/v3/fav/folder/created/list-all', { up_mid: auth.mid });
  if (!Array.isArray(foldersData?.list)) throw new Error('Unexpected folder list; refusing to treat it as empty.');
  const collected = new Map();
  const folderReports = [];
  for (const folder of foldersData.list) {
    const seen = new Set();
    let page = 1;
    while (true) {
      await sleep(1000);
      const data = await get('/x/v3/fav/resource/list', {
        media_id: folder.id, pn: page, ps: 20, order: 'mtime', platform: 'web',
      });
      const rows = data?.medias;
      if (!Array.isArray(rows) && !(rows === null && data?.info?.media_count === 0)) {
        throw new Error(`Unexpected media list for folder ${folder.id}`);
      }
      for (const item of rows || []) {
        if (!Number.isInteger(item.id) || !Number.isInteger(item.type)) throw new Error('Missing stable item identity');
        const key = `bilibili:${item.type}:${item.id}`;
        seen.add(key);
        if (!collected.has(key)) collected.set(key, { key, raw: item, folders: [] });
        collected.get(key).folders.push({ id: folder.id, title: folder.title });
      }
      if (!data.has_more) break;
      if (!rows?.length || page > Math.ceil(folder.media_count / 20) + 5) throw new Error('Pagination incomplete or unexpected');
      page += 1;
    }
    const detailCount = seen.size;
    await sleep(1000);
    const identities = await get('/x/v3/fav/resource/ids', {media_id: folder.id, platform: 'web'});
    if (!Array.isArray(identities)) throw new Error('Unexpected full identity list');
    for (const identity of identities) {
      if (!Number.isInteger(identity.id) || !Number.isInteger(identity.type)) throw new Error('Invalid full-list identity');
      const key = `bilibili:${identity.type}:${identity.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        if (!collected.has(key)) collected.set(key, {
          key, raw: {...identity, title: '[详情暂不可用]', _detailMissing: true}, folders: [],
        });
        collected.get(key).folders.push({id: folder.id, title: folder.title});
      }
    }
    folderReports.push({ id: folder.id, title: folder.title, expected: folder.media_count, fetched: seen.size, detailsReturned: detailCount, pages: page });
    console.log(JSON.stringify({ event: 'folder-read', ...folderReports.at(-1) }));
  }
  const db = new DatabaseSync(path.join(root, 'collections.sqlite'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS items (
      key TEXT PRIMARY KEY, platform TEXT NOT NULL, title TEXT NOT NULL,
      url TEXT, author TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
      raw_json TEXT NOT NULL, source_folders_json TEXT NOT NULL,
      analysis_status TEXT NOT NULL DEFAULT 'pending'
    );`);
    const exists = db.prepare('SELECT key,raw_json FROM items WHERE key = ?');
    const insert = db.prepare('INSERT INTO items (key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES (?,?,?,?,?,?,?,?,?)');
    const update = db.prepare('UPDATE items SET last_seen = ? WHERE key = ?');
    const restore = db.prepare('UPDATE items SET title=?,url=?,author=?,raw_json=?,analysis_status=? WHERE key=?');
    let added = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const {key, raw, folders} of collected.values()) {
        const bvid = raw.bvid || raw.bv_id;
        const url = bvid && raw.type === 2 ? `https://www.bilibili.com/video/${bvid}` : raw.link || null;
        const previous = exists.get(key);
        if (previous) {
          update.run(started, key);
          if (JSON.parse(previous.raw_json)._detailMissing && !raw._detailMissing) {
            restore.run(raw.title || '', url, raw.upper?.name || '', JSON.stringify(raw), raw.attr ? 'source_unavailable' : 'pending', key);
          }
          continue;
        }
        insert.run(key, 'bilibili', raw.title || '', url, raw.upper?.name || '', started, started, JSON.stringify(raw), JSON.stringify(folders));
        added += 1;
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const total = db.prepare('SELECT count(*) AS n FROM items').get().n;
    const items = db.prepare('SELECT key,platform,title,url,author,first_seen,analysis_status,raw_json FROM items ORDER BY first_seen DESC,key').all();
    const exported = items.map(({ raw_json, ...item }) => {
      const raw = JSON.parse(raw_json);
      return {...item, duration: raw.duration, originalFavoriteTime: raw.fav_time, description: raw.intro, cover: raw.cover, unavailable: Boolean(raw.attr), detailsMissing: Boolean(raw._detailMissing)};
    });
    fs.writeFileSync(path.join(root, 'collections.json.tmp'), JSON.stringify(exported, null, 2));
    fs.renameSync(path.join(root, 'collections.json.tmp'), path.join(root, 'collections.json'));
    Object.assign(report, {
      status: folderReports.every(f => f.expected === f.fetched) ? (exported.some(i => i.detailsMissing) ? 'success_with_gaps' : 'success') : 'partial',
      folders: folderReports, fetchedUnique: collected.size, added, alreadyStored: collected.size - added,
      storedTotal: total, unavailable: exported.filter(i => i.unavailable).length,
      detailsMissing: exported.filter(i => i.detailsMissing).length,
      finished: now(),
    });
    saveReport();
    console.log(JSON.stringify(report));
    if (report.status === 'partial') process.exitCode = 2;
  } finally { db.close(); }
}
main().catch(error => {
  Object.assign(report, {status: 'failed', error: error.message, finished: now()});
  saveReport(); console.error(JSON.stringify(report)); process.exitCode = 1;
}).finally(async () => {
  if (context) await context.close();
  if (lock !== undefined) { fs.closeSync(lock); fs.unlinkSync(path.join(root, 'sync.lock')); }
});
