/** Pixel Radar · 主控：组合舞台、数据管线和界面，驱动主循环。 */

import { PERF, VIEW, CLAMP } from './config.js';
import { createStore } from './state/store.js';
import { createStage } from './render/stage.js';
import { computeStats, coverage } from './render/planes.js';
import { createPipeline } from './data/pipeline.js';
import { createChrome } from './ui/chrome.js';
import { createInfoCard } from './ui/infocard.js';
import { createPicker, recommendAirport } from './ui/picker.js';
import { bindInputs } from './ui/inputs.js';
import { exportPng } from './ui/export-png.js';
import { installDevHooks } from './dev-hooks.js';
import { AIRPORT_BY_ICAO } from './data/airports.js';
import { loadShapes } from './data/shapes/index.js';
import { kmToNm } from './data/units.js';

const $ = (id) => document.getElementById(id);

/** GitHub Pages 直读 data 分支，其它环境同时尝试本地文件与兜底仓库。 */
function detectRepo() {
  const m = /^([a-z0-9-]+)\.github\.io$/i.exec(location.hostname);
  if (!m) return '';
  const seg = location.pathname.split('/').filter(Boolean);
  // 用户主页仓库（x-lsh.github.io/）与项目仓库（x-lsh.github.io/repo/）两种情况
  return seg.length ? `${m[1]}/${seg[0]}` : `${m[1]}/${m[1]}.github.io`;
}

async function boot() {
  const store = createStore();
  const settings = store.get();
  const saved = AIRPORT_BY_ICAO[settings.airportIcao];
  const airport = saved || recommendAirport();
  store.set({ airportIcao: airport.icao }, { silent: true });
  store.set({ airport }, { silent: true });
  const canvas = $('screen');
  const stage = createStage({ canvas, settings });
  stage.setRing(settings.ringKm);
  stage.zoomTo(settings.zoomIndex);
  const actions = {};
  const chrome = createChrome({ store, actions });
  const card = createInfoCard({ actions });
  const viewport = $('viewport');
  let frame = [];
  let hoverHex = null;
  let selectedHex = store.get().selectedHex;
  let followHex = store.get().followHex;
  let statsAcc = 0;
  let fps = 60;
  let booted = false;
  let airportVersion = 0;
  let pausedFeed = null;
  let fittedObservation = 0;
  const narrow = window.matchMedia('(max-width: 940px)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const pipeline = createPipeline({
    store,
    getRelayUrl: () => store.get().relayUrl,
    getAirport: () => store.get().airport,
    getSnapshotConfig: () => ({ repo: detectRepo(), branch: 'data' }),
    getRadiusNm: () => {
      const v = stage.view;
      const r = stage.resolution;
      const viewRadiusKm = Math.hypot(r.w / 2, r.h / 2) * v.kmPerPx;
      return CLAMP(Math.round(kmToNm(viewRadiusKm) * 1.15), 10, 250);
    },
  });
  Object.assign(actions, {
    openPicker: () => picker.open(),
    togglePause: () => {
      const next = !store.get().paused;
      pausedFeed = next ? store.get().feed : null;
      store.set({ paused: next });
      chrome.setStatus(statusOf());
    },
    resetView: () => {
      stage.resetView();
      store.set({ overview: false });
      store.set({ zoomIndex: VIEW.defaultZoomIndex }); // 档位复位必须写回 store，否则下次滚轮跨档跳变
      setFollow(null);
      chrome.syncControls(store.get());
      chrome.setStatus(statusOf());
    },
    fitTargets: () => {
      if (!frame.length) return;
      const { ringKm, zoomIndex } = coverage(frame, stage.proj, stage.resolution, settings.ringKm);
      setFollow(null);
      stage.resetView();
      stage.setRing(ringKm);
      stage.zoomTo(zoomIndex);
      store.set({ ringKm, zoomIndex, overview: true });
      chrome.syncControls(settings);
      chrome.setStatus(statusOf());
    },
    retry: () => pipeline.notifyConfigChanged(),
    preview: (hex) => {
      hoverHex = hex;
      card.highlight(hex);
    },
    pan: (x, y) => {
      store.set({ overview: false });
      stage.panBy(x, y);
    },
    screenshot: () => exportPng({
      canvas,
      resolution: stage.resolution,
      airport: store.get().airport,
      ringKm: settings.pixelMode ? settings.ringKm : +(settings.ringKm / stage.view.zoomMult).toFixed(1),
      feed: pausedFeed || settings.feed,
    }),
    toggleFullscreen: () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {
          chrome.refs.fullBtn.title = '浏览器拒绝了全屏请求';
        });
      } else {
        document.exitFullscreen?.();
      }
    },
    setPanelOpen: (open) => {
      actions.preview(null);
      chrome.setPanelOpen(open);
      if (open && !selectedHex) card.setNearby(frame, settings.airport, settings.feed.state);
      requestAnimationFrame(() => handleResize());
    },
    setRing: (km) => {
      if (!VIEW.rings.includes(km)) return;
      actions.resetView();
      store.set({ ringKm: km });
      stage.setRing(km);
      chrome.syncControls(store.get());
      chrome.setStatus(statusOf());
    },
    zoomBy: (dir, anchor) => {
      const idx = store.get().zoomIndex + dir;
      const clamped = CLAMP(idx, 0, VIEW.zoomMults.length - 1);
      if (clamped === store.get().zoomIndex && dir !== 0) return;
      store.set({ zoomIndex: clamped, overview: false });
      stage.zoomTo(clamped, anchor);
      chrome.setStatus(statusOf());
    },
    setScale: (v) => {
      store.set({ scale: v });
      handleResize();
      chrome.syncControls(store.get());
    },
    setToggle: (key, val) => {
      store.set({ [key]: val });
      chrome.syncControls(settings);
      if (key === 'pixelMode') handleResize();
    },
    saveRelay: (url) => {
      store.set({ relayUrl: url });
      clearFrame();
      pipeline.notifyConfigChanged();
    },
    focusTarget: (hex) => setSelected(hex),
    toggleFollow: () => setFollow(followHex ? null : selectedHex),
    getRelayUrl: () => store.get().relayUrl,
    getFollow: () => followHex,
    setFollow: (hex) => setFollow(hex),
    setSelected: (hex) => setSelected(hex),
    hover: (x, y) => {
      const item = stage.pick(x, y, frame, 14);
      const next = item ? item.hex : null;
      if (next !== hoverHex) actions.preview(next);
      canvas.style.cursor = next ? 'pointer' : '';
    },
    pickAtClient: (clientX, clientY) => {
      const rect = canvas.getBoundingClientRect();
      const s = stage.resolution.scale;
      return stage.pick((clientX - rect.left) / s, (clientY - rect.top) / s, frame, 16);
    },
    zoom: (dir, anchor) => actions.zoomBy(dir, anchor),
  });
  const picker = createPicker({
    current: () => store.get().airport.icao,
    onPick: (ap) => selectAirport(ap),
  });
  bindInputs({
    canvas,
    stage,
    actions,
    isPickerOpen: () => picker.isOpen(),
  });
  function setSelected(hex) {
    const wasFollowing = !!followHex;
    if (hex !== followHex) setFollow(null);
    if (!hex && wasFollowing && frame.length) actions.fitTargets();
    selectedHex = hex;
    store.set({ selectedHex: hex }, { silent: true });
    actions.preview(null);
    if (hex && !settings.panelOpen) actions.setPanelOpen(true);
    const item = frame.find((f) => f.hex === hex);
    card.update(item?.plane, { airport: settings.airport, followHex });
    if (item) {
      card.reveal();
      // 列表和地图联动时保留机场参照。只有主动跟随才把镜头锁定在航班。
      handleResize();
      const p = stage.proj.toPixel(item.lat, item.lon);
      const { w,h,scale } = stage.resolution;
      const edge = 24 / scale;
      if (!followHex && (p.x < edge || p.y < edge || p.x > w-edge || p.y > h-edge)) {
        actions.fitTargets();
      }
    } else card.setNearby(frame, settings.airport, settings.feed.state);
  }
  function setFollow(hex) {
    if (hex && hex !== followHex) {
      const target = frame.find((f) => f.hex === hex);
      if (!target) return;
      stage.focusOn(target.lat, target.lon);
      store.set({ zoomIndex: stage.view.zoomIndex, overview: false });
    }
    followHex = hex;
    store.set({ followHex: hex }, { silent: true });
    card.setFollowVisible(!!hex);
  }
  /** 机场和数据源切换时立即清空旧画面。若正在暂停，只接收新场景的第一帧。 */
  function clearFrame() {
    frame = [];
    fittedObservation = 0;
    pausedFeed = null;
    setSelected(null);
    chrome.setStats(computeStats(frame));
    canvas.style.cursor = '';
  }
  // 地景与航班并行加载。先画机场和距离环，慢请求只允许补当前机场的底图。
  async function showMap(ap) {
    const version = ++airportVersion;
    stage.setAirport(ap, { COASTLINE: [], URBAN: [], LAKES: [] });
    chrome.setAirport(ap);
    try {
      const shapes = await loadShapes(ap.icao);
      if (version === airportVersion && shapes) stage.setAirport(ap, shapes, shapes.CLIP_DEG);
    } catch {
      if (version === airportVersion) chrome.setMapError();
    }
  }
  function selectAirport(ap) {
    if (ap === settings.airport) return;
    store.set({ airportIcao: ap.icao, airport: ap });
    clearFrame();
    showMap(ap);
    pipeline.setAirport();
    chrome.setStatus(statusOf());
  }
  function statusOf() {
    const s = store.get();
    return {
      feed: pausedFeed || s.feed,
      visible: coverage(frame, stage.proj, stage.resolution, settings.ringKm).visible,
      count: frame.length,
      overview: s.overview,
      view: stage.view,
      resolution: stage.resolution,
      fps,
      paused: s.paused,
    };
  }
  function handleResize() {
    const rect = viewport.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    const changed = stage.resize(rect.width, rect.height);
    store.patch('resolution', stage.resolution);
    if (changed && followHex) {
      const f = frame.find(item => item.hex === followHex);
      if (f) stage.focusOn(f.lat, f.lon);
    }
    if (changed) chrome.setStatus(statusOf());
  }
  const ro = new ResizeObserver(() => handleResize());
  ro.observe(viewport);
  window.addEventListener('orientationchange', () => setTimeout(handleResize, 120));
  let last = performance.now();
  let lastPaint = last;
  let acc = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    const rawDt = now - last;
    last = now;
    if (document.hidden) return;
    const paused = store.get().paused;
    const targetFps = paused ? PERF.fpsIdle : PERF.fpsActive;
    const interval = 1000 / targetFps;
    acc += Math.min(200, rawDt);
    if (acc < interval - 0.1) return;
    const step = Math.max(1, Math.min(200, now - lastPaint));
    lastPaint = now;
    acc = Math.max(0, acc - interval) % interval;
    const dtSec = Math.min(0.5, step / 1000);
    fps += (1000 / step - fps) * 0.08;
    // 暂停时不推进外推 —— 画面必须真的静止，而不是慢慢漂
    if (!paused || !pausedFeed || (!frame.length && settings.feed.count)) {
      frame = pipeline.update(dtSec);
      if (paused) pausedFeed = settings.feed;
      if (frame.length && settings.overview && fittedObservation !== settings.feed.fetchedAt) {
        if (!fittedObservation || settings.feed.state === 'snapshot') actions.fitTargets();
        fittedObservation = settings.feed.fetchedAt;
      }
    }
    // 跟随：把镜头平滑推向目标
    if (followHex && !paused) {
      const item = frame.find((f) => f.hex === followHex);
      if (item) stage.centerOn(item.lat, item.lon, !reducedMotion.matches);
      else setFollow(null); // 目标已消失
    }
    const selected = selectedHex ? frame.find((f) => f.hex === selectedHex) : null;
    if (!selected && selectedHex) setSelected(null);
    stage.render(frame, {
      now,
      dtMs: step,
      feed: pausedFeed || settings.feed,
      selectedHex,
      hoverHex,
      paused,
      reducedMotion: reducedMotion.matches,
    });
    // 信息卡与统计按低频更新，避免每帧改 DOM
    card.update(selected ? selected.plane : null, {
      airport: store.get().airport,
      followHex,
    });
    statsAcc += step;
    if (statsAcc >= 500) {
      statsAcc = 0;
      const s = computeStats(frame);
      chrome.setStats(s);
      if (!selected && settings.panelOpen) card.setNearby(frame, settings.airport, settings.feed.state);
      store.patch('stats', s);
      chrome.setStatus(statusOf());
    }
  }
  document.addEventListener('visibilitychange', () => {
    pipeline.setVisible(!document.hidden);
    if (!document.hidden) {
      lastPaint = last = performance.now();
      acc = 0;
    }
  });
  document.addEventListener('fullscreenchange', () => setTimeout(handleResize, 80));
  store.subscribe((s, changed) => {
    if (changed.includes('relayUrl')) chrome.syncControls(s);
    if (changed.includes('feed')) chrome.setFeed(s.feed);
  });
  chrome.setPanelOpen(!narrow.matches);
  narrow.addEventListener('change', () => actions.setPanelOpen(!narrow.matches));
  chrome.syncControls(settings);
  chrome.setFeed(settings.feed);
  handleResize();
  showMap(airport);
  chrome.setBoot('正在接入空域数据…', 62);
  requestAnimationFrame(loop);
  await pipeline.start();
  chrome.setBoot(pipeline.getMode() === 'down' ? '空域数据不可用 · 界面将持续自动重试' : '雷达就位', 100);
  setTimeout(() => {
    chrome.hideBoot();
    booted = true;
  }, 220);
  // 验证钩子（真实浏览器 E2E 用；不参与任何业务逻辑，删除后页面照常运行）
  installDevHooks({
    store,
    stage,
    pipeline,
    actions,
    getFrame: () => frame,
    isReady: () => booted,
  });
}

boot().catch((e) => {
  console.error('[pixel-radar] 启动失败', e);
  const boot = document.getElementById('boot');
  const log = document.getElementById('bootLog');
  if (log) log.textContent = `启动失败：${e && e.message ? e.message : e}`;
  if (boot) boot.querySelector('.boot__bar').style.background = '#ff4d4d';
});
