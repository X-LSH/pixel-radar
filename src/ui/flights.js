/** 航班列表的搜索、筛选和排序只影响列表，保持地图上的空域完整。 */
import { airlineOf } from '../data/normalize.js';
import { PHASE_LABEL } from '../data/phases.js';
import { distKm } from '../core/geo.js';

const el = (id) => document.getElementById(id);
const tidy = (s) => String(s || '').toUpperCase().replace(/[\s-]/g, '');

export function flightRows(frame, airport, { query = '', filter = 'all', reverse = false } = {}) {
  const needle = tidy(query);
  const rows = [];
  for (const { plane, lat, lon } of frame) {
    if (filter !== 'all' && (filter === 'ground') !== !!plane.onGround) continue;
    const airline = airlineOf(plane.callsign);
    if (needle && ![plane.callsign, plane.hex, plane.registration, airline, plane.typeCode]
      .some((v) => tidy(v).includes(needle))) continue;
    rows.push({ plane, airline, km: distKm(airport.lat, airport.lon, lat, lon) });
  }
  return rows.sort((a, b) => ((a.km - b.km) * (reverse ? -1 : 1)) || a.plane.hex.localeCompare(b.plane.hex));
}

export function createFlights(actions) {
  const list = el('nearby');
  const search = el('flightSearch');
  const filters = el('filter');
  const sort = el('sortBtn');
  const clear = el('clearFilters');
  const template = el('flightTemplate');
  const small = matchMedia('(max-width: 410px)');
  const setHint = () => { search.placeholder = small.matches ? '搜索航班或航司' : '搜索航班号、航司或注册号'; };
  small.addEventListener('change',setHint);
  setHint();
  const nodes = new Map();
  let filter = 'all';
  let reverse = false;
  let frame = [];
  let airport;
  let highlighted;
  let feedState;

  function highlight(hex) {
    if (hex === highlighted) return;
    nodes.get(highlighted)?.classList.remove('is-near');
    highlighted = hex;
    nodes.get(hex)?.classList.add('is-near');
  }

  function render(reset = true) {
    if (reset) list.scrollTop = 0;
    const rows = flightRows(frame, airport, { query: search.value, filter, reverse });
    const keep = new Set(rows.map((r) => r.plane.hex));
    for (const [hex, btn] of nodes) {
      if (!keep.has(hex)) {
        if (hex === highlighted) actions.preview(null);
        btn.remove();
        nodes.delete(hex);
      }
    }
    rows.forEach(({ plane: p, km, airline }, i) => {
      let btn = nodes.get(p.hex);
      if (!btn) {
        btn = template.content.firstElementChild.cloneNode(true);
        btn.dataset.hex = p.hex;
        nodes.set(p.hex, btn);
      }
      const text = [p.callsign || p.hex.toUpperCase(), airline || (p.registration ? '注册号 ' + p.registration : p.typeCode || '航司未知'),
        PHASE_LABEL[p.phase] || '未知', km.toFixed(1) + ' km'];
      const key = text.join('|');
      if (btn.dataset.row !== key) {
        btn.dataset.row = key;
        btn.dataset.phase = p.phase;
        btn.querySelectorAll('b, small, .phase').forEach((part, j) => { part.textContent = text[j]; });
        btn.title = '在雷达上定位 ' + text[0] + '，距机场 ' + text[3];
      }
      if (btn !== list.children[i]) list.insertBefore(btn, list.children[i] || null);
    });
    el('noResult').hidden = !!rows.length;
    clear.hidden = !frame.length && !search.value && filter === 'all';
    if (!rows.length) {
      el('cardHint').textContent = feedState === 'boot' ? '正在读取航班数据…'
        : !frame.length ? '暂时没有可显示的航班'
          : search.value ? '没有找到匹配的航班' : filter === 'ground' ? '暂无地面飞机' : '暂无空中航班';
    }
  }

  function changeFilter(next) {
    filter = next;
    for (const b of filters.children) b.setAttribute('aria-pressed', String(b.dataset.filter === next));
    render();
  }

  filters.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (btn) changeFilter(btn.dataset.filter);
  });
  sort.addEventListener('click', () => {
    reverse = !reverse;
    sort.setAttribute('aria-pressed', String(reverse));
    sort.querySelector('span').textContent = reverse ? '由远到近' : '由近到远';
    render();
  });
  clear.addEventListener('click', () => {
    search.value = '';
    changeFilter('all');
    search.focus();
  });
  search.addEventListener('input', () => render());
  search.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') list.firstElementChild?.click();
    if (e.key === 'ArrowDown') { e.preventDefault(); list.firstElementChild?.focus(); }
  });
  list.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    actions.preview(null);
    actions.focusTarget(btn.dataset.hex);
    if (e.detail === 0) el('clearTarget').focus({ preventScroll: true });
  });
  list.addEventListener('keydown', (e) => {
    if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const btn = e.target.closest('button');
    if (e.key === 'ArrowDown') btn.nextElementSibling?.focus();
    else (btn.previousElementSibling || search).focus();
  });
  for (const event of ['pointerover', 'focusin']) {
    list.addEventListener(event, (e) => {
      if (e.pointerType !== 'touch') actions.preview(e.target.closest('button')?.dataset.hex || null);
    });
  }
  for (const event of ['pointerleave', 'focusout']) list.addEventListener(event, () => actions.preview(null));

  function setNearby(nextFrame, nextAirport, state) {
    if (frame === nextFrame && airport === nextAirport && feedState === state) return;
    const changed = airport !== nextAirport;
    frame = nextFrame;
    airport = nextAirport;
    feedState = state;
    if (changed) {
      search.value = '';
      changeFilter('all');
    } else render(false);
  }
  return { highlight, setNearby, restore: (hex) => nodes.get(hex)?.focus() };
}
