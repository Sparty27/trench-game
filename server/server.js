/* ============================================================
   ОКОПИ 1916 — авторитетний сервер
   Node.js + ws. Уся симуляція тут; клієнт лише надсилає ввід
   і малює. Архітектура розрахована на 100–200 сутностей в одному
   бою: фіксований тік 30 Гц, бінарні снапшоти 15 Гц, AOI-фільтр.

   Запуск:  node server/server.js
   Змінні:  PORT=8080  BOTS=80  MAX_PLAYERS=200
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const SH = require('../shared/shared.js');

const PORT = parseInt(process.env.PORT || '8080', 10);
const BOT_COUNT = parseInt(process.env.BOTS ?? '0', 10);
const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS || '200', 10);

/* ---------------- Статика ---------------- */
const ROOT = path.join(__dirname, '..');
const ROUTES = {
  '/': ['client/index.html', 'text/html; charset=utf-8'],
  '/client.js': ['client/client.js', 'text/javascript; charset=utf-8'],
  '/shared.js': ['shared/shared.js', 'text/javascript; charset=utf-8']
};
const httpServer = http.createServer((req, res) => {
  const route = ROUTES[req.url.split('?')[0]];
  if (!route) { res.writeHead(404); res.end('404'); return; }
  fs.readFile(path.join(ROOT, route[0]), (err, data) => {
    if (err) { res.writeHead(500); res.end('500'); return; }
    res.writeHead(200, { 'Content-Type': route[1], 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

/* ---------------- Рельєф ---------------- */
function buildTerrain() {
  const terr = new Float64Array(SH.COLS);
  const base = 588;
  let n = 0;
  for (let c = 0; c < SH.COLS; c++) {
    n += (Math.random() - 0.5) * 2.2;
    n *= 0.94;
    terr[c] = base + Math.sin(c * 0.045) * 14 + Math.sin(c * 0.013 + 2) * 9 + n;
  }
  // Окоп: стрімка стінка до ворога, ступінчаста — до тилу
  function trench(centerCol, mirror) {
    const w = 7, depth = 44;
    for (let i = -w; i <= w; i++) {
      const c = centerCol + i;
      if (c < 1 || c >= SH.COLS - 1) continue;
      const k = Math.abs(i) / w;
      let d = i * (mirror ? -1 : 1) <= 2 ? depth : depth * (1 - (k - 0.3) * 1.4); // тилова стінка похила
      d = Math.max(0, Math.min(depth, d));
      terr[c] += d;
    }
    // бруствер з мішками (підняття краю з боку ворога)
    const lip = centerCol + (mirror ? -(w + 1) : (w + 1));
    if (lip > 0 && lip < SH.COLS - 1) { terr[lip] -= 6; terr[lip + (mirror ? -1 : 1)] -= 3; }
  }
  const t = (f) => Math.round(SH.COLS * f);
  trench(t(0.115), false); trench(t(0.255), false);   // Антанта: тилова + передова
  trench(t(0.745), true);  trench(t(0.885), true);    // Центральні
  // Початкові вирви на нічийній землі
  for (let i = 0; i < 12; i++) {
    const cc = t(0.32) + Math.floor(Math.random() * (t(0.68) - t(0.32)));
    const r = 2 + Math.floor(Math.random() * 4), d = 8 + Math.random() * 14;
    for (let j = -r; j <= r; j++) {
      const c = cc + j;
      if (c < 0 || c >= SH.COLS) continue;
      terr[c] += d * Math.sqrt(Math.max(0, 1 - (j / r) ** 2));
    }
  }
  const out = new Uint16Array(SH.COLS);
  for (let c = 0; c < SH.COLS; c++) out[c] = Math.round(SH.clamp(terr[c], 120, SH.H - 60));
  return out;
}

function buildDecor() {
  const d = [];
  const t = (f) => Math.round(SH.W * f);
  for (let x = t(0.30); x < t(0.70); x += 70 + Math.random() * 80) d.push(['wire', Math.round(x)]);
  for (let i = 0; i < 7; i++) d.push(['tree', t(0.18) + Math.round(Math.random() * SH.W * 0.64)]);
  for (let i = 0; i < 12; i++) d.push(['debris', Math.round(Math.random() * SH.W)]);
  // мішки з піском на брустверах
  [0.255, 0.745].forEach((f, i) => d.push(['bags', t(f) + (i === 0 ? 60 : -60)]));
  return d;
}

let terrain = buildTerrain();
let terrainOrig = Uint16Array.from(terrain);
let decor = buildDecor();
const dirtyCols = new Set();

/* ---------------- Стан гри ---------------- */
const players = new Map();   // id -> player (люди та боти)
let bullets = [];
let grenades = [];
let shells = [];             // {x, impactTick}
let events = [];             // накопичуються між снапшотами
const points = SH.POINTS.map(p => ({ x: p.x, r: p.r, prog: 0, owner: 2 }));
let scores = [0, 0];
let tick = 0;
let nextShell = SH.TICK * 6;
let winState = 0;            // 0 — бій, >0 — тік завершення раунду
let nextId = 1;
let bytesOut = 0;

const NAMES = [
  ['Шевченко', 'Коваль', 'Бондар', 'Мельник', 'Бойко', 'Ткаченко', 'Савчук', 'Кравчук', 'Петренко', 'Олійник', 'Марчук', 'Лисенко', 'Гаврилюк', 'Романюк', 'Поліщук', 'Дорошенко'],
  ['Мюллер', 'Шмідт', 'Вебер', 'Фішер', 'Вагнер', 'Беккер', 'Гофман', 'Шульц', 'Ріхтер', 'Кляйн', 'Вольф', 'Краузе', 'Леманн', 'Браун', 'Гартман', 'Кеніг']
];

function spawnPos(team) {
  const x = team === 0
    ? 50 + Math.random() * SH.W * 0.085
    : SH.W - 50 - Math.random() * SH.W * 0.085;
  return { x, y: SH.surfaceUnder(terrain, x) };
}

function makePlayer(name, team, ws) {
  const id = nextId++; if (nextId > 65000) nextId = 1;
  const s = spawnPos(team);
  const p = {
    id, name, team, ws,
    x: s.x, y: s.y, vx: 0, vy: 0, grounded: true, crouch: false,
    dead: false, hp: SH.MAX_HP, aim: team === 0 ? 0 : Math.PI,
    buttons: 0, prevButtons: 0, lastSeq: 0, lastInputTick: tick,
    cooldown: 0, ammo: SH.CLIP, reload: 0, grenCd: 0,
    respawn: 0, prot: SH.SPAWN_PROT_TICKS, kills: 0, deaths: 0,
    bot: ws ? null : {
      wp: s.x, enemy: 0, think: tick + ((Math.random() * 30) | 0),
      hold: 0, crouching: false, lastX: s.x, acc: 0.35 + Math.random() * 0.65,
      defend: Math.random() < 0.3, fireGate: Math.random()
    }
  };
  players.set(id, p);
  return p;
}

function respawn(p) {
  const s = spawnPos(p.team);
  p.x = s.x; p.y = s.y; p.vx = 0; p.vy = 0;
  p.dead = false; p.hp = SH.MAX_HP; p.ammo = SH.CLIP;
  p.reload = 0; p.cooldown = 0; p.grenCd = 0;
  p.prot = SH.SPAWN_PROT_TICKS; p.grounded = true;
}

function kill(victim, killerId) {
  if (victim.dead) return;
  victim.dead = true;
  victim.hp = 0;
  victim.respawn = SH.RESPAWN_TICKS;
  victim.deaths++;
  const killer = players.get(killerId);
  if (killer && killer.team !== victim.team) {
    killer.kills++;
    if (!winState) scores[killer.team] += SH.KILL_SCORE;
  }
  events.push({ t: 3, victim: victim.id, killer: killerId || 0 });
}

function damage(victim, dmg, killerId) {
  if (victim.dead || victim.prot > 0) return;
  victim.hp -= dmg;
  events.push({ t: 4, victim: victim.id });
  if (victim.hp <= 0) kill(victim, killerId);
}

function deformTerrain(x, r, depth) {
  const c0 = Math.max(0, Math.floor((x - r) / SH.TILE));
  const c1 = Math.min(SH.COLS - 1, Math.ceil((x + r) / SH.TILE));
  for (let c = c0; c <= c1; c++) {
    const dx = c * SH.TILE + SH.TILE / 2 - x;
    if (Math.abs(dx) > r) continue;
    const d = depth * Math.sqrt(1 - (dx / r) ** 2);
    const nv = Math.round(Math.min(SH.H - 46, Math.min(terrainOrig[c] + 64, terrain[c] + d)));
    if (nv !== terrain[c]) { terrain[c] = nv; dirtyCols.add(c); }
  }
}

function explode(x, y, r, dmg, kind, ownerId, team) {
  events.push({ t: 2, x, y, r, kind });
  for (const p of players.values()) {
    if (p.dead) continue;
    if (team !== 255 && p.team === team && p.id !== ownerId) continue; // без friendly fire (крім себе)
    const dx = p.x - x, dy = (p.y - 10) - y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < r) damage(p, Math.round(dmg * (1 - 0.82 * d / r)), ownerId);
  }
  deformTerrain(x, r, kind === 1 ? r * 0.34 : r * 0.30);
}

/* ---------------- Зброя ---------------- */
function muzzle(p) {
  const cy = p.y - (p.crouch ? 8 : 13);
  return {
    x: SH.clamp(p.x + Math.cos(p.aim) * 14, 0, SH.W),
    y: SH.clamp(cy + Math.sin(p.aim) * 14, 0, SH.H),
    cy
  };
}

function tickWeapons(p) {
  if (p.cooldown > 0) p.cooldown--;
  if (p.grenCd > 0) p.grenCd--;
  if (p.reload > 0) {
    p.reload--;
    if (p.reload === 0) p.ammo = SH.CLIP;
  }
  if (p.dead) return;

  // Ручне перезарядження
  if ((p.buttons & SH.BTN.RELOAD) && p.reload === 0 && p.ammo < SH.CLIP) {
    p.reload = SH.RELOAD_TICKS; p.ammo = 0;
  }
  // Постріл
  if ((p.buttons & SH.BTN.FIRE) && p.cooldown === 0 && p.reload === 0) {
    if (p.ammo > 0) {
      p.ammo--;
      p.cooldown = SH.RIFLE_COOLDOWN;
      const m = muzzle(p);
      bullets.push({
        x: m.x, y: m.y,
        vx: Math.cos(p.aim) * SH.RIFLE_SPEED,
        vy: Math.sin(p.aim) * SH.RIFLE_SPEED,
        team: p.team, owner: p.id, life: SH.BULLET_LIFE
      });
      events.push({ t: 1, shooter: p.id, x: m.x, y: m.y, aim: SH.packAim(p.aim) });
      if (p.ammo === 0) p.reload = SH.RELOAD_TICKS;
    } else if (p.reload === 0) {
      p.reload = SH.RELOAD_TICKS;
    }
  }
  // Граната (по фронту натискання)
  if ((p.buttons & SH.BTN.GREN) && !(p.prevButtons & SH.BTN.GREN) && p.grenCd === 0) {
    p.grenCd = SH.GREN_CD;
    const m = muzzle(p);
    const g = {
      x: m.x, y: m.y,
      vx: Math.cos(p.aim) * SH.GREN_THROW + p.vx * 0.4,
      vy: Math.sin(p.aim) * SH.GREN_THROW - 60,
      fuse: SH.GREN_FUSE, owner: p.id, team: p.team
    };
    grenades.push(g);
    events.push({ t: 6, thrower: p.id, x: g.x, y: g.y, vx: g.vx, vy: g.vy, fuse: g.fuse });
  }
}

function tickBullets() {
  const alive = [];
  for (const p of players.values()) if (!p.dead) alive.push(p);
  for (let i = bullets.length - 1; i >= 0; i--) {
    const b = bullets[i];
    b.vy += SH.RIFLE_DROP * SH.DT;
    let hit = false;
    const sub = 4, sdt = SH.DT / sub;
    for (let s = 0; s < sub && !hit; s++) {
      b.x += b.vx * sdt; b.y += b.vy * sdt;
      if (b.x < 0 || b.x > SH.W || b.y > SH.H) { hit = true; break; }
      if (b.y >= SH.groundAt(terrain, b.x)) {
        events.push({ t: 7, x: b.x, y: b.y });
        hit = true; break;
      }
      for (let k = 0; k < alive.length; k++) {
        const p = alive[k];
        if (p.team === b.team || p.dead) continue;
        const h = p.crouch ? SH.CROUCH_H : SH.PLAYER_H;
        if (Math.abs(b.x - p.x) < 6.5 && b.y > p.y - h - 2 && b.y < p.y + 1) {
          damage(p, SH.RIFLE_DMG, b.owner);
          hit = true; break;
        }
      }
    }
    if (hit || --b.life <= 0) {
      bullets[i] = bullets[bullets.length - 1];
      bullets.pop();
    }
  }
}

function tickGrenades() {
  for (let i = grenades.length - 1; i >= 0; i--) {
    const g = grenades[i];
    g.vy += 520 * SH.DT;
    const nx = g.x + g.vx * SH.DT;
    if (SH.groundAt(terrain, nx) < g.y - 3) g.vx = -g.vx * 0.45; // стіна
    else g.x = SH.clamp(nx, 2, SH.W - 2);
    g.y += g.vy * SH.DT;
    const surf = SH.groundAt(terrain, g.x);
    if (g.y >= surf) {
      g.y = surf;
      if (Math.abs(g.vy) > 30) g.vy = -g.vy * 0.38; else g.vy = 0;
      g.vx *= 0.86;
    }
    if (--g.fuse <= 0) {
      explode(g.x, g.y - 2, SH.GREN_R, SH.GREN_DMG, 0, g.owner, g.team);
      grenades[i] = grenades[grenades.length - 1];
      grenades.pop();
    }
  }
}

function tickArtillery() {
  if (tick >= nextShell && !winState) {
    const x = SH.W * (0.20 + Math.random() * 0.60);
    events.push({ t: 5, x });
    shells.push({ x, impactTick: tick + SH.SHELL_FALL_TICKS });
    nextShell = tick + SH.TICK * (7 + Math.random() * 9);
  }
  for (let i = shells.length - 1; i >= 0; i--) {
    if (tick >= shells[i].impactTick) {
      const x = shells[i].x;
      explode(x, SH.groundAt(terrain, x) - 4, SH.SHELL_R, SH.SHELL_DMG, 1, 0, 255);
      shells[i] = shells[shells.length - 1];
      shells.pop();
    }
  }
}

function tickPoints() {
  for (const pt of points) {
    let a = 0, b = 0;
    for (const p of players.values()) {
      if (p.dead) continue;
      if (Math.abs(p.x - pt.x) < pt.r) (p.team === 0 ? a++ : b++);
    }
    if (a > 0 && b === 0) pt.prog = Math.min(100, pt.prog + 0.55 * Math.min(a, 3));
    else if (b > 0 && a === 0) pt.prog = Math.max(-100, pt.prog - 0.55 * Math.min(b, 3));
    if (pt.prog >= 100) pt.owner = 0;
    else if (pt.prog <= -100) pt.owner = 1;
    else if (pt.owner === 0 && pt.prog <= 0) pt.owner = 2;
    else if (pt.owner === 1 && pt.prog >= 0) pt.owner = 2;
  }
  if (!winState && tick % SH.TICK === 0) {
    for (const pt of points) if (pt.owner === 0) scores[0]++; else if (pt.owner === 1) scores[1]++;
    if (scores[0] >= SH.WIN_SCORE || scores[1] >= SH.WIN_SCORE) {
      winState = tick + SH.TICK * 8;
      broadcastJSON({ t: 'win', team: scores[0] >= SH.WIN_SCORE ? 0 : 1, scores });
    }
  }
}

function resetRound() {
  terrain = Uint16Array.from(terrainOrig);
  bullets = []; grenades = []; shells = [];
  scores = [0, 0];
  for (const pt of points) { pt.prog = 0; pt.owner = 2; }
  for (const p of players.values()) { respawn(p); p.kills = 0; p.deaths = 0; }
  winState = 0;
  broadcastJSON({ t: 'reset', terrain: Array.from(terrain) });
}

/* ---------------- Боти ---------------- */
function botThink(p) {
  const B = p.bot;
  B.think = tick + 5 + ((Math.random() * 6) | 0);
  // пошук ворога
  let best = null, bestD = 640;
  const ey0 = p.y - 12;
  for (const q of players.values()) {
    if (q.team === p.team || q.dead) continue;
    const d = Math.abs(q.x - p.x);
    if (d < bestD && Math.abs(q.y - p.y) < 220 &&
        SH.lineOfSight(terrain, p.x, ey0, q.x, q.y - 12)) {
      best = q; bestD = d;
    }
  }
  B.enemy = best ? best.id : 0;
  if (!best) {
    // мета: своя «домашня» точка для оборонця, інакше — найближча не наша
    let target = null;
    if (B.defend) target = points[p.team === 0 ? 0 : 2];
    if (!target || target.owner === p.team) {
      let bd = 1e9;
      for (const pt of points) {
        if (pt.owner === p.team) continue;
        const d = Math.abs(pt.x - p.x);
        if (d < bd) { bd = d; target = pt; }
      }
    }
    const tx = target ? target.x : (p.team === 0 ? SH.W * 0.9 : SH.W * 0.1);
    if (Math.abs(p.x - B.wp) < 22 || Math.random() < 0.25) {
      B.wp = SH.clamp(tx + (Math.random() - 0.5) * 160, 30, SH.W - 30);
      if (Math.random() < 0.30) B.hold = tick + SH.TICK * (1 + Math.random() * 3);
    }
  }
  B.crouching = Math.random() < (best ? 0.45 : 0.12);
}

function botInput(p) {
  const B = p.bot;
  if (p.dead) { p.buttons = 0; return; }
  if (tick >= B.think) botThink(p);
  let btn = 0;
  const enemy = B.enemy ? players.get(B.enemy) : null;
  if (enemy && !enemy.dead) {
    const dx = enemy.x - p.x, dy = (enemy.y - 12) - (p.y - 12);
    const dist = Math.sqrt(dx * dx + dy * dy);
    const err = (1 - B.acc) * 0.16 * (0.4 + dist / 640) * (Math.random() * 2 - 1);
    p.aim = Math.atan2(dy, dx) + err;
    if (B.crouching) btn |= SH.BTN.CROUCH;
    if (p.cooldown === 0 && p.reload === 0 && Math.random() < 0.6) btn |= SH.BTN.FIRE;
    if (dist < 240 && p.grenCd === 0 && Math.random() < 0.025) btn |= SH.BTN.GREN;
    if (dist > 480 && Math.random() < 0.3) btn |= dx > 0 ? SH.BTN.R : SH.BTN.L;
  } else if (tick < B.hold) {
    if (B.crouching) btn |= SH.BTN.CROUCH;
    p.aim = p.team === 0 ? 0 : Math.PI;
  } else {
    const dx = B.wp - p.x;
    if (Math.abs(dx) > 10) {
      btn |= dx > 0 ? SH.BTN.R : SH.BTN.L;
      p.aim = dx > 0 ? 0 : Math.PI;
      if (Math.abs(p.x - B.lastX) < 0.06 && p.grounded) btn |= SH.BTN.JUMP; // застряг — стрибай
    }
  }
  B.lastX = p.x;
  p.buttons = btn;
}

/* ---------------- Снапшоти (бінарний протокол, LE) ---------------- */
const snapBuf = Buffer.alloc(64 * 1024);

function buildSnapshot(viewer) {
  const b = snapBuf;
  let o = 0;
  b.writeUInt8(0x02, o); o += 1;
  b.writeUInt32LE(tick, o); o += 4;
  b.writeUInt16LE(viewer.lastSeq & 0xffff, o); o += 2;
  b.writeUInt16LE(Math.round(viewer.x), o); o += 2;
  b.writeUInt16LE(Math.round(SH.clamp(viewer.y, 0, SH.H)), o); o += 2;
  b.writeInt16LE(SH.clamp(Math.round(viewer.vx), -32000, 32000), o); o += 2;
  b.writeInt16LE(SH.clamp(Math.round(viewer.vy), -32000, 32000), o); o += 2;
  b.writeUInt8(Math.max(0, viewer.hp), o); o += 1;
  b.writeUInt8(viewer.ammo, o); o += 1;
  b.writeUInt8(Math.min(255, viewer.reload), o); o += 1;
  b.writeUInt8(Math.min(255, viewer.grenCd), o); o += 1;
  b.writeUInt8(viewer.dead ? Math.min(255, viewer.respawn) : 0, o); o += 1;
  b.writeUInt8(Math.min(255, viewer.prot), o); o += 1;

  // Сутності в зоні інтересу (AOI)
  const cntPos = o; o += 2;
  let n = 0;
  for (const p of players.values()) {
    if (Math.abs(p.x - viewer.x) > 820 && p !== viewer) continue;
    b.writeUInt16LE(p.id, o); o += 2;
    b.writeUInt16LE(Math.round(p.x), o); o += 2;
    b.writeUInt16LE(Math.round(SH.clamp(p.y, 0, SH.H)), o); o += 2;
    b.writeUInt8(SH.packAim(p.aim), o); o += 1;
    let f = p.team & 1;
    if (p.crouch) f |= 2;
    if (p.dead) f |= 4;
    if (p.reload > 0) f |= 8;
    if (p.prot > 0) f |= 16;
    b.writeUInt8(f, o); o += 1;
    b.writeUInt8(Math.max(0, p.hp), o); o += 1;
    n++;
  }
  b.writeUInt16LE(n, cntPos);

  // Події (з фільтром за відстанню, смерті — завжди)
  const evCntPos = o; o += 1;
  let en = 0;
  for (const e of events) {
    if (en >= 255) break;
    if (e.t !== 3 && e.x !== undefined && Math.abs(e.x - viewer.x) > 980) continue;
    b.writeUInt8(e.t, o); o += 1;
    switch (e.t) {
      case 1:
        b.writeUInt16LE(e.shooter, o); o += 2;
        b.writeUInt16LE(SH.clamp(Math.round(e.x), 0, SH.W), o); o += 2;
        b.writeUInt16LE(Math.round(SH.clamp(e.y, 0, SH.H)), o); o += 2;
        b.writeUInt8(e.aim, o); o += 1;
        break;
      case 2:
        b.writeUInt16LE(SH.clamp(Math.round(e.x), 0, SH.W), o); o += 2;
        b.writeUInt16LE(Math.round(SH.clamp(e.y, 0, SH.H)), o); o += 2;
        b.writeUInt8(Math.min(255, Math.round(e.r)), o); o += 1;
        b.writeUInt8(e.kind, o); o += 1;
        break;
      case 3:
        b.writeUInt16LE(e.victim, o); o += 2;
        b.writeUInt16LE(e.killer, o); o += 2;
        break;
      case 4:
        b.writeUInt16LE(e.victim, o); o += 2;
        break;
      case 5:
        b.writeUInt16LE(SH.clamp(Math.round(e.x), 0, SH.W), o); o += 2;
        break;
      case 6:
        b.writeUInt16LE(e.thrower, o); o += 2;
        b.writeUInt16LE(SH.clamp(Math.round(e.x), 0, SH.W), o); o += 2;
        b.writeUInt16LE(Math.round(SH.clamp(e.y, 0, SH.H)), o); o += 2;
        b.writeInt16LE(SH.clamp(Math.round(e.vx), -32000, 32000), o); o += 2;
        b.writeInt16LE(SH.clamp(Math.round(e.vy), -32000, 32000), o); o += 2;
        b.writeUInt8(e.fuse, o); o += 1;
        break;
      case 7:
        b.writeUInt16LE(SH.clamp(Math.round(e.x), 0, SH.W), o); o += 2;
        b.writeUInt16LE(Math.round(SH.clamp(e.y, 0, SH.H)), o); o += 2;
        break;
    }
    en++;
  }
  b.writeUInt8(en, evCntPos);

  // Точки + рахунок
  b.writeUInt8(points.length, o); o += 1;
  for (const pt of points) {
    b.writeInt8(Math.round(pt.prog), o); o += 1;
    b.writeUInt8(pt.owner, o); o += 1;
  }
  b.writeUInt16LE(Math.min(65535, scores[0]), o); o += 2;
  b.writeUInt16LE(Math.min(65535, scores[1]), o); o += 2;
  let humans = 0;
  for (const p of players.values()) if (p.ws) humans++;
  b.writeUInt8(Math.min(255, humans), o); o += 1;
  b.writeUInt8(Math.min(255, players.size - humans), o); o += 1;

  return Buffer.from(b.subarray(0, o)); // копія: snapBuf реюзається
}

function sendTerrainPatches() {
  if (dirtyCols.size === 0) return;
  const cols = [...dirtyCols].sort((a, b) => a - b);
  dirtyCols.clear();
  let i = 0;
  while (i < cols.length) {
    let j = i;
    while (j + 1 < cols.length && cols[j + 1] === cols[j] + 1) j++;
    const start = cols[i], count = j - i + 1;
    const buf = Buffer.alloc(5 + count * 2);
    buf.writeUInt8(0x04, 0);
    buf.writeUInt16LE(start, 1);
    buf.writeUInt16LE(count, 3);
    for (let k = 0; k < count; k++) buf.writeUInt16LE(terrain[start + k], 5 + k * 2);
    for (const p of players.values()) {
      if (p.ws && p.ws.readyState === 1) { p.ws.send(buf); bytesOut += buf.length; }
    }
    i = j + 1;
  }
}

function broadcastJSON(obj) {
  const s = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.ws && p.ws.readyState === 1) { p.ws.send(s); bytesOut += s.length; }
  }
}

function rosterMsg() {
  const list = [];
  for (const p of players.values()) {
    list.push([p.id, p.name, p.team, p.kills, p.deaths, p.ws ? 0 : 1]);
  }
  return { t: 'roster', list };
}

/* ---------------- Головний цикл ---------------- */
let tickAcc = 0, tickMax = 0, tickN = 0;

function gameTick() {
  const t0 = process.hrtime.bigint();
  tick++;

  for (const p of players.values()) {
    if (p.ws) {
      if (tick - p.lastInputTick > 45) p.buttons = 0; // ввід не надходить — стоп
    } else {
      botInput(p);
    }
    if (p.prot > 0 && (!p.dead)) {
      p.prot--;
      if (p.buttons & SH.BTN.FIRE) p.prot = 0; // постріл знімає захист
    }
    if (p.dead) {
      if (--p.respawn <= 0) respawn(p);
    } else {
      SH.stepPlayer(p, p.buttons, terrain);
    }
    tickWeapons(p);
    p.prevButtons = p.buttons;
  }

  tickBullets();
  tickGrenades();
  tickArtillery();
  tickPoints();

  if (winState && tick >= winState) resetRound();

  sendTerrainPatches();

  if (tick % SH.SNAP_EVERY === 0) {
    for (const p of players.values()) {
      if (!p.ws || p.ws.readyState !== 1 || p.ws.bufferedAmount > 256 * 1024) continue;
      const buf = buildSnapshot(p);
      p.ws.send(buf);
      bytesOut += buf.length;
    }
    events.length = 0;
  }

  if (tick % (SH.TICK * 3) === 0) broadcastJSON(rosterMsg());

  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  tickAcc += ms; tickN++; if (ms > tickMax) tickMax = ms;
  if (tick % (SH.TICK * 5) === 0) {
    let humans = 0;
    for (const p of players.values()) if (p.ws) humans++;
    console.log(`[stats] tick=${(tickAcc / tickN).toFixed(2)}ms (max ${tickMax.toFixed(1)}ms) | гравці=${humans} боти=${players.size - humans} кулі=${bullets.length} | вихід=${(bytesOut / 5 / 1024).toFixed(1)} КБ/с`);
    tickAcc = 0; tickMax = 0; tickN = 0; bytesOut = 0;
  }
}

/* Фіксований тік без дрейфу */
let last = Date.now(), acc = 0;
setInterval(() => {
  const now = Date.now();
  acc += now - last; last = now;
  if (acc > 250) acc = 250;
  while (acc >= 1000 / SH.TICK) {
    gameTick();
    acc -= 1000 / SH.TICK;
  }
}, 1000 / SH.TICK / 2);

/* ---------------- WebSocket ---------------- */
const wss = new WebSocketServer({ server: httpServer, maxPayload: 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.playerId = 0;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.t === 'join' && !ws.playerId) {
        let humans = 0;
        for (const p of players.values()) if (p.ws) humans++;
        if (humans >= MAX_PLAYERS) {
          ws.send(JSON.stringify({ t: 'full' })); ws.close(); return;
        }
        const name = String(msg.name || 'Боєць').replace(/[\n\r<>]/g, '').slice(0, 16).trim() || 'Боєць';
        // баланс за людьми
        let a = 0, c = 0;
        for (const p of players.values()) if (p.ws) (p.team === 0 ? a++ : c++);
        const team = a <= c ? 0 : 1;
        const p = makePlayer(name, team, ws);
        ws.playerId = p.id;
        ws.send(JSON.stringify({
          t: 'welcome', id: p.id, team, tick,
          terrain: Array.from(terrain), decor,
          points: SH.POINTS, scores, winScore: SH.WIN_SCORE
        }));
        ws.send(JSON.stringify(rosterMsg()));
        broadcastJSON({ t: 'join', id: p.id, name, team });
        console.log(`[+] ${name} (#${p.id}) приєднався, команда ${team === 0 ? 'Антанта' : 'Центральні'}`);
      } else if (msg.t === 'ping') {
        ws.send(JSON.stringify({ t: 'pong', ts: msg.ts }));
      }
      return;
    }
    // Бінарний ввід
    const p = players.get(ws.playerId);
    if (!p || data.length < 5 || data[0] !== 0x11) return;
    p.lastSeq = data.readUInt16LE(1);
    p.buttons = data.readUInt8(3);
    p.aim = SH.unpackAim(data.readUInt8(4));
    p.lastInputTick = tick;
  });

  ws.on('close', () => {
    const p = players.get(ws.playerId);
    if (p) {
      players.delete(p.id);
      broadcastJSON({ t: 'leave', id: p.id, name: p.name });
      console.log(`[-] ${p.name} (#${p.id}) вийшов`);
    }
  });
  ws.on('error', () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 10000);

/* ---------------- Боти на старті ---------------- */
for (let i = 0; i < BOT_COUNT; i++) {
  const team = i % 2;
  const idx = (i / 2) | 0;
  const pool = NAMES[team];
  const name = pool[idx % pool.length] + (idx >= pool.length ? ' ' + (((idx / pool.length) | 0) + 1) : '');
  makePlayer(name, team, null);
}

httpServer.listen(PORT, () => {
  console.log('==============================================');
  console.log('  ОКОПИ 1916 — сервер запущено');
  console.log(`  http://localhost:${PORT}`);
  console.log(`  Ботів: ${BOT_COUNT} | Ліміт гравців: ${MAX_PLAYERS}`);
  console.log('==============================================');
});
