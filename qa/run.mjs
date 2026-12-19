#!/usr/bin/env node
// Void Swarm QA runner.
// Plays the game in headless Chrome with an autopilot and writes qa/out/report.md + screenshots.
//
//   npm install            (once: playwright + a local copy of three for offline runs)
//   npx playwright install chromium   (once, if no Chrome is installed)
//   npm run qa             (everything)
//   node qa/run.mjs --only=flow --flow-secs=120
//
// Options:
//   --only=flow,boss,weapons   which checks to run (default: all)
//   --flow-secs=240            cap for the full-run check
//   --boss-secs=120            cap per boss kill
//   --weapon-secs=20           time per weapon per scenario
//   --weapons=L,M              only these weapon keys
//   --chrome=/path/to/chrome   use this browser binary (or env CHROME)
//
// Exit code: 0 pass, 1 a check failed, 2 the runner could not start.

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

let chromium;
try { ({ chromium } = await import('playwright')); }
catch { console.error('Playwright is missing. Run: npm install && npx playwright install chromium'); process.exit(2); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'qa', 'out');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? '1']; }));
const ONLY = (args.only || 'flow,boss,weapons').split(',');
const FLOW_SECS = +(args['flow-secs'] || 240);
const BOSS_SECS = +(args['boss-secs'] || 120);
const WEAPON_SECS = +(args['weapon-secs'] || 20);
const WEAPON_FILTER = args.weapons ? args.weapons.split(',') : null;
const LOCAL_THREE = path.join(ROOT, 'node_modules', 'three');

const browser = await chromium.launch({
  executablePath: args.chrome || process.env.CHROME || undefined,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
});

const report = { failures: [], warnings: [], sections: [] };
const fail = m => { report.failures.push(m); console.log('FAIL', m); };
const warn = m => { report.warnings.push(m); console.log('WARN', m); };
const section = (title, md) => report.sections.push(`## ${title}\n\n${md}\n`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- page helpers ----------
async function open(hash) {
  const pg = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  pg.on('pageerror', e => errors.push(e.message));
  pg.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  if (fs.existsSync(LOCAL_THREE)) {
    await pg.route(/cdn\.jsdelivr\.net\/npm\/three@[\d.]+\/(.*)/, r => {
      const f = path.join(LOCAL_THREE, r.request().url().replace(/^.*three@[\d.]+\//, ''));
      return fs.existsSync(f) ? r.fulfill({ path: f, contentType: 'application/javascript' }) : r.continue();
    });
  }
  await pg.route(/fonts\.(googleapis|gstatic)\.com/, r => r.fulfill({ status: 200, body: '' }));
  await pg.goto(pathToFileURL(path.join(ROOT, 'index.html')).href + hash);
  await pg.waitForSelector('#startBtn', { timeout: 30000 });
  await sleep(800);
  await pg.click('#startBtn');
  await pg.waitForFunction(() => window.__vs, null, { timeout: 15000 });
  return { pg, errors };
}

// Autopilot: lines up under the nearest enemy (or the next boss part) at a player's speed, then holds still
// and shoots. It never dodges, so "hits taken" measures how much fire reaches a player who stands and shoots.
// God mode: every hit is counted, then undone, so the run always reaches the end.
async function pilot(pg) {
  await pg.evaluate(() => {
    const v = window.__vs, q = window.__qa = { hits: {}, dmg: {}, last: null, waveOf: () => parseInt(document.getElementById('waveN').textContent) || 1 };
    setInterval(() => {
      if (v.state !== 'playing') { q.last = null; return; }
      const p = v.player;
      if (q.last) {
        const lost = (q.last.h - p.hull) + (q.last.s - p.shield);
        if (lost > .5) { const w = q.waveOf(); q.hits[w] = (q.hits[w] || 0) + 1; q.dmg[w] = (q.dmg[w] || 0) + lost; p.hull = q.last.h; p.shield = q.last.s; }
      }
      if (p.dead) { p.dead = false; p.hull = 100; }
      let t = null;
      for (const e of v.enemies) if (!e.dead && (!t || e.pos.z > t.z)) t = { x: e.pos.x, y: e.pos.y, z: e.pos.z };
      if (!t && v.boss && v.boss.turrets) {
        // the turret the ship can actually line up with (turrets above the play area are out of reach)
        const reach = u => Math.hypot(u.wp.x - Math.max(-14, Math.min(14, u.wp.x)), u.wp.y - Math.max(-8, Math.min(8, u.wp.y)));
        const tt = v.boss.turrets.filter(u => u.alive).sort((a, b) => reach(a) - reach(b) || Math.hypot(a.wp.x - p.x, a.wp.y - p.y) - Math.hypot(b.wp.x - p.x, b.wp.y - p.y))[0];
        t = tt ? { x: tt.wp.x, y: tt.wp.y } : { x: v.boss.g.position.x, y: v.boss.g.position.y };
      }
      if (t) {
        const dx = Math.max(-14, Math.min(14, t.x)) - p.x, dy = Math.max(-8, Math.min(8, t.y)) - p.y, d = Math.hypot(dx, dy), step = 1.25;
        if (d > 1.2) { const m = Math.min(step, d); p.x += dx / d * m; p.y += dy / d * m; }
      }
      q.last = { h: p.hull, s: p.shield };
    }, 50);
  });
}
const shot = (pg, name) => pg.screenshot({ path: path.join(OUT, name + '.jpg'), type: 'jpeg', quality: 70 });
const fps = pg => pg.evaluate(() => parseInt(document.getElementById('fps').textContent) || 0);

// ---------- 1. full run ----------
async function flow() {
  const { pg, errors } = await open('#test');
  await pilot(pg);
  const t0 = Date.now(), shops = [], waveAt = {}, fpsLog = [];
  let lastWave = 0, lastProgress = Date.now(), n = 0, end = null;
  while ((Date.now() - t0) / 1000 < FLOW_SECS) {
    await sleep(1000);
    const s = await pg.evaluate(() => ({ st: window.__vs.state, w: parseInt(document.getElementById('waveN').textContent) || 1, c: window.__vs.crystals, ov: document.getElementById('ovT').textContent }));
    const el = Math.round((Date.now() - t0) / 1000);
    if (s.w !== lastWave) { waveAt[s.w] = el; lastWave = s.w; lastProgress = Date.now(); }
    if (s.st === 'playing') fpsLog.push(await fps(pg));
    if (s.st === 'shop') { shops.push({ wave: s.w, crystals: s.c }); await shot(pg, `flow-shop-${shops.length}`); await pg.keyboard.press('Enter'); lastProgress = Date.now(); }
    if (s.st === 'over') { end = s.ov; await shot(pg, 'flow-end'); break; }
    if (el >= (n + 1) * 30) { n++; await shot(pg, `flow-${String(el).padStart(3, '0')}s`); }
    if (Date.now() - lastProgress > 100000) { fail(`full run: stuck on wave ${s.w} for 100 s`); break; }
  }
  const q = await pg.evaluate(() => ({ hits: window.__qa.hits, dmg: window.__qa.dmg, score: window.__vs.score, kills: window.__vs.stats ? window.__vs.stats.kills : null }));
  const elapsed = Math.round((Date.now() - t0) / 1000);
  if (errors.length) fail(`full run: ${errors.length} page errors, first: ${errors[0]}`);
  if (!end) warn(`full run: did not finish in ${FLOW_SECS} s (reached wave ${lastWave})`);
  const avgFps = fpsLog.length ? Math.round(fpsLog.reduce((a, b) => a + b, 0) / fpsLog.length) : 0;
  const waves = Object.keys(waveAt).map(Number).sort((a, b) => a - b);
  const rows = waves.map((w, i) => {
    const t1 = waveAt[w], t2 = i + 1 < waves.length ? waveAt[waves[i + 1]] : elapsed;
    return `| ${w} | ${t2 - t1} | ${q.hits[w] || 0} | ${Math.round(q.dmg[w] || 0)} |`;
  });
  let md = `Result: **${end || 'not finished'}** after ${elapsed} s. Score ${q.score}. Average FPS while playing: ${avgFps}.\n\n`;
  md += '| Wave | Seconds | Hits taken | Damage taken |\n| --- | --- | --- | --- |\n' + rows.join('\n') + '\n';
  if (shops.length) md += '\n| Shop after wave | Crystals held |\n| --- | --- |\n' + shops.map(s => `| ${s.wave} | ${s.crystals} |`).join('\n') + '\n';
  if (q.kills) md += `\nKills by source: ${Object.entries(q.kills).map(([k, v]) => `${k} ${v}`).join(', ')}\n`;
  md += '\nThe autopilot never dodges: hits taken show how much fire reaches a player who stands still and shoots. Compare waves with each other and with the previous version, not with a target number.\n';
  section('1. Full run (#test)', md);
  await pg.close();
}

// ---------- 2. boss time-to-kill with the base laser ----------
async function bossTtk() {
  const rows = []; let entry = null;
  for (const lv of [1, 3, 5]) {
    const { pg, errors } = await open('#test-boss');
    await pg.evaluate(l => { window.__vs.player.wl = l; }, lv);
    await pilot(pg);
    const t0 = Date.now(); let fightAt = null, done = null;
    while ((Date.now() - t0) / 1000 < BOSS_SECS + 40) {
      await sleep(500);
      const s = await pg.evaluate(() => ({ b: window.__vs.boss ? window.__vs.boss.state : null, st: window.__vs.state }));
      if (!fightAt && s.b === 'fight') { fightAt = Date.now(); if (lv === 1) entry = Math.round((fightAt - t0) / 1000); }
      if (fightAt && (s.b === 'die' || s.b === null || s.st === 'over')) { done = Math.round((Date.now() - fightAt) / 1000); break; }
      if (fightAt && (Date.now() - fightAt) / 1000 > BOSS_SECS) break;
    }
    if (lv === 3) await shot(pg, 'boss-lv3');
    const q = await pg.evaluate(() => ({ hits: Object.values(window.__qa.hits).reduce((a, b) => a + b, 0) }));
    if (errors.length) fail(`boss level ${lv}: page error: ${errors[0]}`);
    if (done === null && lv === 5) fail(`boss not killed in ${BOSS_SECS} s even at weapon level 5`);
    else if (done === null) warn(`boss not killed in ${BOSS_SECS} s at weapon level ${lv}`);
    rows.push(`| ${lv} | ${done ?? `> ${BOSS_SECS}`} | ${q.hits} |`);
    await pg.close();
  }
  if (entry > 8) warn(`boss takes ${entry} s from the start of its wave until it can be hit`);
  section('2. Boss time to kill (#test-boss, laser)', `The boss became hittable ${entry ?? '?'} s after its wave started.\n\n` + '| Weapon level | Seconds from first shot to kill | Hits taken |\n| --- | --- | --- |\n' + rows.join('\n') + '\n\nTarget feel: level 1 is a long fight, level 5 is fast, and the gap between them is what makes upgrades feel worth it.\n');
}

// ---------- 3. every weapon in two scenarios ----------
async function weapons() {
  const probe = await open('#test-weapons');
  let list = await probe.pg.evaluate(() => window.__vs.give && window.__vs.WPN ? Object.keys(window.__vs.WPN) : null);
  if (list && WEAPON_FILTER) list = list.filter(w => WEAPON_FILTER.includes(w));
  await probe.pg.close();
  if (!list) { section('3. Weapons', 'This version has no weapon test hooks (`give`, `WPN`): skipped.\n'); return; }
  const res = {};
  for (const scen of ['swarm', 'boss']) {
    for (const w of list) {
      const { pg, errors } = await open(scen === 'boss' ? '#test-weapons-boss' : '#test-weapons');
      await pg.evaluate(k => window.__vs.give(k), w);
      await pilot(pg);
      // a weapon capsule picked up mid-test would replace the weapon under test: give it back
      await pg.evaluate(k => { const v = window.__vs; setInterval(() => { if (v.player.fused) return; if (v.player.wpn !== k && k.length === 1) v.give(k); }, 200); }, w);
      if (scen === 'boss') await pg.waitForFunction(() => window.__vs.boss && window.__vs.boss.state === 'fight', null, { timeout: 30000 }).catch(() => {});
      const base = await pg.evaluate(() => ({ d: { ...window.__vs.stats.dmg }, e: window.__vs.stats.eaten, k: { ...window.__vs.stats.kills } }));
      await sleep(WEAPON_SECS * 500);
      await shot(pg, `weapon-${scen}-${w}`);
      await sleep(WEAPON_SECS * 500);
      const r = await pg.evaluate(b => {
        const s = window.__vs.stats, sum = o => Object.values(o).reduce((a, x) => a + x, 0);
        const own = Object.keys(s.dmg).filter(k => k !== 'escort');
        return { dmg: own.reduce((a, k) => a + s.dmg[k] - (b.d[k] || 0), 0), kills: own.reduce((a, k) => a + (s.kills[k] || 0) - (b.k[k] || 0), 0), eaten: s.eaten - b.e, hits: sum(window.__qa.hits) };
      }, base);
      if (errors.length) fail(`weapon ${w} (${scen}): page error: ${errors[0]}`);
      (res[w] ||= {})[scen] = r;
      console.log(scen, w, JSON.stringify(r));
      await pg.close();
    }
  }
  const names = await (async () => { const o = await open('#test'); const n = await o.pg.evaluate(() => Object.fromEntries(Object.entries(window.__vs.WPN).map(([k, v]) => [k, v.name]))); await o.pg.close(); return n; })();
  const per = x => (x / WEAPON_SECS).toFixed(1);
  let md = `Each weapon fired for ${WEAPON_SECS} s at weapon level 3, escorts excluded from the damage.\n\n`;
  md += '| Weapon | Swarm kills | Swarm dmg/s | Boss dmg/s | Bullets swallowed (swarm + boss) |\n| --- | --- | --- | --- | --- |\n';
  md += list.map(w => { const s = res[w].swarm, b = res[w].boss; return `| ${names[w] || w} (${w}) | ${s.kills} | ${per(s.dmg)} | ${per(b.dmg)} | ${s.eaten + b.eaten} |`; }).join('\n') + '\n';
  // balance flags: a base weapon (one letter) that ranks in the bottom two of the base weapons on every measure
  const baseW = list.filter(w => w.length === 1);
  if (baseW.length >= 3) {
    const rank = f => [...baseW].sort((a, b) => f(a) - f(b));
    const weakKills = rank(w => res[w].swarm.kills).slice(0, 2), weakBoss = rank(w => res[w].boss.dmg).slice(0, 2), weakDef = rank(w => res[w].swarm.eaten + res[w].boss.eaten).slice(0, 2);
    for (const w of baseW) if (weakKills.includes(w) && weakBoss.includes(w) && weakDef.includes(w)) warn(`weapon ${names[w] || w} is in the bottom two on kills, boss damage and defence: it has no situation where it is the right pick`);
  }
  md += '\nRuns are noisy (the boss turns, swarms move): treat differences under about 30% as equal, and run twice before acting on one.\n';
  md += '\nRule from ROADMAP.md: every weapon must have a situation where it is the best pick. A weapon that is weakest on every column breaks it.\n';
  section('3. Weapons (#test-weapons, #test-weapons-boss)', md);
}

// ---------- run ----------
const started = Date.now();
try {
  if (ONLY.includes('flow')) await flow();
  if (ONLY.includes('boss')) await bossTtk();
  if (ONLY.includes('weapons')) await weapons();
} catch (e) { fail('runner crashed: ' + (e.stack || e.message)); }
await browser.close();

const verdict = report.failures.length ? 'FAIL' : report.warnings.length ? 'PASS with warnings' : 'PASS';
let md = `# QA report\n\n**${verdict}** · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · ${Math.round((Date.now() - started) / 1000)} s\n\n`;
if (report.failures.length) md += '### Failures\n\n' + report.failures.map(f => `- ${f}`).join('\n') + '\n\n';
if (report.warnings.length) md += '### Warnings\n\n' + report.warnings.map(f => `- ${f}`).join('\n') + '\n\n';
md += report.sections.join('\n');
md += '\nFPS here comes from a software renderer without a GPU and is only useful to compare versions with each other.\n';
fs.writeFileSync(path.join(OUT, 'report.md'), md);
console.log('\n' + verdict + ' -> qa/out/report.md');
process.exit(report.failures.length ? 1 : 0);
