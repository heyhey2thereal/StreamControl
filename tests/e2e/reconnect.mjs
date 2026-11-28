/**
 * Robustesse pendant un direct : un flux tombe et revient.
 *
 * Cas reel : une camera perd le reseau, puis republie. On verifie que
 * l'application reste saine, que la memoire de replay repart de zero (pas de
 * duree fantome), et que le panneau distant propose de nouveau la lecture.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import WebSocket from '../../node_modules/ws/wrapper.mjs';
import { startStaticServer, startApp, waitForAppPage, createChecker, createCdp, waitFor, sleep } from './harness.mjs';

const MEDIAMTX = process.env.STREAMCONTROL_MEDIAMTX_BINARY ?? '/tmp/mediamtx/mediamtx';
const FFMPEG = process.env.STREAMCONTROL_FFMPEG ?? '/tmp/ffmpeg-7.0.2-amd64-static/ffmpeg';
const DEBUG_PORT = 9417;
const USER_DATA = '/tmp/sc-e2e-reconnect';
const BUFFER_DIR = '/tmp/sc-reconnect-buffer';
const REC_DIR = '/tmp/sc-reconnect-rec';
const WEB_PAGES_PORT = 48103;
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
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', () => resolve({ status: 0, body: '' }));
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
let encoder = null;

const publish = (target, seconds) =>
  spawn(FFMPEG, ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50',
    '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-t', String(seconds),
    '-f', 'flv', `rtmp://127.0.0.1:1935/${target.path}`], { stdio: ['ignore', 'ignore', 'ignore'] });

try {
  const page = await waitForAppPage(DEBUG_PORT);
  const cdp = createCdp(WebSocket, page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  await waitFor('visite', async () => await cdp.evaluate('Boolean(document.querySelector(".tour-root"))'), 6000);
  if (await cdp.evaluate('Boolean(document.querySelector(".tour-root"))')) {
    await cdp.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find((x) => x.textContent.includes('Passer')); if (b) b.click(); })()`);
    await sleep(600);
  }

  await cdp.evaluate(`window.streamcontrol.saveSettings({
    mediamtx: { binaryPath: ${JSON.stringify(MEDIAMTX)}, webPagesPort: ${WEB_PAGES_PORT} },
    recording: { path: ${JSON.stringify(REC_DIR)} },
    replay: { enabled: true, bufferSeconds: 60, minimumSeconds: 5, path: ${JSON.stringify(BUFFER_DIR)} },
    remote: { enabled: true, desktop: { download: true, controls: true } }
  })`);
  await sleep(700);
  await cdp.evaluate('window.streamcontrol.startMediamtx()');
  const list = await cdp.evaluate('window.streamcontrol.streamsList()');
  const target = list[0];

  // --- Premiere publication : 20 s ------------------------------------
  encoder = publish(target, 20);
  await waitFor('direct', async () => {
    const c = await cdp.evaluate('window.streamcontrol.streamsList()');
    return c[0]?.status.publishing === true;
  }, 20000);
  await waitFor('memoire 14 s', async () => {
    const s = await cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(target.id)}).then((r) => r.seconds)`);
    return s >= 14;
  }, 60000);
  const before = await cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(target.id)}).then((r) => r.seconds)`);
  check('la memoire est remplie avant la coupure', before >= 14, `${before} s`);

  // --- Coupure ---------------------------------------------------------
  encoder.kill('SIGKILL');
  const offline = await waitFor('le flux passe hors ligne', async () => {
    const c = await cdp.evaluate('window.streamcontrol.streamsList()');
    return c[0]?.status.publishing === false;
  }, 20000);
  check('le flux est vu hors ligne', offline);

  // Le panneau distant doit le montrer hors ligne, sans casser.
  const base = `http://127.0.0.1:${WEB_PAGES_PORT}`;
  const pair = await request(`${base}/remote/pair`, {
    method: 'POST',
    headers: { 'User-Agent': PC_UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '' }),
  });
  const pairId = JSON.parse(pair.body).id;
  await cdp.evaluate(`window.streamcontrol.remoteApprove(${JSON.stringify(pairId)}, true)`);
  await sleep(400);
  const token = JSON.parse((await request(`${base}/remote/pair/${pairId}`)).body).token;
  const authHeaders = { 'User-Agent': PC_UA, 'X-Remote-Token': token };

  const stateOffline = JSON.parse((await request(`${base}/remote/state`, { headers: authHeaders })).body);
  const entryOffline = (stateOffline.streams || []).find((s) => s.id === target.id);
  check('le panneau distant voit le flux hors ligne', entryOffline && entryOffline.publishing === false,
    JSON.stringify(entryOffline && entryOffline.publishing));

  await sleep(3000);

  // --- Reprise : 16 s --------------------------------------------------
  encoder = publish(target, 16);
  const back = await waitFor('le flux revient', async () => {
    const c = await cdp.evaluate('window.streamcontrol.streamsList()');
    return c[0]?.status.publishing === true;
  }, 25000);
  check('le flux revient en direct', back);

  // La memoire doit repartir de zero, et non cumuler les deux publications.
  const afterStart = await cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(target.id)}).then((r) => r.seconds)`);
  check('la memoire ne cumule pas les deux publications', afterStart < before + 8,
    `${afterStart} s apres reprise (avant : ${before} s)`);

  // Elle doit remonter ensuite, sans depasser le possible.
  await waitFor('memoire 10 s apres reprise', async () => {
    const s = await cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(target.id)}).then((r) => r.seconds)`);
    return s >= 10;
  }, 60000);
  const after = await cdp.evaluate(`window.streamcontrol.replayAvailable(${JSON.stringify(target.id)}).then((r) => r.seconds)`);
  check('la memoire remonte apres la reprise', after >= 10 && after <= 30, `${after} s`);

  // Le panneau distant repropose un extrait coherent.
  const stateBack = JSON.parse((await request(`${base}/remote/state`, { headers: authHeaders })).body);
  const entryBack = (stateBack.streams || []).find((s) => s.id === target.id);
  check('le panneau distant est de nouveau pret', entryBack && entryBack.publishing === true && entryBack.replaySeconds >= 10,
    JSON.stringify(entryBack && { publishing: entryBack.publishing, replaySeconds: entryBack.replaySeconds }));

  // Un replay de la NOUVELLE publication doit etre lisible.
  const prepared = await request(`${base}/remote/replay`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: target.id, name: target.name, fromSeconds: 10, toSeconds: 0 }),
  });
  const preparedBody = JSON.parse(prepared.body);
  check('un replay est prepare apres la reprise', preparedBody.ok === true, preparedBody.message || '');

  // L'application n'a pas plante : elle repond encore.
  const finalList = await cdp.evaluate('window.streamcontrol.streamsList()');
  check('l application repond toujours', finalList.length >= 1, `${finalList.length} flux`);

  const crashes = app.getLog().split('\n').filter((line) => /Unhandled|uncaught|EADDRINUSE/.test(line));
  check('aucune erreur non geree', crashes.length === 0, crashes.slice(0, 2).join(' | '));

  cdp.close();
} catch (error) {
  console.error('ERREUR :', error.message);
} finally {
  if (encoder) encoder.kill('SIGKILL');
  app.child.kill('SIGTERM');
  await sleep(1500);
  if (!app.child.killed) app.child.kill('SIGKILL');
  await staticServer.close();
}

summary();
