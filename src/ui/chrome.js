/**
 * Pixel Radar · 界面外壳
 * ---------------------------------------------------------------
 * 把 DOM 与状态绑定起来。原则：**这里不做任何业务判断**，
 * 只负责把 store 里的状态画到界面上，以及把用户操作转成 actions 调用。
 * 页面文案统一简体中文；屏内是 ASCII（CRT 字符发生器的能力边界）。
 */

import { validRelayUrl } from '../state/store.js';
import { POLL, SOURCES, VIEW } from '../config.js';
import { resText, agoText, group } from '../data/units.js';
import { compass16 } from '../core/geo.js';

const el = (id) => document.getElementById(id);

export function createChrome({ store, actions }) {
  const refs = {
    airportBtn: el('airportBtn'),
    airportIcao: el('airportIcao'),
    airportIata: el('airportIata'),
    airportName: el('airportName'),
    feedChip: el('feedChip'),
    feedLabel: el('feedLabel'),
    pauseBtn: el('pauseBtn'),
    resetBtn: el('resetBtn'),
    shareBtn: el('shareBtn'),
    fullBtn: el('fullBtn'),
    setBtn: el('setBtn'),
    panel: el('panel'),
    fitBtn: el('fitBtn'),
    mapWarning: el('mapWarning'),
    boot: el('boot'),
    bootLog: el('bootLog'),
    bootBar: el('bootBar'),
    screenBox: el('screenBox'),
    sbs: {
      source: el('sbSource'),
      age: el('sbAge'),
      count: el('sbCount'),
      view: el('sbView'),
      res: el('sbRes'),
      fps: el('sbFps'),
      mode: el('sbMode'),
    },
    stats: {
      count: el('stCount'),
      air: el('stAir'),
      ground: el('stGround'),
      top: el('stTop'),
      fast: el('stFast'),
      hdg: el('stHdg'),
    },
    ringSeg: el('ringSeg'),
    zoomSeg: el('zoomSeg'),
    zoomRead: el('zoomRead'),
    scaleSeg: el('scaleSeg'),
    resNote: el('resNote'),
    toggles: el('toggles'),
    chain: el('chain'),
    relayInput: el('relayInput'),
    relaySave: el('relaySave'),
    relayNote: el('relayNote'),
  };

  /* ── 屏角「数据中断」标记 ──
   * 屏内是 CRT 字符发生器，画不了中文；但这个提示必须一眼看到，
   * 所以用一层贴在画布上方的 DOM 徽标，跟随画布缩放。 */
  const downBadge = document.createElement('div');
  downBadge.className = 'down-badge';
  downBadge.hidden = true;
  downBadge.textContent = '数据中断 · 正在自动重试';
  refs.screenBox.append(downBadge);

  /* ── 事件绑定 ── */
  refs.airportBtn.addEventListener('click', () => actions.openPicker());

  refs.pauseBtn.addEventListener('click', () => actions.togglePause());
  refs.fitBtn.addEventListener('click', () => actions.fitTargets());
  refs.resetBtn.addEventListener('click', () => actions.resetView());
  refs.shareBtn.addEventListener('click', () => actions.screenshot());
  refs.fullBtn.addEventListener('click', () => actions.toggleFullscreen());
  refs.setBtn.addEventListener('click', () => {
    const open = store.get().panelOpen;
    actions.setPanelOpen(!open);
  });

  refs.ringSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-ring]');
    if (btn) actions.setRing(Number(btn.dataset.ring));
  });

  refs.zoomSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-zoom]');
    if (btn) actions.zoomBy(Number(btn.dataset.zoom));
  });

  refs.scaleSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-scale]');
    if (btn) actions.setScale(Number(btn.dataset.scale));
  });

  refs.toggles.addEventListener('change', (e) => {
    const input = e.target.closest('input[data-tg]');
    if (input) actions.setToggle(input.dataset.tg, input.checked);
  });

  function saveRelay() {
    const url = refs.relayInput.value.trim();
    if (!validRelayUrl(url)) {
      refs.relayInput.setAttribute('aria-invalid', 'true');
      refs.relayNote.textContent = '请输入有效的 http 或 https 地址，不含账号密码或 # 片段。留空可清除中继。';
      refs.relayInput.focus();
      return;
    }
    refs.relayInput.removeAttribute('aria-invalid');
    actions.saveRelay(url);
    syncRelay(store.get().relayUrl);
  }

  refs.relaySave.addEventListener('click', saveRelay);
  refs.relayInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveRelay();
    }
  });

  /* ── 渲染 ── */

  function setAirport(airport) {
    refs.mapWarning.hidden = true;
    refs.airportIcao.textContent = airport.icao;
    refs.airportIata.textContent = airport.iata;
    refs.airportName.textContent = airport.cn;
    refs.airportBtn.title = `${airport.cn} · ${airport.en}（${airport.icao}/${airport.iata}）`;
    document.title = `${airport.icao} ${airport.cn} · Pixel Radar`;
  }

  function setMapError() {
    refs.mapWarning.hidden = false;
  }

  function setBoot(text, pct) {
    if (refs.boot.hidden) return;
    if (refs.bootLog.textContent !== text) refs.bootLog.textContent = text;
    refs.bootBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function hideBoot() {
    if (refs.boot.hidden) return;
    refs.boot.classList.add('is-out');
    setTimeout(() => { refs.boot.hidden = true; }, 280);
  }

  function setFeed(feed) {
    const chip = refs.feedChip;
    chip.className = 'chip';
    if (feed.state === 'live') chip.classList.add('chip--live');
    else if (feed.state === 'snapshot') chip.classList.add('chip--snap');
    else if (feed.state === 'down') chip.classList.add('chip--down');
    refs.feedLabel.textContent = feed.label;

    chip.title = [
      `数据源：${feed.sourceId || '—'}`,
      feed.fetchedAt ? `获取于：${new Date(feed.fetchedAt).toLocaleTimeString('zh-CN')}` : '',
      feed.lastError ? `最近错误：${feed.lastError}` : '',
    ].filter(Boolean).join('\n');

    downBadge.hidden = feed.state !== 'down';

    // 侧栏链路
    const items = refs.chain.querySelectorAll('li');
    for (const li of items) {
      const id = li.dataset.src;
      const hit = (feed.trail || []).find((t) => t.id === id);
      li.removeAttribute('data-state');
      const em = li.querySelector('em');
      if (!hit) continue;
      if (hit.state === 'active') li.dataset.state = 'active';
      else if (hit.state === 'fail') li.dataset.state = 'fail';
      else if (hit.state === 'skip') li.dataset.state = 'skip';

      const probing = feed.state === 'boot' || feed.state === 'down' || feed.lastError;
      if (hit.state === 'skip') em.textContent = '未配置';
      else if (hit.state === 'fail') em.textContent = '不可用';
      else if (hit.state === 'active') em.textContent = probing ? '探测中' : '使用中';
      else em.textContent = '待探测';
    }
  }

  function setStats(s) {
    refs.stats.count.textContent = String(s.count);
    refs.stats.air.textContent = String(s.air);
    refs.stats.ground.textContent = String(s.ground);
    refs.stats.top.textContent = s.topAlt == null ? '—' : `${group(s.topAlt)} ft`;
    refs.stats.fast.textContent = s.fastestKt == null ? '—' : `${group(s.fastestKt)} kt`;
    refs.stats.hdg.textContent = s.busiestHdg == null ? '—' : `${compass16(s.busiestHdg)} ${s.busiestHdg}\u00b0`;
  }

  function setStatus(o) {
    const { feed, view, resolution, fps, paused } = o;
    refs.sbs.source.textContent = `源 ${feed.sourceId || '—'}`;
    refs.sbs.age.textContent = feed.fetchedAt ? `更新 ${agoText(feed.fetchedAt)}` : '更新 —';
    const staleMs = feed.state === 'snapshot' ? SOURCES.snapshotStaleMs : POLL.staleMs;
    const delayed = !!feed.fetchedAt && Date.now() - feed.fetchedAt > staleMs;
    refs.sbs.age.classList.toggle('is-delayed', delayed);
    refs.sbs.age.title = feed.fetchedAt ? new Date(feed.fetchedAt).toLocaleString('zh-CN') : '';
    refs.sbs.count.textContent = `屏内 ${o.visible} / ${o.count}`;
    refs.fitBtn.disabled = !o.count;
    refs.sbs.view.textContent = `${view.ringKm}km · ${(view.kmPerPx * 1000).toFixed(0)} m/px`;
    refs.sbs.res.textContent = resText(resolution.w, resolution.h, resolution.scale);
    refs.sbs.fps.textContent = `${Math.round(fps)} fps`;

    refs.sbs.mode.hidden = !paused && feed.state !== 'down';
    if (paused) refs.sbs.mode.textContent = '已暂停';
    else if (feed.state === 'down') refs.sbs.mode.textContent = '数据中断 · 上游不可用，自动重试中';
    else refs.sbs.mode.textContent = '';

    refs.zoomRead.textContent = `${view.zoomMult.toFixed(view.zoomMult < 1 ? 2 : 1)}×`;
    refs.resNote.textContent = `逻辑分辨率 ${resolution.w}×${resolution.h} · ${resolution.scale}× 放大`;

    refs.pauseBtn.setAttribute('aria-label', paused ? '继续' : '暂停');
    const [out, zoomIn] = refs.zoomSeg.querySelectorAll('button');
    out.disabled = view.zoomIndex === 0;
    zoomIn.disabled = view.zoomIndex === VIEW.zoomMults.length - 1;
    refs.pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
  }

  /** 把设置回填到控件（启动时与恢复默认时调用） */
  function syncControls(s) {
    for (const btn of refs.ringSeg.querySelectorAll('button')) {
      const checked = Number(btn.dataset.ring) === s.ringKm;
      btn.classList.toggle('is-on', checked);
      btn.setAttribute('aria-pressed', String(checked));
    }
    for (const btn of refs.scaleSeg.querySelectorAll('button')) {
      const checked = Number(btn.dataset.scale) === s.scale;
      btn.classList.toggle('is-on', checked);
      btn.setAttribute('aria-pressed', String(checked));
    }
    for (const input of refs.toggles.querySelectorAll('input[data-tg]')) {
      input.checked = !!s[input.dataset.tg];
    }
  }

  function syncRelay(url) {
    refs.relayInput.value = url;
    refs.relayNote.textContent = url
      ? '已保存，将优先使用该中继。'
      : '留空则使用静态快照；快照不可用时报「数据中断」并自动重试，绝不造数。';
  }

  syncRelay(store.get().relayUrl);

  function setPanelOpen(open) {
    store.set({ panelOpen: open });
    document.getElementById('app').dataset.panel = open ? 'open' : 'collapsed';
    refs.setBtn.setAttribute('aria-expanded', String(open));
    refs.setBtn.title = open ? '收起控制面板' : '展开控制面板';
    refs.setBtn.setAttribute('aria-label', refs.setBtn.title);
  }

  function setCrtEnabled(on) {
    document.getElementById('app').dataset.crt = on ? 'on' : 'off';
  }

  return {
    refs,
    setAirport, setMapError, setBoot, hideBoot, setFeed, setStats, setStatus,
    syncControls, setPanelOpen, setCrtEnabled,
  };
}
