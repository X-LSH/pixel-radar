/** 离线回归。只在测试进程中替换 fetch 和时钟，生产代码不依赖测试数据。 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULTS, POLL, SOURCES, VIEW } from '../src/config.js';
import { Projection } from '../src/core/geo.js';
import { AIRPORT_BY_ICAO } from '../src/data/airports.js';
import { normalizePlane, openSkyToRaw } from '../src/data/normalize.js';
import { createPipeline } from '../src/data/pipeline.js';
import { fetchJson, snapshotSource } from '../src/data/sources.js';
import { computeStats, coverage } from '../src/render/planes.js';
import { createStore, validRelayUrl } from '../src/state/store.js';
import { Tracker } from '../src/state/tracker.js';
import { flightRows } from '../src/ui/flights.js';
import { ageLabel } from '../src/ui/chrome.js';

const ac = [{ hex: 'abc123', lat: 40, lon: 116, track: 359, gs: 400, t: 'B38M' }];
const payload = (patch) => ({ icao: 'ZBAA', fetchedAt: Date.now(), ac, ...patch });
const response = (json) => ({ ok: true, json: async () => json });
const ctx = { icao: 'ZBAA' };
const source = () => snapshotSource(() => ({ repo: 'test/radar' }));

test('只丢弃损坏的本地偏好，保留有效设置和合法中继模板', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const getItem = () => JSON.stringify({
    airportIcao: 'constructor', scale: -2, zoomIndex: 2.5, crt: 'false', ringKm: 50,
    relayUrl: 'file:///invalid', labelsOn: false,
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem } });
  const s = createStore().get();
  for (const k of ['airportIcao', 'scale', 'zoomIndex', 'crt', 'relayUrl']) assert.equal(s[k], DEFAULTS[k]);
  assert.equal(s.labelsOn, false);
  assert.equal(s.ringKm, 50);
  assert.ok(validRelayUrl('https://relay.test/point/{lat}/{lon}/{nm}'));
  assert.ok(validRelayUrl(''));
  assert.equal(validRelayUrl('not a url'), false);
});

test('总览可从 5km 放大视野，桌面及竖屏均能显示机场两侧的目标', () => {
  const proj = new Projection(40, 116);
  const frame = [{ lat: 40, lon: 116 }, { lat: 40.8, lon: 116 }, { lat: 40, lon: 115 }];
  for (const res of [{ w: 588, h: 431 }, { w: 160, h: 273 }]) {
    const { w, h } = res;
    proj.setView(w / 2, h / 2, 0.1);
    const fit = coverage(frame, proj, res, 5);
    assert.equal(fit.visible, 1);
    const scale = fit.ringKm / (Math.min(w, h) / 2 * VIEW.fitFill) / VIEW.zoomMults[fit.zoomIndex];
    proj.setView(w / 2, h / 2, scale);
    assert.equal(coverage(frame, proj, res, fit.ringKm).visible, frame.length);
  }
});

test('可选快照 204 不解析空响应体，不阻止稍后读取新生成的文件', async (t) => {
  const responses = [{ ok: true, status: 204 }, response(payload())];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(fetchJson('test'), { kind: 'empty' });
  assert.equal((await fetchJson('test')).icao, 'ZBAA');
});

test('超时和用户取消能与普通网络错误区分', async (t) => {
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  await assert.rejects(fetchJson('test', { timeoutMs: 5 }), { kind: 'timeout' });
});

test('OpenSky 气压 / 几何高度、地速和升降率转换保留缺测与零值', () => {
  const row = ['abc123', 'TEST', null, 0, 0, 116, 40, 3048, false, 100, 35, -5.08, null, 6096];
  const plane = () => normalizePlane(openSkyToRaw(row));
  assert.equal(plane().altFt, 10000);
  assert.equal(plane().altIsGeom, false);
  assert.equal(plane().gsKt, 194);
  assert.equal(plane().vsFpm, -1000);
  row[7] = null;
  assert.equal(plane().altFt, 20000);
  assert.equal(plane().altIsGeom, true);
  row[13] = row[9] = row[11] = null;
  assert.equal(plane().altFt, null);
  assert.equal(plane().gsKt, null);
  assert.equal(plane().has.vs, false);
  row[8] = true;
  row[9] = 0;
  assert.equal(plane().gsKt, 0);
  assert.equal(plane().phase, 'ground');
});

test('359° 归北，缺少航向的目标不擅自向北外推', () => {
  const tracker = new Tracker();
  const plane = normalizePlane(ac[0]);
  assert.equal(plane.typeClass, 'narrow');
  assert.equal(computeStats([{ plane }]).busiestHdg, 0);
  tracker.ingest([normalizePlane({ ...ac[0], track: null })], 1000);
  const [item] = tracker.frame(11000, 0.5);
  assert.equal(item.lat, ac[0].lat);
  assert.equal(item.lon, ac[0].lon);
});

test('有效快照不会被空数据、无效时间、错误机场或无位置记录抢占', async (t) => {
  const good = payload({ fetchedAt: Date.now() - 300000 });
  const replies = [payload({ ac: [] }), payload({ fetchedAt: null }), payload({ icao: 'KJFK' }),
    payload({ ac: [{ hex: 'abc' }] }), good];
  t.mock.method(globalThis, 'fetch', async () => response(replies.shift()));
  const result = await source().run(ctx);
  assert.equal(result.fetchedAt, good.fetchedAt);
  assert.deepEqual(result.records, ac);
});

test('镜像选定后终止其余下载，外层取消不会返回缓存候选', async (t) => {
  const signals = [];
  let age = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (!signals.length) {
      signals.push(signal);
      return response(payload({ fetchedAt: Date.now() - age }));
    }
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await source().run(ctx);
  assert.equal(signals.length, SOURCES.mirrorTemplates.length);
  assert.ok(signals.slice(1).every((signal) => signal.aborted));
  signals.length = 0;
  age = 600000;
  const controller = new AbortController();
  const waiting = source().run(ctx, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, { kind: 'abort' });
  await assert.rejects(fetchJson('test', { signal: controller.signal }), { kind: 'abort' });
  assert.equal(signals.length, SOURCES.mirrorTemplates.length);
});

test('同源 404 只影响本机场，冷却到期后重试', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let missing = true;
  const local = snapshotSource(() => ({}));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.startsWith('https:')) throw new TypeError('offline');
    if (missing) return { ok: false, status: 404 };
    return response(payload({ icao: url.includes('ZBAA') ? 'ZBAA' : 'KJFK' }));
  });
  await assert.rejects(local.run(ctx));
  missing = false;
  await assert.rejects(local.run(ctx));
  assert.equal((await local.run({ icao: 'KJFK' })).note, '快照 · 同源');
  now += SOURCES.snapshotMissingMs;
  assert.equal((await local.run(ctx)).note, '快照 · 同源');
});

/** 手动推进每次轮询，断言没有遗漏或重复的计时器。 */
function setup(t, fetch) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const id = { fn, ms };
    timers.add(id);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id));
  t.mock.method(globalThis, 'fetch', fetch);
  const store = createStore();
  store.set({ airport: AIRPORT_BY_ICAO.ZBAA });
  const pipe = createPipeline({
    store, getAirport: () => store.get().airport, getRelayUrl: () => store.get().relayUrl,
    getRadiusNm: () => 50, getSnapshotConfig: () => ({ repo: 'test/radar' }),
  });
  t.after(() => pipe.stop());
  async function advance(ms) {
    assert.deepEqual([...timers].map((id) => id.ms), [ms]);
    const [timer] = timers;
    timers.delete(timer);
    now += ms;
    await timer.fn();
  }
  return { store, pipe, advance, timers };
}

test('重复或过期的快照不刷新观测时间、不漂移、不产生重复轨迹', async (t) => {
  let data = payload({ fetchedAt: Date.now() - 3600000 });
  const original = data.fetchedAt;
  const { store, pipe, advance } = setup(t, async () => response(data));
  await pipe.start();
  const frame = pipe.update(0);
  assert.equal(frame[0].plane.obsAt, original);
  assert.equal(frame[0].trail[0].t, original);
  assert.equal(pipe.getTracker().frame(Date.now() + 30000, 1), frame);
  await advance(POLL.snapshotMs);
  data = payload({ fetchedAt: original - 60000, ac: [{ ...ac[0], lat: 39 }] });
  await advance(POLL.snapshotMs);
  assert.equal(pipe.update(1), frame);
  assert.equal(frame[0].trail.length, 1);
  assert.equal(store.get().feed.fetchedAt, original);
  data = payload({ fetchedAt: original + 300000, ac: [{ ...ac[0], lat: 40.01 }] });
  await advance(POLL.snapshotMs);
  assert.equal(pipe.update(1)[0].trail.length, 2);
  assert.equal(frame[0].trail.length, 1);
  data = payload({ fetchedAt: original + 600000, ac: [{ ...ac[0], hex: 'other' }] });
  await advance(POLL.snapshotMs);
  assert.deepEqual(pipe.update(1).map((p) => p.hex), ['other']);
  assert.equal(pipe.getTracker().frame(Date.now() + 91000, 1).length, 0);
});

test('换机场、改配置和停止都使旧请求失效，即使中继忽略取消', async (t) => {
  const deferred = [];
  const { store, pipe, timers } = setup(t, async (url, { signal }) => {
    if (url.startsWith('https://relay.test/')) {
      return new Promise((resolve) => deferred.push({ resolve, signal }));
    }
    return response(payload({ icao: 'KJFK', ac: [{ ...ac[0], hex: 'new' }] }));
  });
  store.set({ relayUrl: 'https://relay.test/' }, { silent: true });
  const start = pipe.start();
  store.set({ airport: AIRPORT_BY_ICAO.KJFK });
  const change = pipe.setAirport();
  assert.ok(deferred[0].signal.aborted);
  assert.equal(store.get().feed.count, 0);
  store.set({ relayUrl: '' }, { silent: true });
  await pipe.notifyConfigChanged();
  assert.ok(deferred[1].signal.aborted);
  for (const d of deferred) d.resolve(response(ac));
  await Promise.all([start, change]);
  assert.equal(pipe.getMode(), 'snapshot');
  assert.deepEqual(pipe.update(0).map((f) => f.hex), ['new']);
  store.set({ relayUrl: 'https://relay.test/' }, { silent: true });
  const last = pipe.notifyConfigChanged();
  pipe.stop();
  deferred[2].resolve(response(ac));
  await last;
  assert.equal(pipe.update(0).length, 0);
  assert.equal(timers.size, 0);
});

test('中断阶梯重试，恢复后重新使用正常周期，单次失败遵循退避', async (t) => {
  let offline = true;
  const { pipe, store, advance } = setup(t, async () => {
    if (offline) throw new TypeError('offline');
    return response(payload());
  });
  await pipe.start();
  assert.equal(pipe.getMode(), 'down');
  assert.equal(store.get().feed.fetchedAt, 0);
  await advance(5000);
  offline = false;
  await advance(10000);
  assert.equal(pipe.getMode(), 'snapshot');
  assert.equal(pipe.status().lastError, null);
  const last = store.get().feed.fetchedAt;
  offline = true;
  await advance(POLL.snapshotMs);
  await advance(POLL.backoffMs[0]);
  assert.equal(pipe.getMode(), 'down');
  assert.equal(store.get().feed.fetchedAt, last);
  offline = false;
  await advance(5000);
  assert.equal(pipe.update(0).length, 1);
});

test('实时中继前台 5 秒、后台降频，重新可见时立即刷新', async (t) => {
  const { pipe, store, advance } = setup(t, async () => response(ac));
  store.set({ relayUrl: 'https://relay.test/' }, { silent: true });
  await pipe.start();
  assert.equal(pipe.getMode(), 'relay');
  await advance(5000);
  pipe.setVisible(false);
  await advance(POLL.hiddenMs);
  pipe.setVisible(true);
  await advance(0);
  await advance(POLL.visibleMs);
});

test('采集器跳过无位置记录、降级到 OpenSky，裸 --watch 会排期下一轮', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pixel-radar-test-'));
  const argv = process.argv;
  t.after(async () => {
    process.argv = argv;
    await rm(dir, { recursive: true, force: true });
  });
  process.argv = [argv[0], 'scripts/collect.mjs', '--watch', '--icao=ZBAA', '--out=' + dir];
  const end = new Error('第一轮结束');
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    waits.push(ms);
    if (ms >= 60000) throw end;
    queueMicrotask(fn);
  });
  t.mock.method(globalThis, 'fetch', async (url) => response(url.includes('opensky')
    ? { time: 1750000000, states: [['ab1234', 'VALID', 'US', 0, 0, 116.3, 40, 3048, false, 100, 20, 0, null, 4012]] }
    : { ac: [{ hex: 'bad' }], total: 9 }));
  await assert.rejects(import('./collect.mjs'), (e) => e === end);
  assert.deepEqual(waits.slice(0, 2), [6000, 6000]);
  assert.ok(waits[2] > 290000 && waits[2] <= 300000);
  const read = async (name) => JSON.parse(await readFile(join(dir, name + '.json'), 'utf8'));
  const data = await read('ZBAA');
  assert.equal(data.source, 'opensky');
  assert.equal(data.ac[0].alt_baro, 10000);
  assert.equal(Math.round(data.ac[0].gs), 194);
  assert.equal(data.fetchedAt, 1750000000000);
  assert.equal((await read('index')).airports[0].fetchedAt, data.fetchedAt);
  assert.equal((await readdir(dir)).length, 2);
});

test('附近列表按实距排序，能同时按中文航司、呼号、注册号、机型和空地状态筛选', () => {
  const airport = AIRPORT_BY_ICAO.ZBAA;
  const flights = [
    { hex:'ff1001', callsign:'CCA916', registration:'B-6013', typeCode:'A320', onGround:false },
    { hex:'ff1002', callsign:null, registration:'N100ZZ', onGround:true },
    { hex:'ff1003', callsign:'CES9101', onGround:false },
  ].map((plane, i) => ({ plane, lat: airport.lat + (3-i)*0.1, lon: airport.lon }));
  const rows = (query, opts = {}) => flightRows(flights, airport, {query,...opts}).map(r => r.plane.hex);
  assert.deepEqual(rows(''), ['ff1003', 'ff1002', 'ff1001']);
  assert.deepEqual(rows(' ', {reverse:true}), ['ff1001', 'ff1002', 'ff1003']);
  assert.deepEqual(rows('东方'), ['ff1003']);
  for (const q of ['Cca 916','b6013','a320','ff1001']) assert.deepEqual(rows(q), ['ff1001']);
  assert.deepEqual(rows('n100', {filter:'ground'}), ['ff1002']);
  assert.deepEqual(rows('n100', {filter:'air'}), []);
  assert.deepEqual(rows('', {filter:'air'}), ['ff1003', 'ff1001']);
  assert.deepEqual(rows('没有此航班'), []);
  assert.equal(flights[0].plane.hex,'ff1001');
});

test('观测时间覆盖缺失、刚刚、跨小时与跨日', () => {
  const at = 1_780_000_000_000;
  assert.equal(ageLabel(0,at),'');
  assert.equal(ageLabel(at,at+59000),'刚刚');
  assert.equal(ageLabel(at,at+60000),'1 分钟前');
  assert.equal(ageLabel(at,at+3600000),'1 小时前');
  assert.equal(ageLabel(at,at+3999999),'1 小时 6 分前');
  assert.equal(ageLabel(at,at+86400000),'1 天前');
});
