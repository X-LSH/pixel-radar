/**
 * 清晰雷达图。与像素版共享投影、扫描角度、命中测试和真实航班。
 * 底图和刻度缓存到独立画布，飞机标签使用 CSS 像素排版。
 */
import { Projection } from '../core/geo.js';
import { tracePath } from './basemap.js';
import { drawTrails } from './trails.js';
import { VIEW, PERF } from '../config.js';
import { ftToM, group } from '../data/units.js';

const TAU = 2 * Math.PI;
const MONO = '"Cascadia Mono", Consolas, monospace';
const PHASE_COLOR = {
  cruise:'#65efc0', climb:'#64beff', descent:'#ffb266', approach:'#ffb266',
  taxi:'#b2bdcc', ground:'#b2bdcc',
};

function circle(g, x, y, r, ink, filled = false) {
  g.beginPath();
  g.arc(x, y, r, 0, TAU);
  if (filled) { g.fillStyle = ink; g.fill(); }
  else { g.strokeStyle = ink; g.stroke(); }
}

function terrain(g, proj, shapes, airport, w, h) {
  g.fillStyle = '#09131c';
  g.fillRect(0, 0, w, h);
  const { cx, cy, kmPerPx } = proj;
  const dot = document.createElement('canvas');
  dot.width = dot.height = 5;
  const tile = dot.getContext('2d');
  tile.fillStyle = '#13303a';
  tile.fillRect(0, 0, 5, 5);
  tile.fillStyle = '#20515a';
  tile.fillRect(0, 0, 1.5, 1.5);

  for (const [key, fill, stroke] of [
    ['URBAN', g.createPattern(dot,'repeat'), '#1b3d46'],
    ['LAKES', '#060f1b', '#18364a'],
    ['COASTLINE', null, '#285267'],
  ]) {
    g.beginPath();
    for (const vertices of shapes[key] || []) {
      if (tracePath(g, vertices, proj) && fill) g.closePath();
    }
    if (fill) { g.fillStyle = fill; g.fill(); }
    g.strokeStyle = stroke;
    g.lineWidth = key === 'COASTLINE' ? 1.5 : 0.8;
    g.stroke();
  }

  // 网格按地理坐标平移，四角轻微压暗，标记不受影响。
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200].find(n => n / kmPerPx >= 42) || 200;
  const pitch = step / kmPerPx;
  g.strokeStyle = '#35556746';
  g.lineWidth = 0.8;
  g.beginPath();
  for (let x = cx % pitch; x < w; x += pitch) { g.moveTo(x, 0); g.lineTo(x, h); }
  for (let y = cy % pitch; y < h; y += pitch) { g.moveTo(0, y); g.lineTo(w, y); }
  g.stroke();
  const r = Math.hypot(w, h) / 2;
  const shade = g.createRadialGradient(w/2,h/2,0,w/2,h/2,r);
  shade.addColorStop(0, '#0b483f33');
  shade.addColorStop(0.55, '#0e303411');
  shade.addColorStop(1, '#0208129c');
  g.fillStyle = shade;
  g.fillRect(0,0,w,h);

  if (kmPerPx > 0.16) return;
  for (const rw of airport.runways || []) {
    const a = proj.toPixel(rw.leLat, rw.leLon);
    const b = proj.toPixel(rw.heLat, rw.heLon);
    g.strokeStyle = '#86b7b0';
    g.lineWidth = Math.max(2,(rw.widFt * 0.0003048) / kmPerPx);
    g.beginPath();
    g.moveTo(a.x,a.y);
    g.lineTo(b.x,b.y);
    g.stroke();
  }
}

function dial(g, proj, r) {
  const { cx, cy } = proj;
  const compact = r < 210;
  const n = compact ? 2 : 4;
  g.save();
  g.translate(cx, cy);
  g.lineWidth = 1;
  circle(g,0,0,r,'#10433726',true);
  for (let k = 1; k <= n; k++) {
    circle(g, 0, 0, r * k / n, k === n ? '#458379' : '#325951');
  }
  g.strokeStyle = '#38736887';
  g.setLineDash([3,5]);
  g.beginPath();
  for (let i = 0; i < 12; i++) {
    const a = i * TAU / 12;
    g.moveTo(0,0);
    g.lineTo(r*Math.cos(a),r*Math.sin(a));
  }
  g.stroke();
  g.setLineDash([]);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let deg = 0; deg < 360; deg += compact ? 5 : 2) {
    const a = (deg - 90) * TAU / 360;
    const x = Math.cos(a), y = Math.sin(a);
    const big = deg % 30 === 0;
    const len = big ? 10 : deg % 10 === 0 ? 6 : 3;
    g.strokeStyle = big ? '#82c4ae' : '#47837aa6';
    g.beginPath();
    g.moveTo(x * (r - len),y * (r - len));
    g.lineTo(x*r,y*r);
    g.stroke();
    if (!big) continue;
    const side = ['N','E','S','W'][deg / 90];
    if (compact && !side) continue;
    const offset = r + (compact ? 12 : 19);
    g.fillStyle = !side ? '#83a69f' : deg === 0 ? '#70f1c3' : '#bfd6d3';
    g.font = side ? 'bold 14px ' + MONO : '12px ' + MONO;
    g.fillText(side || String(deg).padStart(3,'0') + '°',x*offset,y*offset);
  }

  g.restore();
}

function distances(g,proj,r,occupied) {
  const compact = r < 210;
  const n = compact ? 2 : 4;
  g.save();
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#a3bfba';
  g.strokeStyle = '#0b2027';
  g.lineWidth = 4;
  g.lineJoin = 'round';
  g.font = (compact ? '11px ' : '12px ') + MONO;
  for (let k = 1; k <= n; k++) {
    const distance = r * k / n;
    const label = +(distance * proj.kmPerPx).toFixed(1) + ' km';
    const span = g.measureText(label).width / 2 + 3;
    // 优先让各环数字沿同一条线排列，遇到飞机、呼号再退让。
    for (const deg of [45, -45, 135, -135, 15, 165]) {
      const a = deg * TAU / 360;
      const x = proj.cx + distance * Math.cos(a);
      const y = proj.cy + distance * Math.sin(a);
      if (occupied.some(([x1,y1,x2,y2]) => x+span > x1 && y+8 > y1 && x-span < x2 && y-8 < y2)) continue;
      g.strokeText(label,x,y);
      g.fillText(label,x,y);
      break;
    }
  }
  g.restore();
}

function airportPin(g, proj, airport, occupied) {
  const {cx:x,cy:y} = proj;
  const close = proj.kmPerPx < 0.08;
  g.lineWidth = 1.5;
  circle(g,x,y,close ? 4 : 9,'#6ef9c5');
  circle(g,x,y,close ? 2 : 4,'#6ef9c5',true);
  if (close) return;
  g.fillStyle = '#072420';
  g.beginPath();
  g.roundRect(x-19,y+14,38,19,4);
  g.fill();
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 13px ' + MONO;
  g.fillStyle = '#7dffd3';
  g.fillText(airport.iata,x,y+24);
  occupied.push([x-22,y-10,x+22,y+34]);
}

function mark(g, jet, point, active, slim) {
  const {x,y,plane:p,color} = point;
  g.save();
  g.translate(x,y);
  if (active) {
    circle(g,0,0,22,color+'24',true);
    g.lineWidth = 1.5;
    circle(g,0,0,21,color);
  }
  if (point.stale) g.globalAlpha = 0.55;
  g.rotate((p.trackDeg || 0) * TAU / 360);
  const factor = active ? 1.18 : p.onGround && slim ? 0.66 : slim ? 0.81 : 1;
  g.scale(factor,factor);
  g.lineWidth = 3;
  g.strokeStyle = '#07141d';
  g.lineJoin = 'round';
  g.stroke(jet);
  g.fillStyle = color;
  g.fill(jet);
  g.restore();
}

function label(g, pt, occupied, w, h, active) {
  const {x,y,plane:p,color} = pt;
  const emphasized = active || pt.hover;
  const title = (p.callsign || p.hex.toUpperCase()).slice(0,10);
  const alt = p.onGround ? '地面' : p.altFt == null ? '' : group(ftToM(p.altFt)) + ' m';
  g.font = '600 ' + (w < 550 ? 12 : 13) + 'px ' + MONO;
  const width = Math.ceil(g.measureText(title).width + 14);
  const bw = active && alt ? Math.max(78,width) : width;
  const bh = active && alt ? 42 : 22;
  const gap = active ? 24 : 17;
  const top = h > 270 ? 58 : 8;
  const bottom = h > 400 ? h - 60 : h - 8;
  const choices = [
    [x+gap,y-bh/2], [x-gap-bw,y-bh/2], [x-bw/2,y-gap-bh], [x-bw/2,y+gap],
    [x+gap,y-bh-8], [x-bw-gap,y-bh-8], [x+gap,y+9], [x-gap-bw,y+9],
  ];
  const inside = ([a,b]) => a > 5 && b >= top && a + bw < w-5 && b + bh < bottom;
  let pos = choices.find(([a,b]) => inside([a,b]) &&
    !occupied.some(([x1,y1,x2,y2]) => a < x2 && b < y2 && a+bw > x1 && b+bh > y1));
  if (!pos && active) pos = choices.find(inside);
  if (!pos) return;
  const a = Math.round(pos[0]), b = Math.round(pos[1]);
  occupied.push([a-5, b-4, a+bw+5, b+bh+4]);
  g.beginPath();
  g.roundRect(a+0.5,b+0.5,bw,bh,5);
  g.fillStyle = active ? '#0d1b26' : '#08131deb';
  g.fill();
  g.strokeStyle = emphasized ? color : '#355363';
  g.lineWidth = 1;
  g.stroke();
  g.fillStyle = emphasized ? color : '#e0edf5';
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.fillText(title,a+bw/2,b+12);
  if (active && alt) {
    g.font = '12px ' + MONO;
    g.fillStyle = '#e0edf5';
    g.fillText(alt,a+bw/2,b+30);
  }
  return {x:a, y:b, w:bw, h:bh, hex:p.hex};
}

export function createScope() {
  const base = document.createElement('canvas');
  const proj = new Projection();
  const jet = new Path2D('M0 -14Q1.8 -14 2 -10L2.4 -4L12 2V4.7L2.2 2.4L1.6 9L5.4 12V13.6L0 12L-5.4 13.6V12L-1.6 9L-2.2 2.4L-12 4.7V2L-2.4 -4L-2 -10Q-1.8 -14 0 -14Z');
  let cached = false;
  const hits = [];

  function draw(g, list, o) {
    const { airport, shapes, w, h, scale, settings, sweep, selectedHex, hoverHex } = o;
    const dx = g.canvas.width / w;
    const dy = g.canvas.height / h;
    const r = Math.min(w,h) * VIEW.fitFill / 2;
    const x = o.proj.cx * scale, y = o.proj.cy * scale;
    const ratio = o.proj.kmPerPx / scale;
    if (!cached || proj.cx !== x || proj.cy !== y || proj.kmPerPx !== ratio) {
      proj.setCenter(airport.lat,airport.lon);
      proj.setView(x,y,ratio);
      if (base.width !== g.canvas.width || base.height !== g.canvas.height) {
        base.width = g.canvas.width;
        base.height = g.canvas.height;
      }
      const b = base.getContext('2d',{alpha:false});
      b.setTransform(dx,0,0,dy,0,0);
      terrain(b,proj,shapes || {},airport,w,h);
      dial(b,proj,r);
      cached = true;
    }
    g.setTransform(1,0,0,1,0,0);
    g.drawImage(base,0,0);
    g.setTransform(dx,0,0,dy,0,0);
    drawTrails(g,list,proj,{enabled:settings.trailsOn,maxPlanes:PERF.trailCutoff,w,h});
    sweep.draw(g,x,y,r,true);

    const occupied = [];
    airportPin(g,proj,airport,occupied);
    const points = [];
    for (const item of list) {
      const pos = proj.toPixel(item.lat,item.lon);
      if (pos.x < -18 || pos.y < -18 || pos.x > w+18 || pos.y > h+18) continue;
      const active = item.hex === selectedHex;
      const hover = item.hex === hoverHex;
      const color = PHASE_COLOR[item.plane.phase] || PHASE_COLOR.cruise;
      points.push({ ...pos, plane:item.plane, color, active, hover, stale:item.stale });
      occupied.push([pos.x-14,pos.y-14,pos.x+14,pos.y+14]);
    }

    const slim = w < 540 || points.length > 32;
    const picked = points.find(pt => pt.active);
    hits.length = 0;
    for (const pt of points) if (!pt.active && !pt.hover) mark(g,jet,pt,false,slim);
    const hover = points.find(pt => pt.hover);
    if (hover && hover !== picked) mark(g,jet,hover,true,slim);
    if (picked) {
      mark(g,jet,picked,true,slim);
      const box = label(g,picked,occupied,w,h,true);
      if (box) hits.push(box);
    }
    if (!settings.labelsOn) return distances(g,proj,r,occupied);
    // 大型机场只标注部分航班，优先为选中目标留出文字空间。
    let quota = Math.max(2,Math.min(19,Math.floor(w*h/31000)));
    for (const pt of points) {
      if (!quota) break;
      if (pt.active || (!pt.hover && (!pt.plane.callsign || (slim && pt.plane.onGround)))) continue;
      const box = label(g,pt,occupied,w,h,false);
      if (box) { hits.push(box); quota--; }
    }
    distances(g,proj,r,occupied);
  }
  function pickLabel(x,y) {
    return hits.find(b => x >= b.x && x <= b.x+b.w && y >= b.y && y <= b.y+b.h)?.hex;
  }
  return { draw, pickLabel, invalidate() { cached = false; hits.length = 0; } };
}
