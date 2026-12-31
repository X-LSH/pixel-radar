/**
 * Pixel Radar · 真实浏览器端到端验证
 * ===============================================================
 * 不是 DOM 模拟 —— 走真实 Chrome、真实输入事件管线、真实渲染结果。
 * 覆盖：首屏就绪、画面非空白、真实点击命中目标、真实键盘暂停、
 *       控件状态一致、机场切换往返、响应式、控制台零报错。
 *
 * 本机环境有三个坑（都在代码里处理了）：
 *   1. 无头 Chrome 会走系统代理，导致 127.0.0.1 被送进代理隧道 ——
 *      必须加 --no-proxy-server --proxy-bypass-list=<-loopback>；
 *   2. Chrome 在两次 Bash 调用之间无法存活，所以启动与验证必须同一个脚本；
 *   3. 前台 Bash 有约 60 秒硬上限，所以本脚本要用 run_in_background 跑。
 *
 * 用法：
 *   node scripts/e2e.mjs                       默认 http://127.0.0.1:5173/
 *   BASE=http://127.0.0.1:4173/pixel-radar/ node scripts/e2e.mjs
 *   CHROME_PATH=... CDP_PORT=9555 node scripts/e2e.mjs   指定浏览器 / 端口
 */

import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = resolve(ROOT, 'shots');
const BASE = process.env.BASE || 'http://127.0.0.1:5173/';
/** 调试端口：显式给 CDP_PORT 时固定（便于手工挂接）；否则每次挑一个空闲随机端口。
 * 固定默认端口会被上一次「被中断」运行残留的 Chrome 占住，而 launchChrome 见端口
 * 开着就复用 —— 断言会整体跑在旧 profile 的残留页面上（曾把首屏初始机场串成上一轮
 * 手动切换过的 KJFK，连续两轮 42/43，且残留进程永不退出）。 */
const PORT = process.env.CDP_PORT
  ? Number(process.env.CDP_PORT)
  : await new Promise((resolvePort) => {
    const probe = net.createServer();
    probe.once('error', () => resolvePort(9351));
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
/** 配置目录放系统临时目录 —— 写死 C:/Users/... 会让脚本在别的机器上直接崩 */
const PROFILE = process.env.CDP_PROFILE
  || resolve(tmpdir(), `pixel-radar-cdp-${Date.now()}`);
/** main() 内赋值；异常收尾路径也要能回收它 */
let chromePid = null;

/** 按平台找已安装的 Chrome/Chromium，找不到再回落到平台惯例路径 */
function detectChrome() {
  const candidates = process.platform === 'win32'
    ? [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
      `${process.env['ProgramFiles(x86)']}/Google/Chrome/Application/chrome.exe`,
      `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
    ].filter(Boolean)
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : [
        '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium', '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
      ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

const CHROME = process.env.CHROME_PATH || detectChrome();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isLocal = /(127\.0\.0\.1|localhost|\[::1\])/.test(BASE);

/* ── 断言框架 ── */
const results = [];
let failures = 0;
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures++;
  const mark = ok ? '  ✓' : '  ✗';
  console.log(`${mark} ${name}${detail ? `  — ${detail}` : ''}`);
}

/* ── Chrome ── */
const portOpen = async () => {
  try { return (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok; } catch { return false; }
};

/** 清掉上次被中断运行残留的自家 Chrome（只按本脚本 profile 前缀精确认定，
 * 绝不碰用户浏览器）。随机端口已避免串线，这一步防止残留进程反复堆积。 */
function sweepStaleChrome() {
  try {
    if (process.platform === 'win32') {
      const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -match 'pixel-radar-cdp-' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
    } else {
      execFileSync('pkill', ['-f', 'pixel-radar-cdp-'], { stdio: 'ignore' });
    }
  } catch { /* 无残留或清理失败：随机端口已兜底 */ }
}

async function launchChrome() {
  sweepStaleChrome();
  if (await portOpen()) return null;
  const args = [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--hide-scrollbars', '--force-device-scale-factor=1',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank',
  ];
  if (isLocal) args.push('--no-proxy-server', '--proxy-bypass-list=<-loopback>');
  const child = spawn(CHROME, args, { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 60; i++) {
    if (await portOpen()) return child.pid;
    await sleep(500);
  }
  throw new Error('Chrome 未能在 30 秒内开启调试端口');
}

/* ── CDP ── */
function connect(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => res(ws);
    ws.onerror = rej;
  });
}

async function main() {
  await mkdir(SHOTS, { recursive: true });
  console.log(`目标：${BASE}\n`);

  chromePid = await launchChrome();

  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('未找到可用页面目标');

  const ws = await connect(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const consoleErrors = [];
  const pageErrors = [];
  /**
   * 放行「传输层瞬时抖动」：快照镜像是**并行竞速**的候选，其中一条连接
   * 被瞬时重置/中止属于设计内（谁先成功用谁，失败方仅记入判死集合），
   * 浏览器仍会把它记成一条资源加载错误。只放行这一类确切的网络错误码；
   * 本地资源 404、CORS 拦截与任何 console.error 依旧一律判失败。
   */
  const TRANSPORT_FLAKY = /^Failed to load resource: net::ERR_(CONNECTION_ABORTED|CONNECTION_RESET|CONNECTION_CLOSED|TIMED_OUT|NETWORK_CHANGED)$/;

  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      pageErrors.push(d?.exception?.description || d?.text || 'unknown exception');
    }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error'
      && !TRANSPORT_FLAKY.test(m.params.entry.text || '')) {
      consoleErrors.push(m.params.entry.text);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const text = m.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (!TRANSPORT_FLAKY.test(text)) consoleErrors.push(text);
    }
  };

  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) {
      throw new Error(r.result.exceptionDetails.exception?.description || 'evaluate failed');
    }
    return r.result?.result?.value;
  };

  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const path = resolve(SHOTS, `${name}.png`);
    await writeFile(path, Buffer.from(r.result.data, 'base64'));
    return path;
  };

  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0,
      });
      await sleep(40);
    }
    await sleep(220);
  };

  const clickControl = async (selector) => {
    const pos = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block: 'nearest'});
      const r = el.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    })()`);
    await click(...pos);
  };

  const key = async (k, code, vk) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: k === ' ' ? ' ' : undefined });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await sleep(220);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1512, height: 950, deviceScaleFactor: 1, mobile: false });

  await send('Page.navigate', { url: BASE });

  /* ── 等待就绪 ── */
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      ready = await evaluate('!!(window.__PIXEL_RADAR__ && window.__PIXEL_RADAR__.snapshot().ready)');
    } catch { ready = false; }
    if (ready) break;
    await sleep(500);
  }
  check('应用完成启动（__PIXEL_RADAR__.snapshot().ready）', ready, ready ? '' : '60 次轮询内未就绪');
  if (!ready) throw new Error('应用未就绪，中止后续断言');

  await sleep(1200);

  /* ── 1. 首屏 ── */
  const title = await evaluate('document.title');
  check('页面标题含机场代码', /ZBAA|PEK/.test(title), title);

  const domCounts = await evaluate(`({
    canvas: document.querySelectorAll('canvas').length,
    toggles: document.querySelectorAll('.tg').length,
    rings: document.querySelectorAll('#ringSeg button').length,
    chain: document.querySelectorAll('#chain li').length,
    stats: document.querySelectorAll('.stat, #filter b').length,
  })`);
  check('关键 DOM 齐备',
    domCounts.canvas >= 1 && domCounts.toggles === 8 && domCounts.rings === 4 && domCounts.chain === 4 && domCounts.stats === 6,
    JSON.stringify(domCounts));

  const s0 = await evaluate('JSON.stringify(window.__PIXEL_RADAR__.snapshot())').then(JSON.parse);
  check('空域有目标', s0.count > 0, `${s0.count} 架`);
  check('数据源已确定', !!s0.feed.state && s0.feed.state !== 'boot', `${s0.feed.state} / ${s0.feed.sourceId}`);
  // 像素尺寸必须是 2–6 的整数，且 canvas 至少铺满视口（余量不足 1 个像素）
  const cover = await evaluate(`(() => {
    const cv = document.querySelector('canvas');
    const r = cv.getBoundingClientRect();
    const host = document.getElementById('viewport').getBoundingClientRect();
    return { w: r.width, h: r.height, hw: host.width, hh: host.height };
  })()`);
  check('像素尺寸为 2–6 的整数倍',
    Number.isInteger(s0.resolution.scale) && s0.resolution.scale >= 2 && s0.resolution.scale <= 6,
    `${s0.resolution.scale}×`);
  check('整数倍放大铺满视口（余量 < 1 像素）',
    cover.w >= cover.hw - 0.5 && cover.w < cover.hw + s0.resolution.scale
    && cover.h >= cover.hh - 0.5 && cover.h < cover.hh + s0.resolution.scale,
    `canvas ${cover.w.toFixed(0)}×${cover.h.toFixed(0)} / 视口 ${cover.hw.toFixed(0)}×${cover.hh.toFixed(0)}`);

  const phaseKinds = Object.keys(s0.phases || {}).length;
  check('飞行阶段判定生效', phaseKinds >= 2 && !s0.phases.unknown,
    Object.entries(s0.phases).map(([k, v]) => `${k}:${v}`).join(' '));
  check('每个目标都带阶段（无 unknown）',
    !Object.prototype.hasOwnProperty.call(s0.phases, 'unknown'), JSON.stringify(s0.phases));

  /**
   * 线上环境额外要求：数据必须走**真实通路**（live / 静态快照）。
   *
   * 为什么单独设一道：默认断言只检查「有目标」；若哪天有人重新引入
   * 造数兜底，「快照为空 → 造数」这种最需要被发现的故障会被判为通过。
   * 用 REQUIRE_REAL=1 显式开启这条严格检查。
   */
  if (process.env.REQUIRE_REAL === '1') {
    check('数据源为真实通路（live / 静态快照）',
      s0.feed.state === 'snapshot' || s0.feed.state === 'live',
      `${s0.feed.state} / ${s0.feed.sourceId}`);
    check('目标来自真实快照（非数据中断、非空）',
      s0.count > 0 && !!s0.feed.fetchedAt && s0.feed.state !== 'down',
      `${s0.count} 架 · 源 ${s0.feed.sourceId}`);
  }

  /* ── 2. 渲染非空白 ── */
  const colorStat = await evaluate(`(() => {
    const cv = document.querySelector('canvas');
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    const set = new Set();
    let lit = 0;
    for (let i = 0; i < d.length; i += 4 * 37) {
      set.add((d[i] >> 3) + ',' + (d[i+1] >> 3) + ',' + (d[i+2] >> 3));
      if (d[i] + d[i+1] + d[i+2] > 150) lit++;
    }
    return { distinct: set.size, litRatio: lit / (d.length / (4*37)) };
  })()`);
  check('画面已绘制（颜色数 > 20）', colorStat.distinct > 20, `distinct=${colorStat.distinct}`);
  check('画面有发光内容（亮像素 > 1%）', colorStat.litRatio > 0.01,
    `litRatio=${(colorStat.litRatio * 100).toFixed(2)}%`);

  await shot('01-boot');
  const initial = await evaluate(`({
    rows: document.querySelectorAll('#nearby button').length,
    range: document.querySelector('#fitBtn').getAttribute('aria-pressed'),
    age: document.querySelector('#sbAge').textContent,
    count: document.querySelector('#sbCount').textContent,
  })`);
  check('打开即总览，并列出所有航班与观测时间', initial.rows === s0.count && initial.range === 'true'
    && !!initial.age && initial.count === `屏内 ${s0.count} / ${s0.count}`, JSON.stringify(initial));

  /* ── 2b. 雷达扫描必须真的在转 ──
   * 这条断言是补的：第一版 `sweep.update()` 根本没被调用，扫描线永远停在
   * 000 度，而「画面有亮像素」这类断言完全抓不到它 —— 只有看渲染结果才发现。 */
  const a0 = await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()');
  await sleep(1500);
  const a1 = await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()');
  const delta = ((a1 - a0) % 360 + 360) % 360;
  // 规格：周期 4 秒 → 1.5 秒应转约 135°；给 ±40° 容差吸收帧调度抖动
  check('雷达扫描线持续旋转（4 秒周期）', delta > 95 && delta < 175, `1.5s 内转了 ${delta.toFixed(1)}°`);
  check('扫描角归一在 [0,360)', a1 >= 0 && a1 < 360, `${a1.toFixed(1)}°`);

  /* ── 3. 总览、轨迹与目标卡 ── */
  await clickControl('#fitBtn');
  const fit = await evaluate('document.getElementById("sbCount").textContent');
  check('总览将目标纳入视野', fit === `屏内 ${s0.count} / ${s0.count}`, fit);
  await shot('01-overview');
  if (s0.feed.state === 'snapshot') {
    // 快照只在下一次真实观测追加轨迹，持续渲染相同快照不能产生额外位移或采样。
    await sleep(5300);
    const later = await evaluate('window.__PIXEL_RADAR__.snapshot()');
    check('静态快照保持位置与采样时间', later.feed.fetchedAt === s0.feed.fetchedAt
      && JSON.stringify(later.sample) === JSON.stringify(s0.sample));
    check('单份快照每个目标只记录一个点', later.trailPoints === later.count && !later.withTrail);
  } else {
    await sleep(13000);
    const later = await evaluate('window.__PIXEL_RADAR__.snapshot()');
    check('实时数据持续记录尾迹', later.withTrail > 0, `${later.withTrail} 架有尾迹`);
    check('实时尾迹点数在增长', later.trailPoints > s0.trailPoints);
  }
  const trailPts = await evaluate('window.__PIXEL_RADAR__.pipeline.getTracker().trailPointCount()');
  check('尾迹点数未失控（< 20000）', trailPts < 20000, `${trailPts}`);

  const clickPos = await evaluate('window.__PIXEL_RADAR__.firstVisibleTarget()');
  check('屏内存在可点击目标', !!clickPos, clickPos?.callsign || clickPos?.hex);
  if (clickPos) {
    await click(clickPos.x, clickPos.y);
    const card = await evaluate(`({
      visible: !document.getElementById('cardBody').hidden,
      callsign: document.getElementById('cCallsign').textContent,
      rows: document.querySelectorAll('#cFields .kv__row').length,
      phase: document.getElementById('cPhase').textContent,
      airline: document.getElementById('cAirline').textContent,
    })`);
    check('点击后信息卡弹出', card.visible, JSON.stringify(card));
    check('信息卡呼号与点击目标一致', card.callsign === (clickPos.callsign || clickPos.hex.toUpperCase()),
      `期望 ${clickPos.callsign}，实得 ${card.callsign}`);
    check('信息卡字段数符合规格（11 行）', card.rows === 11, `${card.rows} 行`);
    check('信息卡显示承运人与阶段', !!card.phase && !!card.airline, `${card.phase} / ${card.airline}`);
    if (s0.feed.state === 'snapshot') {
      const meta = await evaluate(`(() => {
        const radar = window.__PIXEL_RADAR__;
        const selected = radar.store.get().selectedHex;
        const item = radar.pipeline.getTracker().frame(Date.now(), 0).find(f => f.hex === selected);
        return [item?.plane.obsAt, document.querySelector('#cAge').textContent];
      })()`);
      check('信息卡采用采集时刻', meta[0] === s0.feed.fetchedAt, meta[1]);
    }
    await shot('02-infocard');

    // 统计口径必须自洽：空中 + 地面 = 总数
    await sleep(700);
    const st = await evaluate(`({
      count: document.getElementById('stCount').textContent,
      air: document.getElementById('stAir').textContent,
      ground: document.getElementById('stGround').textContent,
      top: document.getElementById('stTop').textContent,
      fast: document.getElementById('stFast').textContent,
      hdg: document.getElementById('stHdg').textContent,
    })`);
    check('空域统计自洽（空中 + 地面 = 总数）',
      Number(st.air) + Number(st.ground) === Number(st.count) && Number(st.count) > 0,
      JSON.stringify(st));
    check('统计给出最高与最快读数', st.top !== '—' && st.fast !== '—', `${st.top} / ${st.fast} / ${st.hdg}`);
  }

  /* ── 4. 真实键盘：空格暂停 ── */
  await key(' ', 'Space', 32);
  const paused = await evaluate(`({
    paused: window.__PIXEL_RADAR__.store.get().paused,
    status: document.getElementById('sbMode').textContent,
    btn: document.getElementById('pauseBtn').getAttribute('aria-label'),
  })`);
  check('空格键暂停生效', paused.paused === true && paused.btn === '继续', JSON.stringify(paused));
  check('暂停时状态栏有明确提示', /暂停/.test(paused.status), paused.status);

  // 暂停时扫描线必须真的停住，而不是继续慢慢转
  const p0 = await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()');
  await sleep(900);
  const p1 = await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()');
  check('暂停时扫描线静止', p0 === p1, `${p0.toFixed(1)}° → ${p1.toFixed(1)}°`);

  await shot('03-paused');

  await key(' ', 'Space', 32);
  const resumed = await evaluate('window.__PIXEL_RADAR__.store.get().paused');
  check('再次空格恢复运行', resumed === false, `paused=${resumed}`);

  await clickControl('#unfollowBtn');
  check('信息卡可以跟随选中目标', await evaluate('!!window.__PIXEL_RADAR__.store.get().followHex'));
  await clickControl('#clearTarget');
  check('关闭信息卡一并取消跟随', await evaluate('!window.__PIXEL_RADAR__.store.get().followHex && document.getElementById("cardBody").hidden'));
  await clickControl('#nearby button');
  check('附近航班可定位到目标', await evaluate('!!window.__PIXEL_RADAR__.store.get().selectedHex'));
  await clickControl('#clearTarget');

  const roster = () => evaluate('Array.from(document.querySelectorAll("#nearby .flight"), row => row.dataset.hex)');
  const nearest = await roster();
  await clickControl('#sortBtn');
  const far = await roster();
  check('反向排序后距离最远的航班排在首位', far[0] === nearest.at(-1));
  await clickControl('#sortBtn');
  await clickControl('#filter button[data-filter="air"]');
  const countAir = await evaluate('Number(document.getElementById("stAir").textContent)');
  check('空中筛选与统计一致', (await roster()).length === countAir);
  await clickControl('#filter button[data-filter="ground"]');
  check('地面筛选与统计一致', (await roster()).length === nearest.length - countAir);
  await clickControl('#filter button[data-filter="all"]');
  await clickControl('#flightSearch');
  await send('Input.insertText', {text:'不存在的航班'});
  check('搜索无结果时可清除筛选', await evaluate('!document.getElementById("noResult").hidden') && !(await roster()).length);
  await clickControl('#clearFilters');
  const searchTerm = await evaluate('document.querySelector("#nearby .flight b").textContent');
  await send('Input.insertText', {text:searchTerm.toLowerCase()});
  check('搜索结果包含目标航班', (await roster())[0] === nearest[0]);
  await key('Enter','Enter',13);
  check('回车查看详情且保留总览', await evaluate('document.getElementById("cCallsign").textContent') === searchTerm
    && await evaluate('window.__PIXEL_RADAR__.store.get().overview'));
  await clickControl('#clearTarget');
  check('返回列表保留搜索词', await evaluate('document.getElementById("flightSearch").value') === searchTerm.toLowerCase());
  await clickControl('#setBtn');
  check('桌面版可收起列表', await evaluate('!document.getElementById("panel").offsetWidth'));
  await clickControl('#setBtn');
  /* ── 5. 控件：距离环 ── */
  await click(...(await evaluate(`(() => {
    const r = document.querySelector('#ringSeg button[data-ring="5"]').getBoundingClientRect();
    return [r.left + r.width/2, r.top + r.height/2];
  })()`)));
  const ring = await evaluate(`({
    store: window.__PIXEL_RADAR__.store.get().ringKm,
    active: document.querySelector('#ringSeg button.is-on')?.dataset.ring,
  })`);
  check('距离环切换到 5km', ring.store === 5 && ring.active === '5', JSON.stringify(ring));

  /* ── 6. 像素粒度 ── */
  await clickControl('#settingsBtn');
  await key('r','KeyR',82);
  check('打开设置，快捷键不会误触发', await evaluate('document.getElementById("settings").open && document.getElementById("ringSeg").querySelector(".is-on").dataset.ring === "5"'));
  await shot('04-settings');
  await clickControl('.tg input[data-tg="pixelMode"]');
  await click(...(await evaluate(`(() => {
    const r = document.querySelector('#scaleSeg button[data-scale="5"]').getBoundingClientRect();
    return [r.left + r.width/2, r.top + r.height/2];
  })()`)));
  const scaleNow = await evaluate(`window.__PIXEL_RADAR__.stage.resolution`);
  check('像素粒度切换到 5×', scaleNow.scale === 5, JSON.stringify(scaleNow));

  /* ── 7. CRT 开关 ── */
  await click(...(await evaluate(`(() => {
    const r = document.querySelector('.tg input[data-tg="crt"]').closest('.tg').getBoundingClientRect();
    return [r.left + 20, r.top + r.height/2];
  })()`)));
  const crt = await evaluate(`({
    store: window.__PIXEL_RADAR__.store.get().crt,
    attr: document.getElementById('app').dataset.crt,
  })`);
  check('CRT 效果可关闭', crt.store === false && crt.attr === 'off', JSON.stringify(crt));
  await shot('04-crt-off');
  // 复原
  await click(...(await evaluate(`(() => {
    const r = document.querySelector('.tg input[data-tg="crt"]').closest('.tg').getBoundingClientRect();
    return [r.left + 20, r.top + r.height/2];
  })()`)));

  await evaluate('window.__PIXEL_RADAR__.setScale(0)');
  await sleep(400);

  await clickControl('.tg input[data-tg="pixelMode"]');
  await key('Escape','Escape',27);
  check('设置关闭后恢复清晰视图', await evaluate('!document.querySelector("dialog[open]") && !window.__PIXEL_RADAR__.store.get().pixelMode'));
  await clickControl('#feedChip');
  check('数据说明标明采集时间与快照性质', await evaluate('document.querySelector("#dataDialog").open && !!document.querySelector("#observedAt").textContent && !!document.querySelector("#feedExplanation").textContent'));
  await shot('04-source');
  await clickControl('#closeData');
  /* ── 8. 机场切换往返 ── */
  await click(...(await evaluate(`(() => {
    const r = document.getElementById('airportBtn').getBoundingClientRect();
    return [r.left + r.width/2, r.top + r.height/2];
  })()`)));
  await shot('04-airports');
  const optionCount = await evaluate('document.querySelectorAll(".picker__item").length');
  check('推荐不重复列出，机场列表共 30 项', optionCount === 30, String(optionCount));
  const pickerOpen = await evaluate('!document.querySelector(".picker").hidden');
  check('机场选择器可打开', pickerOpen === true, `hidden=${!pickerOpen}`);

  await evaluate(`(() => {
    const i = document.querySelector('.picker__input');
    i.value = 'KJFK';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(250);
  const pickerHits = await evaluate('document.querySelectorAll(".picker__item").length');
  check('选择器搜索生效', pickerHits >= 1 && pickerHits <= 3, `命中 ${pickerHits} 项`);

  await key('Enter', 'Enter', 13);
  check('选定机场后焦点回到机场按钮', await evaluate('document.activeElement.id === "airportBtn"'));
  for (let i = 0; i < 40; i++) {
    const icao = await evaluate('window.__PIXEL_RADAR__.store.get().airport.icao');
    if (icao === 'KJFK') break;
    await sleep(300);
  }
  await sleep(2500);
  const kj = await evaluate('JSON.stringify(window.__PIXEL_RADAR__.snapshot())').then(JSON.parse);
  check('机场切换到 KJFK', kj.airport === 'KJFK', kj.airport);
  check('切换后有目标（KJFK 真实快照）', kj.count > 0, `${kj.count} 架 · 源 ${kj.feed.sourceId}`);
  if (process.env.REQUIRE_REAL === '1') {
    check('切换机场后仍走真实通路',
      kj.feed.state === 'snapshot' || kj.feed.state === 'live',
      `${kj.feed.state} / ${kj.feed.sourceId}`);
  }
  const kjTitle = await evaluate('document.title');
  check('标题同步更新', /KJFK/.test(kjTitle), kjTitle);

  // 控件高亮、状态栏、内部状态三者必须指向同一个量程 ——
  // 换机场不会重置量程，若某处漏了同步就会「面板显示 20km、状态栏显示 5km」。
  const ringConsistency = await evaluate(`({
    store: window.__PIXEL_RADAR__.store.get().ringKm,
    panelOn: document.querySelector('#ringSeg button.is-on')?.dataset.ring,
    statusBar: document.getElementById('sbView').textContent,
  })`);
  check('换机场后量程三处一致（内部/面板/状态栏）',
    String(ringConsistency.store) === ringConsistency.panelOn
    && ringConsistency.statusBar.startsWith(`${ringConsistency.store}km`),
    JSON.stringify(ringConsistency));

  check('换机场后搜索条件已清空', await evaluate('document.querySelector("#flightSearch").value === ""'));
  await shot('05-kjfk');

  /* ── 9. 响应式 ── */
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(900);
  const mobile = await evaluate(`({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
    res: window.__PIXEL_RADAR__.stage.resolution,
    panelVisible: getComputedStyle(document.getElementById('panel')).display !== 'none',
  })`);
  check('移动端无横向溢出', mobile.sw <= mobile.iw + 1, `scrollWidth=${mobile.sw} innerWidth=${mobile.iw}`);
  check('移动端分辨率自适应', mobile.res.w > 0 && mobile.res.w < 300, JSON.stringify(mobile.res));
  check('手机初始折叠与内部状态一致', !mobile.panelVisible && await evaluate('!window.__PIXEL_RADAR__.store.get().panelOpen'));
  await clickControl('#fitBtn');
  await shot('06-mobile');
  await clickControl('#mobileList');
  check('第一次点击即可展开控制面板', await evaluate('document.getElementById("panel").clientHeight > 0'));
  check('展开列表时隐藏浮动控件', await evaluate('document.getElementById("fitBtn").offsetWidth === 0 && document.getElementById("flightSearch").offsetWidth > 0'));
  await shot('06-mobile-list');
  await clickControl('#nearby button');
  check('手机详情与雷达同时可见', await evaluate(`(() => {
    const view = document.getElementById('viewport').getBoundingClientRect();
    const card = document.getElementById('cCallsign').getBoundingClientRect();
    return view.top > 0 && view.height > 150 && card.top >= view.bottom && card.bottom < innerHeight;
  })()`));
  check('手机航班详情显示所选呼号', await evaluate('document.getElementById("mobileCount").hidden && document.getElementById("mobileTitle").textContent.includes(document.getElementById("cCallsign").textContent)'));
  await shot('07-mobile-card');
  await clickControl('#clearTarget');
  await clickControl('#mobileList');
  await clickControl('#pauseBtn');
  await clickControl('#airportBtn');
  await send('Input.insertText', { text: 'ZBAA' });
  await key('Enter', 'Enter', 13);
  for (let i = 0; i < 50; i++) {
    if (await evaluate('window.__PIXEL_RADAR__.snapshot().count > 0')) break;
    await sleep(200);
  }
  const back = await evaluate('window.__PIXEL_RADAR__.snapshot()');
  check('暂停中换回北京不残留纽约目标', back.airport === 'ZBAA' && back.count > 0
    && back.sample.every((p) => p.lon > 110) && await evaluate('window.__PIXEL_RADAR__.store.get().paused'));
  await clickControl('#pauseBtn');
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
  await sleep(600);
  check('320px 宽度无工具栏溢出', await evaluate(`['.topbar','.ranges','#mobileList'].every((s) => {
    const el = document.querySelector(s);
    return el.scrollWidth <= el.clientWidth;
  })`));
  await clickControl('#fitBtn');
  await shot('08-narrow');
  await clickControl('#mobileList');
  await shot('08-narrow-list');
  check('最窄屏列表可搜索且未溢出', await evaluate(`(() => {
    const search = document.getElementById('flightSearch').getBoundingClientRect();
    const panel = document.getElementById('panel');
    return search.width > 90 && panel.scrollWidth <= panel.clientWidth;
  })()`));
  await clickControl('#mobileList');

  /* ── 10. 导出手机画面并核对下载文件，避免沿用上一次的产物 ── */
  const downloadPath = await mkdtemp(resolve(SHOTS, 'export-'));
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  await clickControl('#shareBtn');
  let png;
  for (let i = 0; i < 30 && !png; i++) {
    const file = (await readdir(downloadPath)).find((name) => /^pixel-radar-ZBAA-\d{4}-\d{2}-\d{6}\.png$/.test(name));
    if (file) png = await readFile(resolve(downloadPath, file));
    else await sleep(100);
  }
  const res = await evaluate('window.__PIXEL_RADAR__.stage.resolution');
  check('导出 PNG 文件名、签名和像素尺寸正确', png?.length > 24
    && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && png.readUInt32BE(16) === res.w * 3 && png.readUInt32BE(20) === (res.h + 30) * 3);

  await send('Emulation.setDeviceMetricsOverride', { width: 1512, height: 950, deviceScaleFactor: 1, mobile: false });
  await sleep(700);

  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await sleep(400);
  const reducedAngle = await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()');
  await sleep(350);
  check('减少动效偏好停止雷达扫线', await evaluate('window.__PIXEL_RADAR__.stage.sweep.getAngle()') === reducedAngle);
  await send('Emulation.setEmulatedMedia', {features:[]});
  /* ── 11. 控制台零报错 ── */
  check('无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ') || '0 条');
  check('无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | ') || '0 条');

  /* ── 汇总 ── */
  console.log(`\n${'─'.repeat(58)}`);
  console.log(`通过 ${results.length - failures} / ${results.length}`);
  console.log(`截图目录：${SHOTS}`);
  if (pageErrors.length) console.log('\n异常明细：\n' + pageErrors.slice(0, 6).map((e) => '  · ' + String(e).split('\n')[0]).join('\n'));
  if (consoleErrors.length) console.log('\n控制台错误：\n' + consoleErrors.slice(0, 6).map((e) => '  · ' + e).join('\n'));
  await writeFile(resolve(SHOTS, 'report.json'), JSON.stringify({ base: BASE, results, pageErrors, consoleErrors }, null, 2));

  ws.close();
  if (chromePid) { try { process.kill(chromePid); } catch { /* 已退出 */ } }
  process.exit(failures > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error('\n验证脚本异常：', e.message);
  try {
    await writeFile(resolve(SHOTS, 'report.json'), JSON.stringify({ fatal: e.message, results }, null, 2));
  } catch { /* 忽略 */ }
  if (chromePid) { try { process.kill(chromePid); } catch { /* 已退出 */ } }
  process.exit(2);
});
