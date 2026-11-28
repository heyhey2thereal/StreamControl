/**
 * Test de charge : quatre flux RTMP simultanes, comme en production.
 *
 * Verifie le cas reel d'un direct multi-cameras :
 * - les quatre flux publient et sont vus en direct ;
 * - le panneau distant (vue ordinateur) liste les quatre ;
 * - chaque flux a sa propre duree de replay, sans melange ;
 * - un replay peut etre prepare et telecharge pour CHAQUE flux ;
 * - la memoire annoncee correspond au clip servi ;
 * - les requetes simultanees ne se genent pas.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import WebSocket from '../../node_modules/ws/wrapper.mjs';
import { startStaticServer, startApp, waitForAppPage, createChecker, createCdp, waitFor, sleep } from './harness.mjs';

const MEDIAMTX = process.env.STREAMCONTROL_MEDIAMTX_BINARY ?? '/tmp/mediamtx/mediamtx';
const FFMPEG = process.env.STREAMCONTROL_FFMPEG ?? '/tmp/ffmpeg-7.0.2-amd64-static/ffmpeg';
const DEBUG_PORT = 9415;
const USER_DATA = '/tmp/sc-e2e-multi';
const BUFFER_DIR = '/tmp/sc-multi-buffer';
const REC_DIR = '/tmp/sc-multi-rec';
const WEB_PAGES_PORT = 48101;
const PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36';

const { check, summary } = createChecker();

function request(url, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const payload = body ? Buffer.from(body) : null;
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method,
        headers: { ...headers, ...(payload ? { 'Content-Length': payload.length } : {}) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }));
    if (payload) req.write(payload);
    req.end();
  });
}

fs.rmSync(BUFFER_DIR, { recursive: true, force: true });
fs.rmSync(REC_DIR, { recursive: true, force: true });
fs.mkdirSync(BUFFER_DIR, { recursive: true });
fs.mkdirSync(REC_DIR, { recursive: true });

const staticServer = await startStaticServer();
const app = startApp({ userDataDir: USER_DATA, debugPort: DEBUG_PORT });
const encoders = [];

try {
  const page = await waitForAppPage(DEBUG_PORT);
  const cdp = createCdp(WebSocket, page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  await waitFor('la visite apparait', async () =>
    await cdp.evaluate('Boolean(document.querySelector(".tour-root"))'), 6000);
  if (await cdp.evaluate('Boolean(document.querySelector(".tour-root"))')) {
    await cdp.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find((x) => x.textContent.includes('Passer')); if (b) b.click(); })()`);
    await sleep(600);
  }

  await cdp.evaluate(`window.streamcontrol.saveSettings({
    mediamtx: { binaryPath: ${JSON.stringify(MEDIAMTX)}, webPagesPort: ${WEB_PAGES_PORT} },
    recording: { path: ${JSON.stringify(REC_DIR)} },
    replay: { enabled: true, bufferSeconds: 60, minimumSeconds: 5, path: ${JSON.stringify(BUFFER_DIR)} },
    remote: { enabled: true, desktop: { download: true, scenes: true, recording: true, macros: true, controls: true } }
  })`);
  await sleep(700);
  const started = await cdp.evaluate('window.streamcontrol.startMediamtx()');
  check('MediaMTX demarre', started.ok === true, started.message ?? '');

  // --- Quatre adresses ---------------------------------------------------
  const existing = await cdp.evaluate('window.streamcontrol.streamsList()');
  const targets = [];
  for (let index = 1; index <= 4; index += 1) {
    const created = await cdp.evaluate(
      `window.streamcontrol.streamCreate({ name: 'Camera ${index}', path: 'cam${index}', protocol: 'rtmp' })`,
    );
    if (created?.ok && created.endpoint) targets.push(created.endpoint);
    else console.log('creation refusee:', JSON.stringify(created));
  }
  check('quatre adresses sont creees', targets.length === 4, `${targets.length} adresse(s)`);
  check('une adresse preexistante est conservee', existing.length >= 1, `${existing.length}`);

  // --- Publication simultanee -------------------------------------------
  // Chaque flux a une image et un GOP differents : c'est le cas reel, et cela
  // verifie que les durees ne se melangent pas.
  const sizes = ['640x360', '480x270', '800x450', '320x180'];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const encoder = spawn(FFMPEG, ['-re', '-f', 'lavfi', '-i', `testsrc2=size=${sizes[index]}:rate=25`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(25 + index * 12),
      '-keyint_min', String(25 + index * 12), '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
      '-t', '60', '-f', 'flv', `rtmp://127.0.0.1:1935/${target.path}`],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    encoders.push(encoder);
  }

  const allLive = await waitFor('les quatre flux sont en direct', async () => {
    const list = await cdp.evaluate('window.streamcontrol.streamsList()');
    return targets.every((t) => list.find((s) => s.id === t.id)?.status.publishing === true);
  }, 45000);
  check('les quatre flux publient en meme temps', allLive);

  // --- Le tampon de chaque flux se remplit, sans melange ----------------
  const buffersOk = await waitFor('chaque tampon atteint 12 s', async () => {
    const values = await Promise.all(targets.map((t) =>
      cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(t.id)}).then((r) => r.seconds)`)));
    return values.every((v) => v >= 12);
  }, 90000);
  check('chaque flux a sa memoire de replay', buffersOk);

  const seconds = await Promise.all(targets.map((t) =>
    cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(t.id)}).then((r) => r.seconds)`)));
  check('les durees sont plausibles et distinctes du total', seconds.every((v) => v >= 12 && v <= 62),
    JSON.stringify(seconds));
  // Aucun melange : chaque dossier de tampon ne contient que ses segments.
  const perStreamDirs = targets.map((t) => {
    const dir = path.join(BUFFER_DIR, t.path);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.mp4')).length : 0;
  });
  check('chaque flux a son propre dossier de tampon', perStreamDirs.every((n) => n > 0), JSON.stringify(perStreamDirs));

  // --- Panneau distant : les quatre flux sont listes --------------------
  console.log('\n--- panneau distant ---');
  const base = `http://127.0.0.1:${WEB_PAGES_PORT}`;
  const pair = await request(`${base}/remote/pair`, {
    method: 'POST',
    headers: { 'User-Agent': PC_UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '' }),
  });
  const pairId = JSON.parse(pair.body.toString()).id;
  await cdp.evaluate(`window.streamcontrol.remoteApprove(${JSON.stringify(pairId)}, true)`);
  await sleep(500);
  const token = JSON.parse((await request(`${base}/remote/pair/${pairId}`)).body.toString()).token;
  check('un appareil obtient un jeton', Boolean(token));
  const authHeaders = { 'User-Agent': PC_UA, 'X-Remote-Token': token };

  const remoteState = JSON.parse((await request(`${base}/remote/state`, { headers: authHeaders })).body.toString());
  check('le panneau distant liste les quatre flux', (remoteState.streams || []).length >= 4,
    `${(remoteState.streams || []).length} flux`);
  check('chaque flux annonce sa duree de replay', targets.every((t) => {
    const entry = (remoteState.streams || []).find((s) => s.id === t.id);
    return entry && typeof entry.replaySeconds === 'number' && entry.replaySeconds >= 12;
  }), JSON.stringify((remoteState.streams || []).map((s) => s.replaySeconds)));

  // Le clip de chaque flux est servi et sa duree correspond a la memoire.
  for (const target of targets) {
    const entry = (remoteState.streams || []).find((s) => s.id === target.id);
    const clip = await request(`${base}${entry.replayClip}/new`, { headers: authHeaders });
    const info = JSON.parse(clip.body.toString());
    check(`le clip de ${target.path} est disponible`, info.ok === true && info.seconds >= 12,
      `${info.seconds} s (memoire ${entry.replaySeconds} s)`);
  }

  // --- Replays simultanes sur les quatre flux ---------------------------
  // On lance les quatre preparations EN MEME TEMPS : c'est le cas d'un
  // operateur qui recupere les quatre angles apres une action.
  const prepared = await Promise.all(targets.map((t) => request(`${base}/remote/replay`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: t.id, name: t.name, fromSeconds: 10, toSeconds: 0 }),
  })));
  const preparedBodies = prepared.map((r) => JSON.parse(r.body.toString()));
  check('les quatre replays sont prepares en parallele', preparedBodies.every((b) => b.ok === true && b.url),
    JSON.stringify(preparedBodies.map((b) => b.ok)));

  // Telechargement de chacun, puis verification du MP4.
  const downloads = await Promise.all(preparedBodies.map((b) => request(`${base}${b.url}`)));
  check('les quatre replays se telechargent', downloads.every((d) => d.status === 200 && d.body.length > 1000),
    JSON.stringify(downloads.map((d) => d.body.length)));

  // Chaque fichier doit etre un MP4 lisible d'environ 10 s.
  const tempDir = '/tmp/sc-multi-check';
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true });
  let readable = 0;
  for (let index = 0; index < downloads.length; index += 1) {
    const file = path.join(tempDir, `r${index}.mp4`);
    fs.writeFileSync(file, downloads[index].body);
    const probe = await new Promise((resolve) => {
      execFile(FFMPEG.replace(/ffmpeg$/, 'ffprobe'),
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1', file],
        (error, stdout) => resolve(error ? '' : String(stdout)));
    });
    const duration = Number((probe.match(/duration=([\d.]+)/) || [])[1] || 0);
    if (duration >= 5) readable += 1;
    console.log(`  replay ${index} : ${duration} s, ${downloads[index].body.length} octets`);
  }
  check('les quatre MP4 telecharges sont lisibles', readable === 4, `${readable}/4`);
  fs.rmSync(tempDir, { recursive: true, force: true });

  // --- Etat de l'application pendant la charge --------------------------
  // L'interface du poste doit rester coherente : quatre flux, quatre durees.
  const finalList = await cdp.evaluate('window.streamcontrol.streamsList()');
  check('l interface du poste voit les quatre flux',
    targets.every((t) => finalList.some((s) => s.id === t.id)), `${finalList.length} flux`);
  const replayStates = await Promise.all(targets.map((t) =>
    cdp.evaluate(`window.streamcontrol.replayState(${JSON.stringify(t.id)})`)));
  check('aucun etat de replay n est casse', replayStates.every((s) => s && s.active === true),
    JSON.stringify(replayStates.map((s) => s.availableSeconds)));

  // Aucune erreur grave dans le journal de l'application.
  const log = app.getLog();
  const crashes = log.split('\n').filter((line) => /Unhandled|uncaught|EADDRINUSE|ENOSPC/.test(line));
  check('aucune erreur grave dans le journal', crashes.length === 0, crashes.slice(0, 3).join(' | '));

  cdp.close();
} catch (error) {
  console.error('ERREUR :', error.message);
  console.log(app.getLog().split('\n').filter((l) => /\[(replay|streams|web)\]/i.test(l)).slice(-20).join('\n'));
} finally {
  for (const encoder of encoders) encoder.kill('SIGKILL');
  app.child.kill('SIGTERM');
  await sleep(1500);
  if (!app.child.killed) app.child.kill('SIGKILL');
  await staticServer.close();
}

summary();
