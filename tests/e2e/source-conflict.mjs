/**
 * Deux sources sur la MEME adresse : le cas des deconnexions en chaine.
 *
 * MediaMTX n'accepte qu'un publieur par chemin. La seconde source est refusee
 * et, si l'appareil reessaie (comportement des telephones en RTMP), il se
 * reconnecte sans fin. L'application doit le SIGNALER clairement, avec les
 * adresses en cause, au lieu de laisser croire a une panne de camera.
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import WebSocket from '../../node_modules/ws/wrapper.mjs';
import { startStaticServer, startApp, waitForAppPage, createChecker, createCdp, waitFor, sleep } from './harness.mjs';

const MEDIAMTX = process.env.STREAMCONTROL_MEDIAMTX_BINARY ?? '/tmp/mediamtx/mediamtx';
const FFMPEG = process.env.STREAMCONTROL_FFMPEG ?? '/tmp/ffmpeg-7.0.2-amd64-static/ffmpeg';
const DEBUG_PORT = 9418;
const USER_DATA = '/tmp/sc-e2e-conflict';
const BUFFER_DIR = '/tmp/sc-conflict-buffer';
const REC_DIR = '/tmp/sc-conflict-rec';

const { check, summary } = createChecker();

fs.rmSync(BUFFER_DIR, { recursive: true, force: true });
fs.rmSync(REC_DIR, { recursive: true, force: true });
fs.mkdirSync(BUFFER_DIR, { recursive: true });
fs.mkdirSync(REC_DIR, { recursive: true });

const staticServer = await startStaticServer();
const app = startApp({ userDataDir: USER_DATA, debugPort: DEBUG_PORT });
const encoders = [];

const publish = (streamPath) =>
  spawn(FFMPEG, ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p',
    '-t', '60', '-f', 'flv', `rtmp://127.0.0.1:1935/${streamPath}`],
  { stdio: ['ignore', 'ignore', 'ignore'] });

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
    mediamtx: { binaryPath: ${JSON.stringify(MEDIAMTX)} },
    recording: { path: ${JSON.stringify(REC_DIR)} },
    replay: { enabled: false, path: ${JSON.stringify(BUFFER_DIR)} }
  })`);
  await sleep(600);
  await cdp.evaluate('window.streamcontrol.startMediamtx()');

  const list = await cdp.evaluate('window.streamcontrol.streamsList()');
  const target = list[0];

  // --- Une seule source : aucun conflit signale --------------------------
  encoders.push(publish(target.path));
  await waitFor('direct', async () => {
    const c = await cdp.evaluate('window.streamcontrol.streamsList()');
    return c[0]?.status.publishing === true;
  }, 25000);
  const single = await cdp.evaluate('window.streamcontrol.streamsList()');
  check('aucun conflit avec une seule source', (single[0]?.status.sourceCount ?? 0) <= 1,
    `sourceCount=${single[0]?.status.sourceCount}`);

  // --- Seconde source sur LA MEME adresse -------------------------------
  //
  // MediaMTX n'accepte qu'un publieur par chemin : a l'arrivee de la seconde
  // source, il EJECTE la premiere et garde la nouvelle. Les deux cameras se
  // remplacent donc sans arret. On attend que le journal le signale.
  encoders.push(publish(target.path));

  const explained = await waitFor('le journal explique le conflit', async () => {
    const current = app.getLog();
    return /a change en cours de publication/.test(current) && /DIFFERENTE/.test(current);
  }, 45000, 1000);
  check('le changement de source sur une meme adresse est explique', explained,
    (app.getLog().split('\n').find((l) => /a change en cours de publication/.test(l)) ?? '(absent)').slice(0, 130));

  if (explained) {
    const line = app.getLog().split('\n').find((l) => /a change en cours de publication/.test(l)) ?? '';
    check('le message donne les adresses des sources', /\d+\.\d+\.\d+\.\d+/.test(line), line.slice(0, 130));
    check('le message dit quoi faire', /DIFFERENTE/.test(line), 'adresse differente');
  }

  // L'application reste saine : elle repond toujours, et le flux est toujours
  // vu en direct (l'une des deux sources occupe l'adresse).
  const finalList = await cdp.evaluate('window.streamcontrol.streamsList()');
  check('l application reste saine', finalList.length >= 1, `${finalList.length} flux`);
  const crashes = app.getLog().split('\n').filter((line) => /Unhandled|uncaught|EADDRINUSE/.test(line));
  check('aucune erreur non geree', crashes.length === 0, crashes.slice(0, 2).join(' | '));

  cdp.close();
} catch (error) {
  console.error('ERREUR :', error.message);
  console.log(app.getLog().split('\n').filter((l) => /\[(streams|replay)\]/i.test(l)).slice(-15).join('\n'));
} finally {
  for (const encoder of encoders) encoder.kill('SIGKILL');
  app.child.kill('SIGTERM');
  await sleep(1500);
  if (!app.child.killed) app.child.kill('SIGKILL');
  await staticServer.close();
}

summary();
