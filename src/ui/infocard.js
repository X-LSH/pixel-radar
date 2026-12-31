/**
 * Pixel Radar · 目标信息卡
 * ---------------------------------------------------------------
 * 规格要求的信息卡字段：呼号、航班号、ICAO24、注册号、机型、航空公司、
 * 国家、高度、地速、航向、垂直速度、经纬度、距机场距离、最后更新、数据源。
 *
 * 两条纪律：
 *  1. **缺字段显示「—」并说明原因**，绝不用 0 假装有值
 *     （0 英尺和「没有高度数据」是两件事）。
 *  2. 更新节流到 1 秒（规格要求），否则每帧改 DOM 会明显掉帧。
 */

import { PERF } from '../config.js';
import { PHASE_LABEL } from '../data/phases.js';
import { airlineOf, flightNumberOf } from '../data/normalize.js';
import { resolveCountry, countryLabel } from '../data/countries.js';
import { distKm } from '../core/geo.js';
import { createFlights } from './flights.js';
import { agoText, group, ftToM, ktToKmh } from '../data/units.js';

const el = (id) => document.getElementById(id);

export function createInfoCard({ actions }) {
  const cardEmpty = el('cardEmpty');
  const cardBody = el('cardBody');
  const cCallsign = el('cCallsign');
  const cPhase = el('cPhase');
  const cAirline = el('cAirline');
  const cFields = el('cFields');
  const cSource = el('cSource');
  const cAge = el('cAge');
  const unfollowBtn = el('unfollowBtn');

  const clear = el('clearTarget');
  const flights = createFlights(actions);
  let lastRender = 0;
  let lastPlane = null;

  clear.addEventListener('click', (e) => {
    const prior = lastPlane?.hex;
    actions.setSelected(null);
    if (e.detail === 0 && prior) flights.restore(prior);
  });
  unfollowBtn.addEventListener('click', () => actions.toggleFollow());

  function reveal() {
    cardBody.scrollTop = 0;
  }

  const TYPE_CLASS_CN = {
    wide: '宽体', narrow: '窄体', prop: '螺旋桨', heli: '旋翼', unknown: '未识别',
  };

  /** 行定义：k 为标签，get 取值，cls/vs 决定强调色 */
  const ROWS = [
    { k: '距机场', get: (p, ap) => ap ? `${distKm(ap.lat, ap.lon, p.lat, p.lon).toFixed(1)} km` : '—' },
    { k: '航向', get: (p) => p.has?.track ? `${Math.round(p.trackDeg) % 360}°` : '—' },
    { k: '飞行高度', get: (p) => p.onGround ? '地面' : p.altFt == null ? '—' : `${p.altIsGeom ? '≈ ' : ''}${group(ftToM(p.altFt))} m` },
    { k: '地速', get: (p) => p.gsKt == null ? '—' : `${group(ktToKmh(p.gsKt))} km/h` },
    { k: '航班呼号', get: (p) => flightNumberOf(p.callsign) || p.callsign || '—' },
    { k: '飞机地址 (ICAO24)', get: (p) => p.hex.toUpperCase() },
    { k: '注册号', get: (p) => p.registration || '—' },
    { k: '机型', get: (p) => (p.typeCode ? `${p.typeCode}（${TYPE_CLASS_CN[p.typeClass] || '未识别'}）` : '—') },
    { k: '国家', get: (p) => {
      const c = resolveCountry(p);
      return c.name ? countryLabel(c.name) : '—';
    } },
    { k: '垂直速度', get: (p) => p.has?.vs ? `${(ftToM(p.vsFpm) / 60).toFixed(1)} m/s` : '—' },
    { k: '经纬度', get: (p) => `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}` },
  ];

  function renderEmpty() {
    cardEmpty.hidden = false;
    cardBody.hidden = true;
    unfollowBtn.hidden = true;
    clear.hidden = true;
    el('mobileTitle').textContent = '附近航班';
    el('mobileCount').hidden = false;
  }

  function buildRows(plane, airport) {
    const frag = document.createDocumentFragment();
    for (const row of ROWS) {
      const wrap = document.createElement('div');
      wrap.className = 'kv__row';

      const k = document.createElement('dt');
      k.className = 'kv__k';
      k.textContent = row.k;

      const v = document.createElement('dd');
      v.className = 'kv__v';
      v.textContent = row.get(plane, airport);
      v.title = v.textContent === '—' ? '本次观测未提供该信息' : v.textContent;

      wrap.append(k, v);
      frag.append(wrap);
    }
    cFields.replaceChildren(frag);
  }

  /**
   * @param {object|null} plane 当前选中的目标（归一化模型）
   * @param {object} ctx { airport, followHex }
   */
  function update(plane, ctx) {
    if (!plane) {
      if (lastPlane) renderEmpty();
      lastPlane = null;
      return;
    }

    const now = Date.now();
    if (plane === lastPlane && now - lastRender < PERF.cardThrottleMs) return;
    lastRender = now;
    cAge.textContent = plane.obsAt ? agoText(plane.obsAt, now) : '—';
    if (plane === lastPlane) return;
    lastPlane = plane;

    el('mobileCount').hidden = true;
    el('mobileTitle').textContent = '航班详情 · ' + (plane.callsign || plane.hex.toUpperCase());
    el('cIcon').dataset.phase = plane.phase;
    cardEmpty.hidden = true;
    cardBody.hidden = false;
    clear.hidden = false;
    setFollowVisible(!!ctx.followHex);
    cCallsign.textContent = plane.callsign || plane.hex.toUpperCase();

    const phaseLabel = PHASE_LABEL[plane.phase] || '—';
    cPhase.textContent = phaseLabel;
    cPhase.dataset.phase = plane.phase || 'unknown';

    const airline = airlineOf(plane.callsign);
    cAirline.textContent = airline
      ? airline
      : plane.callsign
        ? `承运人 ${plane.callsign.slice(0, 3)}（未收录）`
        : '未识别承运人';

    buildRows(plane, ctx.airport);

    const country = resolveCountry(plane);
    const srcLabel = plane.source?.split(' · ')[0] || '未知来源';
    cSource.textContent = country.source === 'hexblock' ? `${srcLabel} · 国别按地址块推断` : srcLabel;
  }

  function setFollowVisible(on) {
    unfollowBtn.hidden = !lastPlane;
    unfollowBtn.setAttribute('aria-pressed', String(on));
    unfollowBtn.querySelector('span').textContent = on ? '取消跟随' : '跟随航班';
  }

  return { update, reveal, ...flights, setFollowVisible };
}
