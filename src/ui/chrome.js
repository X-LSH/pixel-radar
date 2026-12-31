/** 将数据、视图和显示偏好同步到可见控件。 */
import { validRelayUrl } from '../state/store.js';
import { POLL, SOURCES, VIEW } from '../config.js';
import { group, ftToM, ktToKmh } from '../data/units.js';
import { compass16 } from '../core/geo.js';

const el = (id) => document.getElementById(id);
function text(id, value) {
  const node = el(id);
  if (node.textContent !== value) node.textContent = value;
}

/** 顶栏采用简短时间，详情保留精确到秒的观测时刻。 */
export function ageLabel(ts, now = Date.now()) {
  if (!ts) return '';
  const min = Math.floor((now - ts) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  if (min < 1440) return Math.floor(min / 60) + ' 小时' + (min % 60 ? ' ' + min % 60 + ' 分' : '') + '前';
  return Math.floor(min / 1440) + ' 天前';
}

export function createChrome({ store, actions }) {
  const refs = { fullBtn: el('fullBtn') };
  const app = el('app');
  const settings = el('settings');
  const data = el('dataDialog');
  const chip = el('feedChip');
  const relay = el('relayInput');
  const onClick = (id, handler) => el(id).addEventListener('click',handler);
  for (const [id, act] of Object.entries({
    airportBtn:'openPicker', switchBtn:'openPicker', pauseBtn:'togglePause', fitBtn:'fitTargets', offscreen:'fitTargets',
    resetBtn:'resetView', shareBtn:'screenshot', fullBtn:'toggleFullscreen', retryBtn:'retry',
  })) onClick(id, () => actions[act]());
  for (const id of ['setBtn','mobileList']) onClick(id, () => actions.setPanelOpen(!store.get().panelOpen));

  function show(dialog) {
    dialog.showModal();
    dialog.querySelector('.modal-scroll').scrollTop = 0;
  }
  onClick('settingsBtn', () => show(settings));
  onClick('closeSettings', () => settings.close());
  onClick('closeData', () => data.close());
  for (const id of ['statsBtn','feedChip','dataBtn']) onClick(id, () => show(data));
  for (const dialog of [settings,data]) {
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  }

  for (const [id, key, act] of [['ringSeg','ring','setRing'], ['zoomSeg','zoom','zoomBy'], ['scaleSeg','scale','setScale']]) {
    onClick(id, (e) => {
      const btn = e.target.closest('button');
      if (btn) actions[act](Number(btn.dataset[key]));
    });
  }
  el('toggles').addEventListener('change', (e) => {
    const input = e.target.closest('input[data-tg]');
    if (input) actions.setToggle(input.dataset.tg, input.checked);
  });
  function saveRelay() {
    const url = relay.value.trim();
    if (!validRelayUrl(url)) {
      relay.setAttribute('aria-invalid','true');
      text('relayNote','请使用 HTTP 或 HTTPS 地址，不要包含账号、密码或 # 片段。');
      relay.focus();
      return;
    }
    relay.removeAttribute('aria-invalid');
    actions.saveRelay(url);
    text('relayNote', url ? '已保存，正在尝试连接中继。' : '已清除中继，正在读取快照。');
  }
  onClick('relaySave',saveRelay);
  relay.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveRelay(); }
  });
  relay.value = store.get().relayUrl;
  text('relayNote', '清空地址并保存可恢复默认数据源。');

  function setAirport(airport) {
    el('mapWarning').hidden = true;
    text('airportIata', airport.iata);
    text('airportName', airport.cn.endsWith('机场') ? airport.cn : airport.cn + '机场');
    el('airportBtn').title = `切换机场 · ${airport.en}（${airport.icao}/${airport.iata}）`;
    el('airportBtn').setAttribute('aria-label',`切换机场，当前为${airport.cn} ${airport.iata}`);
    document.title = `${airport.icao} ${airport.cn} · Pixel Radar`;
  }

  function setPanelOpen(open) {
    store.set({ panelOpen: open });
    app.dataset.panel = open ? 'open' : 'collapsed';
    for (const id of ['setBtn','mobileList']) el(id).setAttribute('aria-expanded',String(open));
    el('setBtn').title = open ? '收起航班列表' : '展开航班列表';
    el('setBtn').setAttribute('aria-label', el('setBtn').title);
  }

  function setBoot(label, pct) {
    text('bootLog',label);
    el('bootBar').style.width = pct + '%';
  }
  function hideBoot() {
    el('boot').classList.add('is-out');
    setTimeout(() => { el('boot').hidden = true; }, 260);
  }

  function setFeed(feed) {
    for (const li of el('chain').children) {
      const hit = feed.trail?.find((t) => t.id === li.dataset.src);
      const state = hit?.state || 'idle';
      li.dataset.state = state;
      const trying = feed.state === 'boot' || feed.state === 'down' || feed.lastError;
      li.querySelector('em').textContent = {
        active: trying ? '连接中' : '使用中', fail:'暂不可用', skip:'未配置', idle:'备用',
      }[state];
    }
  }

  function setStats(s) {
    text('stCount',String(s.count));
    text('stAir',String(s.air));
    text('stGround',String(s.ground));
    text('stTop',s.topAlt == null ? '—' : group(ftToM(s.topAlt)) + ' m');
    text('stFast',s.fastestKt == null ? '—' : group(ktToKmh(s.fastestKt)) + ' km/h');
    text('stHdg',s.busiestHdg == null ? '—' : `${compass16(s.busiestHdg)} ${s.busiestHdg}°`);
    text('mobileCount',s.count + ' 架');
  }

  function syncObservation(feed, count, paused) {
    const { state, fetchedAt } = feed;
    const down = state === 'down';
    const loading = state === 'boot';
    const snapshot = state === 'snapshot';
    const delayed = !!fetchedAt && Date.now() - fetchedAt > (snapshot ? SOURCES.snapshotStaleMs : POLL.staleMs);
    const stamp = fetchedAt ? new Date(fetchedAt).toLocaleString('zh-CN', {hour12:false}) : '';
    const source = feed.sourceId?.split(' · ')[0] || 'ADS-B';
    chip.dataset.feed = state;
    chip.classList.toggle('is-delayed',delayed);
    text('feedLabel',snapshot ? '快照' : down ? '暂无数据' : loading ? '连接中' : '实时');
    text('sbAge',ageLabel(fetchedAt));
    chip.title = stamp ? `${source} · 观测于 ${stamp}，点击查看详情` : '查看数据来源';
    text('sbSource','数据来源 ' + source);
    text('observedAt',stamp ? '观测时间（本地）' + stamp : '暂无观测时间');
    text('feedExplanation', snapshot ? `当前显示 ${source} 的定时快照。飞机位置以采集时刻为准，新快照到达后更新。`
      : down ? '当前数据源没有返回可用的位置，系统将自动重试。'
        : loading ? '正在按顺序连接可用的数据源。' : `正在通过 ${source} 获取航班数据，前台约每 5 秒检查一次。`);
    el('sbMode').hidden = !paused && !(down && count);
    text('sbMode',paused ? '已暂停' : down ? '更新中断，保留上次观测' : '');
    const noData = !count && (down || loading);
    el('noData').hidden = !noData;
    if (noData) {
      text('emptyTitle',loading ? '正在查找附近航班' : '暂时没有可用的航班数据');
      text('emptyText',loading ? '正在连接数据源…' : '数据可能延迟或缺少覆盖，正在自动重试。');
      el('retryBtn').disabled = loading;
    }
  }

  function setStatus({feed, view, resolution, fps, paused, visible, count, overview}) {
    syncObservation(feed,count,paused);
    text('sbCount',`屏内 ${visible} / ${count}`);
    el('fitBtn').disabled = !count;
    el('offscreen').hidden = !count || visible > 0;
    el('fitBtn').setAttribute('aria-pressed',String(overview));
    const radius = store.get().pixelMode ? view.ringKm : +(view.ringKm / view.zoomMult).toFixed(1);
    text('sbView',`${radius}km · ${(view.kmPerPx / resolution.scale * 1000).toFixed(0)} m/px`);
    text('sbRes',`${resolution.w * resolution.scale}×${resolution.h * resolution.scale}`);
    text('sbFps',Math.round(fps) + ' fps');
    text('zoomRead',String(view.zoomMult) + '×');
    text('resNote',`逻辑分辨率 ${resolution.w}×${resolution.h} · ${resolution.scale}× 放大`);
    el('pauseBtn').setAttribute('aria-pressed',String(paused));
    el('pauseBtn').setAttribute('aria-label',paused ? '继续' : '暂停');
    text('pauseText',paused ? '继续' : '暂停');
    const [zoomIn,out] = el('zoomSeg').children;
    out.disabled = view.zoomIndex === 0;
    zoomIn.disabled = view.zoomIndex === VIEW.zoomMults.length - 1;
    for (const btn of el('ringSeg').children) {
      const checked = !overview && view.zoomIndex === VIEW.defaultZoomIndex && Number(btn.dataset.ring) === view.ringKm;
      btn.classList.toggle('is-on',checked);
      btn.setAttribute('aria-pressed',String(checked));
    }
  }

  function syncControls(s) {
    app.dataset.crt = s.crt ? 'on' : 'off';
    app.dataset.classic = String(s.pixelMode);
    el('classicOptions').hidden = !s.pixelMode;
    for (const btn of el('scaleSeg').children) {
      const checked = Number(btn.dataset.scale) === s.scale;
      btn.classList.toggle('is-on',checked);
      btn.setAttribute('aria-pressed',String(checked));
    }
    for (const input of el('toggles').querySelectorAll('input')) {
      input.checked = !!s[input.dataset.tg];
      input.disabled = !s.crt && ['scanlines','vignette','noise'].includes(input.dataset.tg);
    }
  }
  return {refs, setAirport, setMapError: () => { el('mapWarning').hidden = false; },
    setBoot, hideBoot, setFeed, setStats, setStatus, syncControls, setPanelOpen};
}
