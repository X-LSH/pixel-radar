/**
 * Pixel Radar · 数据管线
 * ---------------------------------------------------------------
 * 职责：按优先级依次尝试数据源，失败自动降级，把「当前用的是什么、
 * 上游是谁、多久前拿到的」如实告诉界面。
 *
 * 优先级链（对应规格的三层降级 + OpenSky 兜底）：
 *   自备中继 → 静态快照 → 直接聚合源 → OpenSky
 *
 * 几条纪律：
 *  · **绝不造假**：任何情况下都不生成假目标。全部真实上游不可用时进入
 *    「数据中断（down）」：保留最后一批真实观测（自然淡出），界面明确
 *    标注中断原因，并按阶梯自动重试，上游恢复即切回真实数据。
 *  · **失败要退避**：指数退避，避免把上游打挂 / 烧光自己的配额。
 *  · 页面隐藏时降频，这不是省流量，而是不打扰后台标签页。
 */

import { nmToKm } from './units.js';
import { POLL } from '../config.js';
import { normalizePlane } from './normalize.js';
import {
  relaySource, snapshotSource, directSource, openSkySource,
  FetchError,
} from './sources.js';
import { Tracker } from '../state/tracker.js';

/** 启动幕最多等待 6 秒，慢镜像在自身的超时范围内仍可成功 */
const BOOT_BUDGET_MS = 6000;
/** 数据中断态重试整条链的阶梯：起步 5s、每败一阶翻倍、60s 封顶、成功即复位 */
const CHAIN_RETRY_INITIAL_MS = 5000;
const CHAIN_RETRY_MAX_MS = 60000;
/** 连续失败多少次就降级到下一个源 */
const FAILS_BEFORE_DOWNGRADE = 2;

export function createPipeline({
  store, getRelayUrl, getAirport, getRadiusNm, getSnapshotConfig,
}) {
  const tracker = new Tracker();

  let sources = [];
  let cursor = 0;
  let mode = 'boot'; // boot | relay | snapshot | direct | opensky | down
  let timer = null;
  let active = null;
  let running = false;
  let visible = true;
  let consecutiveFails = 0;
  let retryDelay = CHAIN_RETRY_INITIAL_MS;
  let chainRetryAt = 0;
  let lastSuccessAt = 0;
  let lastObservationAt = 0;
  let lastError = null;
  let sourceId = '';
  let note = '';

  function buildSources() {
    return [
      relaySource(getRelayUrl),
      snapshotSource(() => getSnapshotConfig?.() || {}),
      directSource(),
      openSkySource(),
    ];
  }

  function publishTrail() {
    const trail = sources.map((s, i) => {
      let state = i < cursor ? 'fail' : i === cursor ? 'active' : 'idle';
      if (!s.available()) state = 'skip';
      return { id: s.id, label: s.label, state };
    });
    store.patch('feed', { trail });
  }

  function labelOf(state) {
    switch (state) {
      case 'live': return '实时数据';
      case 'snapshot': return '静态快照';
      case 'down': return '数据中断';
      default: return '正在接入';
    }
  }

  function context(signal) {
    const airport = getAirport();
    if (!airport) return null;
    const nm = Math.max(10, Math.min(POLL.maxRadiusNm, Math.round(getRadiusNm())));
    return {
      icao: airport.icao, lat: airport.lat, lon: airport.lon,
      radiusNm: nm, radiusKm: nmToKm(nm), signal,
    };
  }

  /** 一轮只持有一个取消信号。即使上游忽略 abort，也必须在写状态前复核。 */
  async function pullOnce(ctx) {
    const source = sources[cursor];
    const res = await source.run(ctx, ctx.signal);
    if (ctx.signal.aborted) return;

    const isSnapshot = source.kind === 'static';
    const receivedAt = Date.now();
    const observedAt = res.fetchedAt;
    const planes = [];
    for (const raw of res.records) {
      const p = normalizePlane(raw, res.sourceId);
      if (!p) continue;
      p.obsAt = observedAt;
      planes.push(p);
    }
    if (!planes.length) throw new FetchError('该空域暂无可用目标', 'empty');

    // 某个镜像可能退回更旧的缓存。位置、来源和更新时间必须一起保留。
    const previous = tracker.snapshot;
    if (isSnapshot) tracker.ingestSnapshot(planes, observedAt, receivedAt);
    else tracker.ingest(planes, receivedAt);
    if (!isSnapshot || !previous || observedAt > previous.fetchedAt) {
      lastObservationAt = observedAt;
      sourceId = res.sourceId;
      note = res.note || '';
    }

    const state = isSnapshot ? 'snapshot' : 'live';
    lastSuccessAt = receivedAt;
    mode = source.id;
    consecutiveFails = 0;
    retryDelay = CHAIN_RETRY_INITIAL_MS;
    chainRetryAt = 0;
    lastError = null;
    store.patch('feed', {
      state, label: labelOf(state), sourceId,
      detail: `${tracker.size()} 个目标`,
      fetchedAt: lastObservationAt,
      count: tracker.size(),
      lastError: null,
    });
  }

  /** 启动、切换、降级与恢复共用同一条链，未配置的中继不发请求。 */
  async function walkChain(ctx) {
    let last = null;
    while (cursor < sources.length && !ctx.signal.aborted) {
      const source = sources[cursor];
      if (source.available()) {
        try {
          await pullOnce(ctx);
          return;
        } catch (e) {
          if (ctx.signal.aborted) return;
          last = e;
        }
      }
      cursor++;
      publishTrail();
    }
    if (!ctx.signal.aborted) throw last || new FetchError('全部上游不可用', 'exhausted');
  }

  function enterDown(reason) {
    mode = 'down';
    lastError = reason;
    chainRetryAt = Date.now() + retryDelay;
    retryDelay = Math.min(retryDelay * 2, CHAIN_RETRY_MAX_MS);
    // 保留最后一份观测的真实时间，跟踪器负责断流后的回收。
    store.patch('feed', {
      state: 'down', label: labelOf('down'),
      detail: `上游不可用：${reason}`,
      sourceId: '—', lastError: reason,
    });
  }

  function nextInterval() {
    let delay = POLL.visibleMs;
    if (mode === 'down') delay = Math.max(0, chainRetryAt - Date.now());
    else if (consecutiveFails) delay = POLL.backoffMs[Math.min(consecutiveFails, POLL.backoffMs.length) - 1];
    else if (mode === 'snapshot') delay = POLL.snapshotMs;
    return visible ? delay : Math.max(delay, POLL.hiddenMs);
  }

  function scheduleNext(delay = nextInterval()) {
    if (!running) return;
    clearTimeout(timer);
    timer = setTimeout(tick, delay);
  }

  async function tick() {
    if (!running || active) return;
    const request = new AbortController();
    active = request;
    const ctx = context(request.signal);
    try {
      if (!ctx) throw new FetchError('未选择机场', 'config');
      if (mode === 'down' || mode === 'boot') {
        cursor = 0;
        consecutiveFails = 0;
        publishTrail();
      } else {
        // 正在使用的源先按退避间隔重试，连续失败后立刻尝试余下的源。
        try {
          await pullOnce(ctx);
          return;
        } catch (e) {
          if (request.signal.aborted) return;
          lastError = e.message;
          store.patch('feed', { lastError });
          if (++consecutiveFails < FAILS_BEFORE_DOWNGRADE) return;
          cursor++;
          publishTrail();
          if (cursor >= sources.length) throw e;
        }
      }
      await walkChain(ctx);
    } catch (e) {
      if (!request.signal.aborted) enterDown(e.message || '未知错误');
    } finally {
      // 旧机场或旧配置的 finally 不能覆盖新一轮的定时器。
      if (active === request) {
        active = null;
        scheduleNext();
      }
    }
  }

  function cancel() {
    clearTimeout(timer);
    active?.abort();
    active = null;
  }

  function restartChain() {
    cancel();
    sources = buildSources();
    cursor = 0;
    mode = 'boot';
    consecutiveFails = 0;
    retryDelay = CHAIN_RETRY_INITIAL_MS;
    chainRetryAt = lastSuccessAt = lastObservationAt = 0;
    lastError = null;
    sourceId = note = '';
    tracker.reset();
    store.patch('feed', {
      state: mode, label: labelOf(mode), detail: '', sourceId: '',
      count: 0, fetchedAt: 0, lastError: null, trail: [],
    });
    return tick();
  }

  /** 启动预算只控制启动幕。超时后仍由当前请求负责恢复或重试，不并发启动第二轮。 */
  async function start() {
    running = true;
    let timeout;
    const budget = new Promise((resolve) => { timeout = setTimeout(resolve, BOOT_BUDGET_MS); });
    try {
      await Promise.race([restartChain(), budget]);
    } finally {
      clearTimeout(timeout);
    }
  }

  function stop() {
    running = false;
    cancel();
  }

  /** tracker 与观测时刻统一用墙钟，rAF 只提供帧间隔。 */
  function update(dtSec) {
    const frame = tracker.frame(Date.now(), dtSec);
    if (frame.length !== store.get().feed.count) store.patch('feed', { count: frame.length });
    return frame;
  }

  function setVisible(v) {
    if (visible === v) return;
    visible = v;
    if (!active) scheduleNext(v ? 0 : nextInterval());
  }

  function status() {
    return {
      mode, sourceId, note, lastSuccessAt, lastObservationAt, lastError, cursor,
      sources: sources.map((s) => ({ id: s.id, label: s.label, available: s.available() })),
    };
  }

  return {
    start, stop, update, setVisible, status,
    setAirport: restartChain, notifyConfigChanged: restartChain,
    getTracker: () => tracker,
    getMode: () => mode,
  };
}
