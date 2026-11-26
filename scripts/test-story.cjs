#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

const browserPath = process.argv[2];
if (!browserPath) throw Error('Usage: node scripts/test-story.cjs <Chromium executable> [screenshot.png]');
const tempRoot = fs.realpathSync(os.tmpdir());
const work = fs.mkdtempSync(path.join(tempRoot, 'human-led-story-'));
const profile = path.join(work, 'profile');
const root = path.resolve(__dirname, '..');
const deck = path.join(work, 'story.html');
let browser, socket;

async function until(read, label) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw Error('Timed out: ' + label);
}

async function run() {
  execFileSync(process.execPath, [path.join(root, 'assets/assemble.cjs'), path.join(root, 'assets/story-scenes.html'), deck, '--ink', '--presenter']);
  browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const address = await until(() => {
    const file = path.join(profile, 'DevToolsActivePort');
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  }, 'Chromium debugger');
  socket = new WebSocket('ws://127.0.0.1:' + address[0] + address[1]);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (!pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(Error(msg.error.message)); else resolve(msg.result);
  });
  function call(method, params = {}, sessionId) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const stage = (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  async function value(expression, session = stage, contextId) {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, userGesture: true, contextId }, session);
    if (result.exceptionDetails) throw Error(result.result.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async function key(keyName, session = stage) {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName }, session);
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName }, session);
  }
  async function state(index, position) {
    await until(() => value(`__deck.index === ${index} && Math.abs(__deck.scenePosition - ${position}) < .001`), `slide ${index + 1} @ ${position}`);
  }
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, stage);
  await call('Page.navigate', { url: pathToFileURL(deck).href }, stage);
  await until(() => value('!!window.__deck'), 'offline deck boots');
  await state(0, 0);
  await key('ArrowRight');
  await state(0, 1);
  assert.equal(await value('location.hash'), '');
  await key('ArrowRight');
  await state(1, 0);
  assert.equal(await value('location.hash'), '#s2');
  await key('ArrowLeft');
  await state(0, 1);
  await key('ArrowRight');
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 400, deltaX: 0, deltaY: 180 }, stage);
  await state(1, .5);
  const progress = '.slide.active [data-scene]';
  const readProgress = `+getComputedStyle(document.querySelector('${progress}')).getPropertyValue('--scene-progress')`;
  assert.equal(await value(readProgress), .25);
  assert.equal(await value(`document.querySelector('${progress} input').getAttribute('aria-valuetext')`), '2 / 3 · 扩散层');
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, stage);
  await until(() => value(`${readProgress} === .5`), 'reduced motion snaps');
  await call('Emulation.setEmulatedMedia', { features: [] }, stage);
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 400, deltaX: 0, deltaY: -90 }, stage);
  await state(1, .25);
  await call('Emulation.setDeviceMetricsOverride', { width: 568, height: 320, deviceScaleFactor: 1, mobile: false }, stage);
  await until(() => value(`document.querySelector('${progress} input').getBoundingClientRect().height < 56`), 'landscape fit');
  assert(await value(`document.querySelector('${progress} input').getBoundingClientRect().height >= 24`));
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, stage);
  await value(`document.querySelector('${progress} input').focus()`);
  await key('End');
  await state(1, 2);
  await key('ArrowRight');
  await state(1, 2);
  await value('document.activeElement.blur()');
  await key('ArrowRight');
  await state(2, 0);
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }, stage);
  const touch = (type, x) => call('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 400 }] : [] }, stage);
  await touch('touchStart', 800);
  await touch('touchMove', 690);
  await touch('touchEnd');
  await state(2, 1);
  await call('Emulation.setTouchEmulationEnabled', { enabled: false }, stage);
  await key('ArrowLeft');
  await state(2, 0);
  await value('Presenter.open()');
  const popupId = await until(async () => (await call('Target.getTargets')).targetInfos.find(target => target.openerId === targetId)?.targetId, 'presenter popup');
  const presenter = (await call('Target.attachToTarget', { targetId: popupId, flatten: true })).sessionId;
  const mirror = (card, label) => value(`document.getElementById('m-${card}')?.textContent.includes('${label}')`, presenter);
  async function mirrorBeat(card, name) {
    const { frameTree } = await call('Page.getFrameTree', {}, presenter);
    const frame = frameTree.childFrames?.find(child => child.frame.name === 'if-' + card);
    if (!frame) return false;
    const { executionContextId } = await call('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'scene-check' }, presenter);
    return value(`document.querySelector('.slide.active [data-scene-beat]:not([hidden])')?.getAttribute('data-scene-beat') === '${name}'`, presenter, executionContextId);
  }
  await until(() => mirror('nxt', '2/3'), 'next card shows the next beat');
  await until(() => mirrorBeat('nxt', '结构'), 'next iframe renders the next beat');
  await value(`document.querySelector('#b-next').click()`, presenter);
  await state(2, 1);
  await until(() => mirror('cur', '2/3'), 'current card mirrors the beat');
  await until(() => mirror('nxt', '3/3'), 'next card advances its preview');
  await until(() => mirrorBeat('cur', '结构'), 'current iframe mirrors audience');
  await until(() => mirrorBeat('nxt', '作用'), 'next iframe renders the final beat');
  await key('ArrowRight', presenter);
  await state(2, 2);
  await until(() => mirror('nxt', '4 / 4'), 'next card returns to page preview');
  await call('Emulation.setEmulatedMedia', { media: 'print' }, stage);
  await until(() => value(`getComputedStyle(document.querySelector('${progress} [hidden]')).display !== 'none'`), 'print exposes non-current beats');
  await call('Emulation.setEmulatedMedia', { media: 'screen' }, stage);
  if (process.argv[3]) {
    await key('a'); await key('a');
    await delay(400);
    const shot = await call('Page.captureScreenshot', { format: 'png' }, stage);
    fs.writeFileSync(process.argv[3], Buffer.from(shot.data, 'base64'));
  }
  await key('ArrowRight', presenter);
  await state(3, 0);
  await key('ArrowLeft', presenter);
  await state(2, 2);
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 400, deltaX: 0, deltaY: 900 }, stage);
  await delay(100);
  await state(2, 2);
  await value('location.hash = "#s1"');
  await state(0, 0);
  await value('__deck.openOverview()');
  assert.equal(await value('document.querySelectorAll("#overview .scene-controls").length'), 0);
  console.log('PASS: offline scenes, keyboard, touch, wheel/scrubber, reduced motion, presenter frames, print and overview');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  socket?.close();
  if (browser && browser.exitCode === null) {
    browser.kill();
    await Promise.race([new Promise(resolve => browser.once('exit', resolve)), delay(1000)]);
  }
  const resolved = fs.realpathSync(work);
  assert.equal(path.dirname(resolved), tempRoot);
  assert(path.basename(resolved).startsWith('human-led-story-'));
  try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (error) {
    console.warn('Cannot remove temporary browser profile:', error.message);
  }
});
