/**
 * Pixel Radar · 数据源适配层
 * ---------------------------------------------------------------
 * 每个数据源都实现同一个契约，管线只按顺序试，不关心细节：
 *
 *   {
 *     id, label, license,
 *     kind: 'remote' | 'static' | 'local',
 *     run(ctx, signal) -> Promise<{ records, sourceId, fetchedAt, note? }>
 *   }
 *
 * ⚠ 关于 CORS 的现实（2026-09 实测，见 README「数据源现状」一节）：
 *   上游 ADS-B 聚合源（adsb.lol / airplanes.live）**不发送
 *   Access-Control-Allow-Origin**，浏览器无法直连。
 *   airplanes.live 已对未报备客户端返回 403，OpenSky 只允许自身来源。
 *   因此「直接聚合源」这条路径保留但预期失败，真正的实时通路是
 *   用户自备中继；静态快照则用于零配置开箱可用。
 */

import { POLL, SOURCES } from '../config.js';
import { extractRecords, normalizePlane, openSkyToRaw } from './normalize.js';
import { bboxAround } from './units.js';

/* ================================================================
 * 通用 fetch
 * ================================================================ */

export class FetchError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'FetchError';
    this.kind = kind || 'network';
  }
}

/**
 * 带超时的 JSON 拉取。
 * 明确区分「网络失败」与「被 CORS 拦截」—— 后者在浏览器里
 * 只能看到一个笼统的 TypeError，因此这里把它翻译成可读原因。
 */
export async function fetchJson(url, { signal, timeoutMs = POLL.timeoutMs, headers } = {}) {
  if (signal?.aborted) throw new FetchError('已取消', 'abort');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ctl.abort(signal && signal.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers,
    });
    if (res.status === 204) throw new FetchError('当前无数据', 'empty');
    if (!res.ok) throw new FetchError(`HTTP ${res.status}`, res.status === 429 ? 'ratelimit' : 'http');
    return await res.json();
  } catch (e) {
    if (signal?.aborted) throw new FetchError('已取消', 'abort');
    if (ctl.signal.aborted) throw new FetchError('请求超时', 'timeout');
    if (e instanceof FetchError) throw e;
    if (e instanceof SyntaxError) throw new FetchError('返回的 JSON 无效', 'shape');
    // 浏览器把 CORS 失败也报成 TypeError，无法进一步区分
    throw new FetchError('网络不可达或被跨域策略拦截', 'cors');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/* ================================================================
 * 各数据源
 * ================================================================ */

/**
 * 自备中继（推荐通路）。
 * 契约：GET {relay}?lat=<lat>&lon=<lon>&nm=<radius>
 *       返回上游原始 JSON（含 ac 数组）或 { planes: [...] } 或裸数组。
 * 若 URL 内含 {lat}/{lon}/{nm} 占位符，则按占位符拼接（兼容现成 Worker）。
 */
export function relaySource(getUrl) {
  return {
    id: 'relay',
    label: '自备中继',
    kind: 'remote',
    license: '由中继指向的上游决定',
    available: () => !!getUrl(),
    async run(ctx, signal) {
      const base = getUrl();
      if (!base) throw new FetchError('未配置中继地址', 'config');
      const lat = ctx.lat.toFixed(4);
      const lon = ctx.lon.toFixed(4);
      const nm = String(Math.min(POLL.maxRadiusNm, Math.round(ctx.radiusNm)));

      const url = /\{lat\}|\{lon\}|\{nm\}/.test(base)
        ? base.replace(/\{lat\}/g, lat).replace(/\{lon\}/g, lon).replace(/\{nm\}/g, nm)
        : `${base}${base.includes('?') ? '&' : '?'}lat=${lat}&lon=${lon}&nm=${nm}`;

      const json = await fetchJson(url, { signal });
      const records = Array.isArray(json) ? json
        : Array.isArray(json?.planes) ? json.planes
          : extractRecords(json);
      if (!records.length && ![json, json?.planes, json?.ac, json?.aircraft].some(Array.isArray)) {
        throw new FetchError('中继返回了无法识别的结构', 'shape');
      }
      return {
        records,
        sourceId: String(json && json.source ? json.source : 'relay'),
        fetchedAt: Date.now(),
        note: `中继 · ${nm}nm`,
      };
    },
  };
}

/** 按机场、按 URL 记录 404。采集分支会整体替换，不能永久排除一个镜像。 */
const missingUntil = new Map();

function isMissing(url) {
  if (!missingUntil.has(url)) return false;
  if (missingUntil.get(url) > Date.now()) return true;
  missingUntil.delete(url);
  return false;
}

export function deadSnapshotPaths() {
  return { urls: [...missingUntil.keys()].filter(isMissing) };
}

function readSnapshot(json, icao, local) {
  const fetchedAt = json?.fetchedAt;
  if (!Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || fetchedAt > Date.now() + 60000) {
    throw new FetchError('快照时间无效', 'shape');
  }
  if (json.icao !== icao) throw new FetchError('快照与所选机场不符', 'shape');
  const records = extractRecords(json);
  // HTTP 200 也可能是空覆盖或整批无坐标，不能让它抢在有效镜像前胜出。
  if (!records.some((record) => normalizePlane(record))) {
    throw new FetchError('该机场快照暂无可用目标', 'empty');
  }
  return {
    records,
    fetchedAt,
    sourceId: `${json.source || 'snapshot'}${json.radiusNm ? ` · ${json.radiusNm}nm` : ''}`,
    note: local ? '快照 · 同源' : '快照 · data 分支',
  };
}

/** 本地开发时同源文件参与竞速，GitHub Pages 只读取独立 data 分支。 */
export function snapshotSource(getConfig) {
  return {
    id: 'snapshot',
    label: '静态快照',
    kind: 'static',
    license: 'ODbL · adsb.lol（经快照）',
    available: () => true,
    async run(ctx, signal) {
      const { repo, branch } = getConfig();
      const local = `${SOURCES.snapshotDir}/${ctx.icao}.json`;
      const urls = SOURCES.mirrorTemplates.map((tpl) => tpl
        .replace('{repo}', repo || SOURCES.fallbackRepo)
        .replace('{branch}', branch || 'data')
        .replace('{icao}', ctx.icao));
      if (!repo) urls.push(local);
      const candidates = urls.filter((url) => !isMissing(url));
      if (signal?.aborted) throw new FetchError('已取消', 'abort');
      if (!candidates.length) throw new FetchError('暂无可用快照', 'notfound');

      return new Promise((resolve, reject) => {
        const race = new AbortController();
        let pending = candidates.length;
        let best = null;
        let lastError = null;
        let graceTimer = null;
        const cancel = () => finish(true);

        // 新鲜快照直接收口，否则从第一份有效快照起留出择优窗口。
        // 收口时取消其它下载，外层取消时连已到达的候选也一并丢弃。
        function finish(cancelled = false) {
          if (race.signal.aborted) return;
          clearTimeout(graceTimer);
          signal?.removeEventListener('abort', cancel);
          race.abort();
          if (cancelled) reject(new FetchError('已取消', 'abort'));
          else if (best) resolve(best);
          else reject(lastError || new FetchError('无可用快照', 'notfound'));
        }

        async function probe(url) {
          try {
            const json = await fetchJson(url, { signal: race.signal, timeoutMs: SOURCES.snapshotTimeoutMs });
            if (race.signal.aborted) return;
            const result = readSnapshot(json, ctx.icao, url === local);
            if (!best || result.fetchedAt > best.fetchedAt) best = result;
            if (Date.now() - best.fetchedAt <= SOURCES.snapshotFreshMs) return finish();
            graceTimer ??= setTimeout(finish, SOURCES.snapshotGraceMs);
          } catch (err) {
            if (race.signal.aborted) return;
            if (err.kind === 'http' && err.message === 'HTTP 404') {
              missingUntil.set(url, Date.now() + SOURCES.snapshotMissingMs);
            }
            if (lastError?.kind !== 'empty') lastError = err;
          }
          if (--pending === 0) finish();
        }

        signal?.addEventListener('abort', cancel, { once: true });
        for (const url of candidates) probe(url);
      });
    },
  };
}

/**
 * 直接聚合源。
 * 保留这条路径的意义：一旦上游某天补上 CORS 头，或用户在
 * 支持关闭跨域限制的环境下运行，它就能直接工作。
 */
export function directSource() {
  return {
    id: 'direct',
    label: '直接聚合源',
    kind: 'remote',
    license: 'ODbL · adsb.lol',
    available: () => true,
    async run(ctx, signal) {
      const nm = Math.round(ctx.radiusNm);
      const url = SOURCES.direct.point(ctx.lat, ctx.lon, nm);
      const json = await fetchJson(url, { signal });
      return {
        records: extractRecords(json),
        sourceId: SOURCES.direct.label,
        fetchedAt: Date.now(),
        note: `${nm}nm`,
      };
    },
  };
}

/**
 * OpenSky Network（bbox 查询）。
 * 匿名额度 400 credits/天，字段比 adsb.lol 少（无机型、无垂直速率来源细分）。
 * 实测其 ACAO 只允许 opensky-network.org 自身，故浏览器直连通常失败。
 */
export function openSkySource() {
  return {
    id: 'opensky',
    label: 'OpenSky',
    kind: 'remote',
    license: 'CC BY 4.0 · OpenSky Network',
    available: () => true,
    async run(ctx, signal) {
      const b = bboxAround(ctx.lat, ctx.lon, ctx.radiusKm);
      const url = `https://opensky-network.org/api/states/all`
        + `?lamin=${b.latMin.toFixed(4)}&lomin=${b.lonMin.toFixed(4)}`
        + `&lamax=${b.latMax.toFixed(4)}&lomax=${b.lonMax.toFixed(4)}`;
      const json = await fetchJson(url, { signal, timeoutMs: 15000 });
      const rows = Array.isArray(json && json.states) ? json.states : [];
      const records = rows.map(openSkyToRaw).filter(Boolean);
      return {
        records,
        sourceId: 'opensky',
        fetchedAt: (Number(json && json.time) || Math.floor(Date.now() / 1000)) * 1000,
        note: 'bbox',
      };
    },
  };
}
