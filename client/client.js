/* ============================================================
   ОКОПИ 1916 — клієнт
   Canvas-рендер у піксельному стилі. Мережа: бінарні снапшоти
   15 Гц, передбачення власного гравця (client-side prediction +
   reconciliation), інтерполяція інших зі затримкою ~100 мс.
   ============================================================ */
'use strict';
/* global SH */

(() => {
  /* ---------------- Полотно ---------------- */
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  let ZOOM = 3;
  function resize() {
    canvas.width = Math.max(320, window.innerWidth | 0);
    canvas.height = Math.max(240, window.innerHeight | 0);
    ZOOM = canvas.width < 1000 ? 2 : 3;
    ctx.imageSmoothingEnabled = false;
  }
  window.addEventListener('resize', resize);
  resize();

  /* ---------------- Палітра ---------------- */
  const PAL = {
    skyTop: '#33303b', skyMid: '#7c5f45', skyHor: '#c08a52',
    sun: 'rgba(232,196,150,0.85)',
    far: '#473c30', mid: '#3a3128',
    dirtTop: '#6f5a40', dirt1: '#4e3e2c', dirt2: '#453625', deep: '#342a1e',
    stone: '#5c5347',
    teams: [
      { tunic: '#7d7a4e', pants: '#67643f', helm: '#5d6140', name: 'Антанта', ui: '#9aa05e' },
      { tunic: '#6d757a', pants: '#5b6166', helm: '#4c5458', name: 'Центральні', ui: '#8f9aa1' }
    ],
    skin: '#c9a07a', boots: '#241f17', wood: '#5a3f28', metal: '#2e2e2e',
    blood: '#5e1410', tracer: '#ffd9a0', flash: '#fff1c4',
    alert: '#c0392b'
  };

  /* ---------------- Стан ---------------- */
  const net = { ws: null, joined: false, ping: 0 };
  let selfId = 0, selfTeam = 0;
  let terrain = null;          // Uint16Array
  let decor = [];
  let capturePoints = [];      // конфіг {x,r,name}
  let pointState = [];         // [{prog,owner}]
  let scores = [0, 0];
  let winScore = 750;
  let counts = { humans: 0, bots: 0 };
  const roster = new Map();    // id -> {name, team, kills, deaths, bot}

  // Передбачення себе
  const pred = { x: 0, y: 0, vx: 0, vy: 0, grounded: true, crouch: false, dead: false };
  let predAlive = false;
  let inputSeq = 0;
  const pending = [];          // {seq, buttons}
  const smooth = { x: 0, y: 0 }; // згладження корекції
  const selfHud = { hp: 100, ammo: SH.CLIP, reload: 0, gren: 0, respawn: 0, prot: 0 };

  // Снапшоти для інтерполяції
  const snaps = [];            // {tick, time, ents:Map}
  let latestTick = 0, latestTime = 0;
  const INTERP_TICKS = 3;      // ~100 мс позаду

  // Візуальні ефекти
  const tracers = [], flashes = [], booms = [], parts = [], smokes = [], cGren = [], cShells = [];
  let shake = 0, hurtFlash = 0, lastKiller = '';

  // Камера
  const cam = { x: SH.W / 2, y: 480 };

  /* ---------------- DOM ---------------- */
  const $ = (id) => document.getElementById(id);
  const joinEl = $('join'), deathEl = $('death'), winEl = $('win'),
        boardEl = $('board'), feedEl = $('killfeed'), statusEl = $('status');

  /* ---------------- Спрайти (процедурний піксель-арт) ---------------- */
  function makeSprite(w, h, draw) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = false;
    draw(g);
    return c;
  }
  // Тіло без гвинтівки. y-вісь: 0 = ноги (низ спрайта).
  function drawBody(g, team, h, legShift) {
    const T = PAL.teams[team];
    const B = h; // низ
    g.fillStyle = PAL.boots;
    g.fillRect(2 + legShift, B - 2, 3, 2);
    g.fillRect(7 - legShift, B - 2, 3, 2);
    g.fillStyle = T.pants;
    const legH = h > 16 ? 5 : 2;
    g.fillRect(3 + legShift, B - 2 - legH, 2, legH);
    g.fillRect(7 - legShift, B - 2 - legH, 2, legH);
    g.fillStyle = T.tunic;
    const torsoH = h > 16 ? 7 : 5;
    g.fillRect(2, B - 2 - legH - torsoH, 8, torsoH);
    g.fillStyle = 'rgba(0,0,0,0.25)';
    g.fillRect(2, B - 2 - legH - 2, 8, 1); // ремінь
    g.fillStyle = PAL.skin;
    g.fillRect(4, B - 2 - legH - torsoH - 4, 4, 4); // голова
    // Каска
    if (team === 0) { // Brodie — широкі пласкі криси
      g.fillStyle = T.helm;
      g.fillRect(1, B - 2 - legH - torsoH - 5, 10, 2);
      g.fillRect(3, B - 2 - legH - torsoH - 7, 6, 2);
    } else {          // Stahlhelm — глибокий купол із потиличником
      g.fillStyle = T.helm;
      g.fillRect(2, B - 2 - legH - torsoH - 7, 8, 3);
      g.fillRect(2, B - 2 - legH - torsoH - 4, 2, 1);
      g.fillRect(8, B - 2 - legH - torsoH - 4, 2, 1);
    }
  }
  const SPR = { stand: [[], []], crouch: [], dead: [] };
  for (let t = 0; t < 2; t++) {
    for (let f = 0; f < 2; f++) {
      SPR.stand[t][f] = makeSprite(12, 22, (g) => drawBody(g, t, 22, f === 0 ? 0 : 1));
    }
    SPR.crouch[t] = makeSprite(12, 15, (g) => drawBody(g, t, 15, 0));
    SPR.dead[t] = makeSprite(18, 7, (g) => {
      const T = PAL.teams[t];
      g.fillStyle = T.tunic; g.fillRect(3, 2, 11, 4);
      g.fillStyle = T.pants; g.fillRect(11, 3, 5, 3);
      g.fillStyle = PAL.boots; g.fillRect(15, 3, 3, 3);
      g.fillStyle = PAL.skin; g.fillRect(1, 2, 3, 3);
      g.fillStyle = T.helm; g.fillRect(0, 1, 4, 2);
    });
  }

  /* ---------------- Фон: небо, руїни, дими ---------------- */
  const farLayer = makeSprite(1024, 220, (g) => {
    g.fillStyle = PAL.far;
    let x = 0;
    while (x < 1024) {
      const w = 30 + Math.random() * 90, hh = 20 + Math.random() * 90;
      g.fillRect(x, 220 - hh, w, hh);
      if (Math.random() < 0.5) g.clearRect(x + w * 0.3, 220 - hh, w * 0.25, hh * 0.5); // пробоїни
      x += w + Math.random() * 60;
    }
  });
  const plumes = [];
  for (let i = 0; i < 6; i++) {
    plumes.push({ x: SH.W * (0.1 + 0.8 * Math.random()), s: 0.5 + Math.random(), o: Math.random() * 99 });
  }

  /* ---------------- Рельєф (запікається у offscreen) ---------------- */
  const terrCanvas = makeSprite(SH.W, SH.H, () => {});
  const tg = terrCanvas.getContext('2d');
  tg.imageSmoothingEnabled = false;
  function hash(a, b) { let h = a * 374761393 + b * 668265263; h = (h ^ (h >> 13)) * 1274126177; return ((h ^ (h >> 16)) >>> 0) / 4294967295; }
  function bakeCols(c0, c1) {
    for (let c = c0; c <= c1; c++) {
      const x = c * SH.TILE, top = terrain[c];
      tg.clearRect(x, 0, SH.TILE, SH.H);
      tg.fillStyle = PAL.dirtTop;
      tg.fillRect(x, top, SH.TILE, 3);
      for (let y = top + 3; y < SH.H; y += SH.TILE) {
        const r = hash(c, (y / SH.TILE) | 0);
        tg.fillStyle = y > top + 95 ? PAL.deep : (r < 0.5 ? PAL.dirt1 : PAL.dirt2);
        tg.fillRect(x, y, SH.TILE, SH.TILE);
        if (r > 0.93 && y < top + 80) { tg.fillStyle = PAL.stone; tg.fillRect(x + 2, y + 3, 3, 2); }
      }
    }
  }
  function bakeDecor() {
    for (const [kind, dx] of decor) {
      const y = SH.groundAt(terrain, dx);
      if (kind === 'wire') {
        tg.fillStyle = '#2a241c';
        tg.fillRect(dx - 1, y - 9, 2, 9);
        tg.fillRect(dx + 13, y - 9, 2, 9);
        tg.strokeStyle = '#1f1a14'; tg.lineWidth = 1;
        tg.beginPath();
        for (let i = 0; i < 3; i++) {
          tg.moveTo(dx, y - 8 + i * 3); tg.lineTo(dx + 14, y - 6 + i * 3);
          tg.moveTo(dx + 14, y - 8 + i * 3); tg.lineTo(dx, y - 6 + i * 3);
        }
        tg.stroke();
      } else if (kind === 'tree') {
        tg.fillStyle = '#241d15';
        tg.fillRect(dx, y - 34, 3, 34);
        tg.fillRect(dx - 6, y - 30, 7, 2);
        tg.fillRect(dx + 3, y - 24, 8, 2);
        tg.fillRect(dx - 4, y - 17, 5, 2);
      } else if (kind === 'debris') {
        tg.fillStyle = '#3a322a';
        tg.fillRect(dx, y - 3, 6 + (dx % 5), 3);
      } else if (kind === 'bags') {
        tg.fillStyle = '#7a6f4c';
        for (let r = 0; r < 3; r++)
          for (let q = 0; q < 3 - r; q++) {
            tg.fillRect(dx + q * 7 + r * 3, y - 4 - r * 4, 6, 4);
            tg.strokeStyle = '#5d5439'; tg.strokeRect(dx + q * 7 + r * 3 + 0.5, y - 4 - r * 4 + 0.5, 5, 3);
          }
      }
    }
  }

  /* ---------------- Звук (WebAudio, процедурний) ---------------- */
  let AC = null, master = null, noiseBuf = null, muted = false;
  function initAudio() {
    if (AC) return;
    try {
      AC = new (window.AudioContext || window.webkitAudioContext)();
      master = AC.createGain(); master.gain.value = 0.5; master.connect(AC.destination);
      noiseBuf = AC.createBuffer(1, AC.sampleRate, AC.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    } catch (e) { /* без звуку */ }
  }
  function panNode(px) {
    if (!AC.createStereoPanner) return master;
    const p = AC.createStereoPanner();
    p.pan.value = SH.clamp((px - pred.x) / 600, -1, 1);
    p.connect(master);
    return p;
  }
  function distVol(px, max) {
    const d = Math.abs(px - pred.x);
    return SH.clamp(1 - d / max, 0, 1);
  }
  function sShot(px) {
    if (!AC || muted) return;
    const v = distVol(px, 1400); if (v <= 0) return;
    const t = AC.currentTime, out = panNode(px);
    const n = AC.createBufferSource(); n.buffer = noiseBuf;
    n.playbackRate.value = 0.8 + Math.random() * 0.4;
    const f = AC.createBiquadFilter(); f.type = 'bandpass';
    f.frequency.value = 900 + Math.random() * 600; f.Q.value = 0.7;
    const g = AC.createGain();
    g.gain.setValueAtTime(0.7 * v, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
    n.connect(f).connect(g).connect(out);
    n.start(t, Math.random()); n.stop(t + 0.15);
  }
  function sBoom(px, big) {
    if (!AC || muted) return;
    const v = distVol(px, 2200); if (v <= 0) return;
    const t = AC.currentTime, out = panNode(px);
    const n = AC.createBufferSource(); n.buffer = noiseBuf;
    const f = AC.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = big ? 320 : 480;
    const g = AC.createGain();
    g.gain.setValueAtTime((big ? 1.0 : 0.7) * v, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (big ? 1.1 : 0.6));
    n.connect(f).connect(g).connect(out);
    n.start(t, Math.random()); n.stop(t + 1.2);
    const o = AC.createOscillator(); o.frequency.setValueAtTime(big ? 46 : 60, t);
    o.frequency.exponentialRampToValueAtTime(28, t + 0.5);
    const og = AC.createGain();
    og.gain.setValueAtTime(0.8 * v, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    o.connect(og).connect(out); o.start(t); o.stop(t + 0.55);
  }
  function sWhistle(px) {
    if (!AC || muted) return;
    const t = AC.currentTime, out = panNode(px);
    const o = AC.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(1500, t);
    o.frequency.exponentialRampToValueAtTime(520, t + 1.7);
    const g = AC.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16, t + 0.25);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.75);
    o.connect(g).connect(out); o.start(t); o.stop(t + 1.8);
  }
  function sClick(rate) {
    if (!AC || muted) return;
    const t = AC.currentTime;
    const o = AC.createOscillator(); o.type = 'square'; o.frequency.value = rate || 1100;
    const g = AC.createGain();
    g.gain.setValueAtTime(0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    o.connect(g).connect(master); o.start(t); o.stop(t + 0.05);
  }
  function sHit() {
    if (!AC || muted) return;
    const t = AC.currentTime;
    const n = AC.createBufferSource(); n.buffer = noiseBuf;
    const f = AC.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 240;
    const g = AC.createGain();
    g.gain.setValueAtTime(0.5, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    n.connect(f).connect(g).connect(master); n.start(t, Math.random()); n.stop(t + 0.2);
  }

  /* ---------------- Мережа ---------------- */
  function connect(name) {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const ws = new WebSocket(proto + location.host);
    ws.binaryType = 'arraybuffer';
    net.ws = ws;
    statusEl.textContent = 'З\u02BCЄДНАННЯ…';
    ws.onopen = () => { ws.send(JSON.stringify({ t: 'join', name })); };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') onJSON(JSON.parse(ev.data));
      else onBinary(new DataView(ev.data));
    };
    ws.onclose = () => {
      net.joined = false;
      joinEl.classList.remove('hidden');
      deathEl.classList.add('hidden');
      statusEl.textContent = 'З\u02BCЄДНАННЯ ВТРАЧЕНО';
    };
    ws.onerror = () => { statusEl.textContent = 'ПОМИЛКА З\u02BCЄДНАННЯ'; };
  }

  function onJSON(m) {
    switch (m.t) {
      case 'welcome': {
        selfId = m.id; selfTeam = m.team;
        terrain = Uint16Array.from(m.terrain);
        decor = m.decor; capturePoints = m.points;
        scores = m.scores; winScore = m.winScore;
        pointState = capturePoints.map(() => ({ prog: 0, owner: 2 }));
        bakeCols(0, SH.COLS - 1); bakeDecor();
        net.joined = true; predAlive = false;
        pred.x = selfTeam === 0 ? 260 : SH.W - 260;
        pred.y = SH.surfaceUnder(terrain, pred.x);
        cam.x = pred.x; cam.y = pred.y - 40;
        snaps.length = 0; pending.length = 0;
        joinEl.classList.add('hidden');
        statusEl.textContent = '';
        feed(`Ви воюєте за: ${PAL.teams[selfTeam].name}`, '');
        break;
      }
      case 'roster':
        for (const [id, name, team, k, d, bot] of m.list)
          roster.set(id, { name, team, kills: k, deaths: d, bot });
        break;
      case 'join':
        roster.set(m.id, { name: m.name, team: m.team, kills: 0, deaths: 0, bot: 0 });
        if (m.id !== selfId) feed(`${esc(m.name)} прибув на фронт`, `t${m.team}`);
        break;
      case 'leave':
        roster.delete(m.id);
        break;
      case 'win': {
        const w = m.team;
        winEl.classList.remove('hidden');
        $('winTitle').textContent = w === selfTeam ? 'ПЕРЕМОГА' : 'ПОРАЗКА';
        $('winTitle').style.color = w === selfTeam ? '#b8c47a' : PAL.alert;
        $('winSub').textContent = `Сектор за стороною: ${PAL.teams[w].name}`;
        break;
      }
      case 'reset':
        terrain = Uint16Array.from(m.terrain);
        bakeCols(0, SH.COLS - 1); bakeDecor();
        winEl.classList.add('hidden');
        cGren.length = 0; cShells.length = 0;
        break;
      case 'pong':
        net.ping = Math.round(performance.now() - m.ts);
        break;
      case 'full':
        statusEl.textContent = 'СЕРВЕР ПОВНИЙ';
        break;
    }
  }

  function onBinary(v) {
    const type = v.getUint8(0);
    if (type === 0x04) { // латка рельєфу (вирва)
      const start = v.getUint16(1, true), count = v.getUint16(3, true);
      for (let i = 0; i < count; i++) terrain[start + i] = v.getUint16(5 + i * 2, true);
      bakeCols(Math.max(0, start - 1), Math.min(SH.COLS - 1, start + count));
      return;
    }
    if (type !== 0x02) return;
    let o = 1;
    const tick = v.getUint32(o, true); o += 4;
    const lastSeq = v.getUint16(o, true); o += 2;
    const sx = v.getUint16(o, true); o += 2;
    const sy = v.getUint16(o, true); o += 2;
    const svx = v.getInt16(o, true); o += 2;
    const svy = v.getInt16(o, true); o += 2;
    selfHud.hp = v.getUint8(o); o += 1;
    selfHud.ammo = v.getUint8(o); o += 1;
    selfHud.reload = v.getUint8(o); o += 1;
    selfHud.gren = v.getUint8(o); o += 1;
    selfHud.respawn = v.getUint8(o); o += 1;
    selfHud.prot = v.getUint8(o); o += 1;

    const n = v.getUint16(o, true); o += 2;
    const ents = new Map();
    for (let i = 0; i < n; i++) {
      const id = v.getUint16(o, true); o += 2;
      const x = v.getUint16(o, true); o += 2;
      const y = v.getUint16(o, true); o += 2;
      const aim = v.getUint8(o); o += 1;
      const flags = v.getUint8(o); o += 1;
      const hp = v.getUint8(o); o += 1;
      ents.set(id, { x, y, aim: SH.unpackAim(aim), flags, hp });
    }

    const evN = v.getUint8(o); o += 1;
    for (let i = 0; i < evN; i++) {
      const t = v.getUint8(o); o += 1;
      if (t === 1) {
        const shooter = v.getUint16(o, true); o += 2;
        const x = v.getUint16(o, true); o += 2;
        const y = v.getUint16(o, true); o += 2;
        const aim = SH.unpackAim(v.getUint8(o)); o += 1;
        addTracer(x, y, aim);
        if (shooter !== selfId) sShot(x); else sShot(pred.x);
      } else if (t === 2) {
        const x = v.getUint16(o, true); o += 2;
        const y = v.getUint16(o, true); o += 2;
        const r = v.getUint8(o); o += 1;
        const kind = v.getUint8(o); o += 1;
        addExplosion(x, y, r, kind);
      } else if (t === 3) {
        const victim = v.getUint16(o, true); o += 2;
        const killer = v.getUint16(o, true); o += 2;
        onDeath(victim, killer);
      } else if (t === 4) {
        const victim = v.getUint16(o, true); o += 2;
        if (victim === selfId) { hurtFlash = 1; sHit(); }
      } else if (t === 5) {
        const x = v.getUint16(o, true); o += 2;
        sWhistle(x);
        cShells.push({ x, t0: performance.now() });
      } else if (t === 6) {
        const thrower = v.getUint16(o, true); o += 2;
        const x = v.getUint16(o, true); o += 2;
        const y = v.getUint16(o, true); o += 2;
        const vx = v.getInt16(o, true); o += 2;
        const vy = v.getInt16(o, true); o += 2;
        const fuse = v.getUint8(o); o += 1;
        cGren.push({ x, y, vx, vy, fuse, rot: 0, thrower });
      } else if (t === 7) {
        const x = v.getUint16(o, true); o += 2;
        const y = v.getUint16(o, true); o += 2;
        dust(x, y, 4);
      }
    }

    const pN = v.getUint8(o); o += 1;
    for (let i = 0; i < pN; i++) {
      const prog = v.getInt8(o); o += 1;
      const owner = v.getUint8(o); o += 1;
      if (pointState[i]) { pointState[i].prog = prog; pointState[i].owner = owner; }
    }
    scores[0] = v.getUint16(o, true); o += 2;
    scores[1] = v.getUint16(o, true); o += 2;
    counts.humans = v.getUint8(o); o += 1;
    counts.bots = v.getUint8(o); o += 1;

    // Зберегти снапшот
    latestTick = tick; latestTime = performance.now();
    snaps.push({ tick, ents });
    while (snaps.length > 40) snaps.shift();

    // --- Reconciliation власного гравця ---
    const wasDead = !predAlive;
    if (selfHud.respawn > 0) {
      predAlive = false;
      pred.x = sx; pred.y = sy;
      pending.length = 0;
      deathEl.classList.remove('hidden');
      $('deathTimer').textContent = Math.ceil(selfHud.respawn / SH.TICK);
      $('deathBy').textContent = lastKiller ? `Вас уразив: ${lastKiller}` : 'Артилерійський вогонь';
    } else {
      if (wasDead) { // щойно відродились
        deathEl.classList.add('hidden');
        pred.x = sx; pred.y = sy; pred.vx = 0; pred.vy = 0;
        smooth.x = 0; smooth.y = 0;
        pending.length = 0;
        predAlive = true;
      }
      const prevX = pred.x + smooth.x, prevY = pred.y + smooth.y;
      pred.x = sx; pred.y = sy; pred.vx = svx; pred.vy = svy;
      pred.grounded = pred.y >= SH.surfaceUnder(terrain, pred.x) - 0.5;
      // повторити непідтверджений ввід
      let k = 0;
      while (k < pending.length) {
        if (seqLE(pending[k].seq, lastSeq)) pending.splice(k, 1);
        else { SH.stepPlayer(pred, pending[k].buttons, terrain); k++; }
      }
      // плавна корекція замість ривка
      smooth.x = SH.clamp(prevX - pred.x, -48, 48);
      smooth.y = SH.clamp(prevY - pred.y, -48, 48);
      if (Math.abs(smooth.x) < 0.6) smooth.x = 0;
      if (Math.abs(smooth.y) < 0.6) smooth.y = 0;
    }
  }
  // порівняння u16-послідовностей із переповненням
  function seqLE(a, b) { return ((b - a) & 0xffff) < 0x8000; }

  function onDeath(victim, killerId) {
    const v = roster.get(victim), k = roster.get(killerId);
    const vName = v ? esc(v.name) : '?';
    if (victim === selfId) lastKiller = killerId ? (k ? k.name : 'невідомий стрілець') : '';
    if (killerId) {
      const kName = k ? esc(k.name) : '?';
      const kCls = k ? `t${k.team}` : 'arty';
      feed(`<span class="${kCls}">${kName}</span> ✕ <span class="t${v ? v.team : 0}">${vName}</span>`, '');
    } else {
      feed(`<span class="arty">Артилерія</span> ✕ <span class="t${v ? v.team : 0}">${vName}</span>`, '');
    }
    // кров, якщо в кадрі
    const s = snaps[snaps.length - 1];
    const e = s && s.ents.get(victim);
    if (e) {
      for (let i = 0; i < 10; i++) {
        parts.push({
          x: e.x, y: e.y - 10,
          vx: (Math.random() - 0.5) * 130, vy: -Math.random() * 110,
          life: 0.7, color: PAL.blood, size: 2, grav: 480
        });
      }
    }
  }

  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
  function feed(html, cls) {
    const div = document.createElement('div');
    div.className = 'kf ' + (cls || '');
    div.innerHTML = html;
    feedEl.appendChild(div);
    while (feedEl.children.length > 7) feedEl.removeChild(feedEl.firstChild);
    setTimeout(() => div.remove(), 6100);
  }

  /* ---------------- Ефекти ---------------- */
  function addTracer(x, y, aim) {
    // промінь до землі для довжини трасера
    let tx = x, ty = y, dist = 0;
    const dx = Math.cos(aim) * 12, dy = Math.sin(aim) * 12;
    for (let i = 0; i < 60; i++) {
      tx += dx; ty += dy; dist += 12;
      if (tx < 0 || tx > SH.W || ty > SH.H || ty >= SH.groundAt(terrain, tx)) break;
    }
    tracers.push({ x, y, aim, dist, t0: performance.now() });
    flashes.push({ x, y, aim, t0: performance.now() });
  }
  function addExplosion(x, y, r, kind) {
    booms.push({ x, y, r, t0: performance.now() });
    sBoom(x, kind === 1);
    const d = Math.abs(x - pred.x);
    if (d < 700) shake = Math.max(shake, (kind === 1 ? 9 : 5) * (1 - d / 700));
    dust(x, y, kind === 1 ? 26 : 16);
    for (let i = 0; i < (kind === 1 ? 5 : 3); i++) {
      smokes.push({
        x: x + (Math.random() - 0.5) * r, y: y - 4,
        r: 4 + Math.random() * 5, vy: -14 - Math.random() * 12,
        life: 2.4 + Math.random() * 1.6, max: 4
      });
    }
    // граната, що вибухнула, зникає
    for (let i = cGren.length - 1; i >= 0; i--) {
      if (Math.abs(cGren[i].x - x) < 40 && Math.abs(cGren[i].y - y) < 40) cGren.splice(i, 1);
    }
  }
  function dust(x, y, n) {
    for (let i = 0; i < n; i++) {
      parts.push({
        x, y: y - 2,
        vx: (Math.random() - 0.5) * 220, vy: -Math.random() * 200 - 30,
        life: 0.5 + Math.random() * 0.5,
        color: Math.random() < 0.5 ? PAL.dirt1 : PAL.dirtTop,
        size: 1 + (Math.random() * 2 | 0), grav: 520
      });
    }
  }

  /* ---------------- Ввід ---------------- */
  const keys = {};
  const mouse = { x: 0, y: 0, down: false };
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Tab') { e.preventDefault(); boardEl.style.display = 'block'; renderBoard(); }
    if (e.code === 'KeyM') { muted = !muted; feed(muted ? 'Звук вимкнено' : 'Звук увімкнено', ''); }
    keys[e.code] = true;
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Tab') boardEl.style.display = 'none';
    keys[e.code] = false;
  });
  window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.down = false; });
  canvas.addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });
  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 0) mouse.down = true;
    if (e.button === 2) keys.__gren = true;
  });
  window.addEventListener('mouseup', (e) => {
    if (e.button === 0) mouse.down = false;
    if (e.button === 2) keys.__gren = false;
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  let aimAngle = 0;
  function currentButtons() {
    let b = 0;
    if (keys.KeyA || keys.ArrowLeft) b |= SH.BTN.L;
    if (keys.KeyD || keys.ArrowRight) b |= SH.BTN.R;
    if (keys.KeyW || keys.Space || keys.ArrowUp) b |= SH.BTN.JUMP;
    if (keys.KeyS || keys.ArrowDown || keys.ControlLeft) b |= SH.BTN.CROUCH;
    if (mouse.down) b |= SH.BTN.FIRE;
    if (keys.KeyG || keys.__gren) b |= SH.BTN.GREN;
    if (keys.KeyR) b |= SH.BTN.RELOAD;
    return b;
  }

  /* ---------------- Фіксований крок вводу/передбачення ---------------- */
  let accum = 0, lastFrame = performance.now();
  function fixedStep() {
    // приціл від миші у світових координатах
    const wx = cam.x + (mouse.x - canvas.width / 2) / ZOOM;
    const wy = cam.y + (mouse.y - canvas.height / 2) / ZOOM;
    const chestY = pred.y - (pred.crouch ? 8 : 13);
    aimAngle = Math.atan2(wy - chestY, wx - pred.x);

    if (!net.joined || !net.ws || net.ws.readyState !== 1) return;
    const b = predAlive ? currentButtons() : 0;
    inputSeq = (inputSeq + 1) & 0xffff;
    const buf = new ArrayBuffer(5);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x11);
    dv.setUint16(1, inputSeq, true);
    dv.setUint8(3, b);
    dv.setUint8(4, SH.packAim(aimAngle));
    net.ws.send(buf);
    if (predAlive) {
      pending.push({ seq: inputSeq, buttons: b });
      if (pending.length > 90) pending.shift();
      SH.stepPlayer(pred, b, terrain);
    }
  }

  setInterval(() => {
    if (net.joined && net.ws && net.ws.readyState === 1)
      net.ws.send(JSON.stringify({ t: 'ping', ts: performance.now() }));
  }, 2000);

  /* ---------------- Інтерполяція інших ---------------- */
  function interpEntities(now) {
    if (snaps.length === 0) return [];
    const tickNow = latestTick + (now - latestTime) / 1000 * SH.TICK;
    const rt = tickNow - INTERP_TICKS * 1; // снапшоти кожні SNAP_EVERY тіків
    let a = snaps[0], b = snaps[snaps.length - 1];
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].tick <= rt) { a = snaps[i]; b = snaps[Math.min(i + 1, snaps.length - 1)]; break; }
    }
    const span = Math.max(1, b.tick - a.tick);
    const f = SH.clamp((rt - a.tick) / span, 0, 1);
    const out = [];
    for (const [id, eb] of b.ents) {
      if (id === selfId && predAlive) continue;
      const ea = a.ents.get(id) || eb;
      let da = eb.aim - ea.aim;
      if (da > Math.PI) da -= Math.PI * 2;
      if (da < -Math.PI) da += Math.PI * 2;
      out.push({
        id,
        x: ea.x + (eb.x - ea.x) * f,
        y: ea.y + (eb.y - ea.y) * f,
        aim: ea.aim + da * f,
        flags: eb.flags, hp: eb.hp
      });
    }
    return out;
  }

  /* ---------------- Малювання солдата ---------------- */
  function drawSoldier(x, y, aim, team, crouch, dead, walkPhase, prot, reloading) {
    x = Math.round(x); y = Math.round(y);
    if (dead) {
      ctx.fillStyle = 'rgba(40,10,8,0.55)';
      ctx.fillRect(x - 8, y - 1, 16, 2);
      ctx.drawImage(SPR.dead[team], x - 9, y - 7);
      return;
    }
    const left = Math.cos(aim) < 0;
    if (prot && ((performance.now() / 120) | 0) % 2) ctx.globalAlpha = 0.45;
    const spr = crouch ? SPR.crouch[team] : SPR.stand[team][walkPhase];
    ctx.save();
    ctx.translate(x, y);
    if (left) ctx.scale(-1, 1);
    ctx.drawImage(spr, -6, -spr.height);
    ctx.restore();
    // Гвинтівка від плеча за кутом прицілу
    const sy = y - (crouch ? 8 : 12);
    ctx.save();
    ctx.translate(x, sy);
    ctx.rotate(aim);
    ctx.fillStyle = PAL.wood; ctx.fillRect(1, -1, 8, 2);
    ctx.fillStyle = PAL.metal; ctx.fillRect(9, -1, 6, 1);
    ctx.fillStyle = PAL.skin; ctx.fillRect(3, 0, 2, 2); // рука
    if (reloading) { ctx.fillStyle = PAL.metal; ctx.fillRect(4, -3, 2, 2); } // затвор
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  /* ---------------- Головний рендер ---------------- */
  let fps = 0, fpsN = 0, fpsT = performance.now();

  function frame() {
    const now = performance.now();
    let dt = (now - lastFrame) / 1000;
    lastFrame = now;
    if (dt > 0.25) dt = 0.25;

    // фіксований крок 30 Гц
    accum += dt;
    while (accum >= SH.DT) { fixedStep(); accum -= SH.DT; }

    // згасання згладження/трясіння
    const dk = Math.pow(0.0001, dt);
    smooth.x *= dk; smooth.y *= dk;
    shake = Math.max(0, shake - dt * 18);
    hurtFlash = Math.max(0, hurtFlash - dt * 2.2);

    // камера
    const targetX = pred.x + smooth.x, targetY = (pred.y + smooth.y) - 40;
    cam.x += (targetX - cam.x) * Math.min(1, dt * 8);
    cam.y += (targetY - cam.y) * Math.min(1, dt * 8);
    const vw = canvas.width / ZOOM, vh = canvas.height / ZOOM;
    cam.x = SH.clamp(cam.x, vw / 2, SH.W - vw / 2);
    cam.y = SH.clamp(cam.y, vh / 2, SH.H - vh / 2 + 40);
    const shx = (Math.random() - 0.5) * shake, shy = (Math.random() - 0.5) * shake;

    // --- Небо (екранний простір) ---
    const groundRef = terrain ? SH.groundAt(terrain, cam.x) : 560;
    const horScreen = (groundRef - 60 - (cam.y - vh / 2)) * ZOOM;
    const grad = ctx.createLinearGradient(0, 0, 0, Math.max(80, horScreen + 120));
    grad.addColorStop(0, PAL.skyTop);
    grad.addColorStop(0.62, PAL.skyMid);
    grad.addColorStop(1, PAL.skyHor);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (!terrain) { requestAnimationFrame(frame); return; }

    // --- Світ ---
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.scale(ZOOM, ZOOM);
    ctx.translate(-Math.round((cam.x + shx) * ZOOM) / ZOOM, -Math.round((cam.y + shy) * ZOOM) / ZOOM);

    // сонце в серпанку
    ctx.fillStyle = PAL.sun;
    ctx.beginPath();
    ctx.arc(cam.x * 0.9 + SH.W * 0.05, 300, 26, 0, 7);
    ctx.fill();

    // далекі руїни (паралакс 0.25)
    const base = cam.x * 0.75;
    const n0 = Math.floor((cam.x - vw / 2 - base) / 1024) - 1;
    const n1 = Math.ceil((cam.x + vw / 2 - base) / 1024) + 1;
    ctx.globalAlpha = 0.8;
    for (let n = n0; n <= n1; n++) ctx.drawImage(farLayer, Math.round(base + n * 1024), 332);
    ctx.globalAlpha = 1;

    // дими на горизонті
    for (const p of plumes) {
      const t = now / 1000 * p.s + p.o;
      ctx.fillStyle = 'rgba(60,52,46,0.35)';
      for (let k = 0; k < 5; k++) {
        const yy = 470 - k * 22 - (t * 6 % 22);
        ctx.beginPath();
        ctx.arc(p.x + Math.sin(t + k) * 8 + k * 3, yy, 7 + k * 2.4, 0, 7);
        ctx.fill();
      }
    }

    // рельєф
    ctx.drawImage(terrCanvas, 0, 0);

    // точки захоплення: прапори
    for (let i = 0; i < capturePoints.length; i++) {
      const cp = capturePoints[i], st = pointState[i] || { prog: 0, owner: 2 };
      const gy = SH.groundAt(terrain, cp.x);
      ctx.fillStyle = '#241d15';
      ctx.fillRect(cp.x - 1, gy - 34, 2, 34);
      const col = st.owner === 2 ? '#8a8170' : PAL.teams[st.owner].ui;
      ctx.fillStyle = col;
      ctx.fillRect(cp.x + 1, gy - 33, 12, 7);
      ctx.fillStyle = '#0d0b08';
      ctx.font = '6px monospace';
      ctx.fillText(cp.name, cp.x + 4, gy - 27);
      // прогрес
      if (Math.abs(st.prog) < 100 && st.prog !== 0) {
        ctx.fillStyle = '#0d0b08';
        ctx.fillRect(cp.x - 12, gy - 42, 24, 4);
        const w = Math.round(Math.abs(st.prog) / 100 * 22);
        ctx.fillStyle = st.prog > 0 ? PAL.teams[0].ui : PAL.teams[1].ui;
        ctx.fillRect(cp.x - 11, gy - 41, w, 2);
      }
    }

    // інші бійці (інтерполяція)
    const ents = interpEntities(now);
    // спочатку тіла
    for (const e of ents) {
      if (e.flags & 4) drawSoldier(e.x, e.y, e.aim, e.flags & 1, false, true, 0, false, false);
    }
    for (const e of ents) {
      if (e.flags & 4) continue;
      const team = e.flags & 1;
      const phase = ((e.x / 7) | 0) % 2;
      drawSoldier(e.x, e.y, e.aim, team, !!(e.flags & 2), false, phase, !!(e.flags & 16), !!(e.flags & 8));
      const info = roster.get(e.id);
      if (info && !info.bot) {
        ctx.font = '6px monospace';
        ctx.fillStyle = team === selfTeam ? '#cdd3a0' : '#d3a8a0';
        ctx.fillText(info.name, Math.round(e.x - info.name.length * 1.8), Math.round(e.y) - 28);
      }
      if (team === selfTeam && e.hp < 100) {
        ctx.fillStyle = '#0d0b08'; ctx.fillRect(e.x - 6, e.y - 26, 12, 2);
        ctx.fillStyle = '#7fae5d'; ctx.fillRect(e.x - 6, e.y - 26, Math.round(12 * e.hp / 100), 2);
      }
    }

    // себе
    if (predAlive) {
      drawSoldier(pred.x + smooth.x, pred.y + smooth.y, aimAngle, selfTeam,
        pred.crouch, false, ((pred.x / 7) | 0) % 2, selfHud.prot > 0, selfHud.reload > 0);
    } else if (net.joined && snaps.length > 0) {
      drawSoldier(pred.x, pred.y, 0, selfTeam, false, true, 0, false, false);
    }

    // гранати (локальна симуляція)
    for (let i = cGren.length - 1; i >= 0; i--) {
      const g = cGren[i];
      g.vy += 520 * dt;

      const nx = g.x + g.vx * dt;
      if (SH.groundAt(terrain, nx) < g.y - 3) {
        g.vx = -g.vx * 0.45;
      } else {
        g.x = SH.clamp(nx, 2, SH.W - 2);
      }

      g.y += g.vy * dt;
      const s = SH.groundAt(terrain, g.x);
      if (g.y >= s) {
        g.y = s;
        if (Math.abs(g.vy) > 30) g.vy = -g.vy * 0.38; else g.vy = 0;
        g.vx *= 0.86;
      }

      g.rot += dt * 9;
      g.fuse -= dt * SH.TICK;
      if (g.fuse < -20) { cGren.splice(i, 1); continue; }
      ctx.save();
      ctx.translate(Math.round(g.x), Math.round(g.y) - 2);
      ctx.rotate(g.rot);
      ctx.fillStyle = '#39402c';
      ctx.fillRect(-2, -3, 4, 6);
      ctx.fillStyle = '#1f1a14';
      ctx.fillRect(-1, -4, 2, 1);
      ctx.restore();
    }

    // снаряди, що падають
    for (let i = cShells.length - 1; i >= 0; i--) {
      const s = cShells[i];
      const T = SH.SHELL_FALL_TICKS / SH.TICK * 1000;
      const f = (now - s.t0) / T;
      if (f > 1.05) { cShells.splice(i, 1); continue; }
      const gy = SH.groundAt(terrain, s.x);
      const y = -30 + (gy + 30) * f * f;
      ctx.fillStyle = '#2b2620';
      ctx.fillRect(Math.round(s.x) - 1, Math.round(y), 3, 7);
      ctx.fillStyle = 'rgba(200,180,150,0.25)';
      ctx.fillRect(Math.round(s.x), Math.round(y) - 12, 1, 12);
    }

    // трасери
    for (let i = tracers.length - 1; i >= 0; i--) {
      const t = tracers[i];
      const age = (now - t.t0) / 1000;
      const d = age * SH.RIFLE_SPEED;
      if (d > t.dist + 24) { tracers.splice(i, 1); continue; }
      const dd = Math.min(d, t.dist);
      const hx = t.x + Math.cos(t.aim) * dd, hy = t.y + Math.sin(t.aim) * dd;
      const tail = Math.min(26, dd);
      ctx.strokeStyle = 'rgba(255,217,160,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx - Math.cos(t.aim) * tail, hy - Math.sin(t.aim) * tail);
      ctx.lineTo(hx, hy);
      ctx.stroke();
      if (d <= t.dist) { ctx.fillStyle = PAL.tracer; ctx.fillRect(Math.round(hx), Math.round(hy), 2, 1); }
    }

    // спалахи пострілів
    for (let i = flashes.length - 1; i >= 0; i--) {
      const f = flashes[i];
      if (now - f.t0 > 70) { flashes.splice(i, 1); continue; }
      ctx.save();
      ctx.translate(f.x, f.y);
      ctx.rotate(f.aim);
      ctx.fillStyle = PAL.flash;
      ctx.fillRect(0, -1, 6, 2);
      ctx.fillRect(2, -3, 2, 6);
      ctx.restore();
    }

    // вибухи
    for (let i = booms.length - 1; i >= 0; i--) {
      const b = booms[i];
      const f = (now - b.t0) / 260;
      if (f > 1) { booms.splice(i, 1); continue; }
      ctx.globalAlpha = 1 - f;
      ctx.fillStyle = PAL.flash;
      ctx.beginPath(); ctx.arc(b.x, b.y, b.r * 0.55 * f + 3, 0, 7); ctx.fill();
      ctx.strokeStyle = 'rgba(255,200,140,0.8)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(b.x, b.y, b.r * f, 0, 7); ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // частинки
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.life -= dt;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      p.vy += p.grav * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.y >= SH.groundAt(terrain, p.x)) { p.y = SH.groundAt(terrain, p.x); p.vx *= 0.6; p.vy = 0; }
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
    }
    // дим
    for (let i = smokes.length - 1; i >= 0; i--) {
      const s = smokes[i];
      s.life -= dt;
      if (s.life <= 0) { smokes.splice(i, 1); continue; }
      s.y += s.vy * dt; s.r += dt * 4;
      ctx.fillStyle = `rgba(70,62,55,${0.30 * Math.min(1, s.life / s.max)})`;
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 7); ctx.fill();
    }

    ctx.restore();

    // --- HUD ---
    drawHUD(now);

    // спалах болю
    if (hurtFlash > 0) {
      ctx.fillStyle = `rgba(160,30,20,${hurtFlash * 0.35})`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    fpsN++;
    if (now - fpsT > 500) { fps = Math.round(fpsN * 1000 / (now - fpsT)); fpsN = 0; fpsT = now; }
    requestAnimationFrame(frame);
  }

  function drawHUD(now) {
    if (!net.joined) return;
    const W = canvas.width;
    ctx.font = '12px "Courier New", monospace';
    ctx.textBaseline = 'top';

    // рахунок
    const cx = W / 2;
    ctx.fillStyle = 'rgba(13,11,8,0.75)';
    ctx.fillRect(cx - 170, 8, 340, 24);
    ctx.fillStyle = PAL.teams[0].ui;
    ctx.textAlign = 'right';
    ctx.fillText(`АНТАНТА ${scores[0]}`, cx - 14, 14);
    ctx.fillStyle = PAL.teams[1].ui;
    ctx.textAlign = 'left';
    ctx.fillText(`${scores[1]} ЦЕНТРАЛЬНІ`, cx + 14, 14);
    ctx.fillStyle = '#6e6450';
    ctx.textAlign = 'center';
    ctx.fillText('/', cx, 14);

    // точки
    for (let i = 0; i < capturePoints.length; i++) {
      const st = pointState[i] || { owner: 2, prog: 0 };
      const x = cx - 42 + i * 42;
      const col = st.owner === 2 ? '#56503f' : PAL.teams[st.owner].ui;
      ctx.fillStyle = col;
      ctx.fillRect(x - 9, 38, 18, 16);
      ctx.fillStyle = '#0d0b08';
      ctx.fillText(capturePoints[i].name, x, 41);
      ctx.fillStyle = '#0d0b08';
      ctx.fillRect(x - 9, 55, 18, 3);
      if (st.prog !== 0) {
        ctx.fillStyle = st.prog > 0 ? PAL.teams[0].ui : PAL.teams[1].ui;
        ctx.fillRect(x - 9, 55, Math.round(Math.abs(st.prog) / 100 * 18), 3);
      }
    }

    // мінімапа
    const mw = Math.min(380, W - 40), mh = 22, mx = cx - mw / 2, my = 64;
    ctx.fillStyle = 'rgba(13,11,8,0.7)';
    ctx.fillRect(mx, my, mw, mh);
    ctx.strokeStyle = '#3a3328';
    ctx.strokeRect(mx + 0.5, my + 0.5, mw - 1, mh - 1);
    for (let i = 0; i < capturePoints.length; i++) {
      const st = pointState[i] || { owner: 2 };
      const x = mx + capturePoints[i].x / SH.W * mw;
      ctx.fillStyle = st.owner === 2 ? '#56503f' : PAL.teams[st.owner].ui;
      ctx.fillRect(x - 2, my + 3, 4, mh - 6);
    }
    const s = snaps[snaps.length - 1];
    if (s) {
      for (const [id, e] of s.ents) {
        if (e.flags & 4) continue;
        ctx.fillStyle = (e.flags & 1) === selfTeam ? '#9fd17c' : '#d1665b';
        ctx.fillRect(mx + e.x / SH.W * mw - 1, my + mh / 2 - 1, 2, 2);
      }
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(mx + (pred.x / SH.W) * mw - 1, my + mh / 2 - 2, 3, 4);

    // здоров'я
    ctx.textAlign = 'left';
    const hp = selfHud.hp;
    ctx.fillStyle = 'rgba(13,11,8,0.75)';
    ctx.fillRect(14, canvas.height - 56, 190, 42);
    ctx.fillStyle = '#0d0b08';
    ctx.fillRect(22, canvas.height - 46, 140, 12);
    ctx.fillStyle = hp > 40 ? '#7fae5d' : PAL.alert;
    ctx.fillRect(22, canvas.height - 46, Math.round(140 * Math.max(0, hp) / 100), 12);
    ctx.fillStyle = PAL.skyHor;
    ctx.fillText(String(Math.max(0, hp)), 168, canvas.height - 45);
    ctx.fillStyle = '#6e6450';
    ctx.font = '10px monospace';
    ctx.fillText(`ping ${net.ping}  fps ${fps}  бійців ${counts.humans}+${counts.bots}`, 22, canvas.height - 28);
    ctx.font = '12px "Courier New", monospace';

    // набої
    const ax = W - 160;
    ctx.fillStyle = 'rgba(13,11,8,0.75)';
    ctx.fillRect(ax - 8, canvas.height - 56, 154, 42);
    for (let i = 0; i < SH.CLIP; i++) {
      ctx.fillStyle = i < selfHud.ammo ? PAL.tracer : '#3a3328';
      ctx.fillRect(ax + i * 13, canvas.height - 46, 6, 14);
      ctx.fillStyle = i < selfHud.ammo ? '#a8865c' : '#2c2720';
      ctx.fillRect(ax + i * 13, canvas.height - 39, 6, 7);
    }
    if (selfHud.reload > 0) {
      ctx.fillStyle = '#0d0b08';
      ctx.fillRect(ax, canvas.height - 28, 80, 5);
      ctx.fillStyle = PAL.skyHor;
      ctx.fillRect(ax, canvas.height - 28, Math.round(80 * (1 - selfHud.reload / SH.RELOAD_TICKS)), 5);
    }
    // граната
    const gx = ax + 110;
    ctx.fillStyle = selfHud.gren === 0 ? '#39402c' : '#2c2720';
    ctx.fillRect(gx, canvas.height - 47, 8, 12);
    ctx.fillRect(gx + 2, canvas.height - 50, 4, 3);
    if (selfHud.gren > 0) {
      ctx.fillStyle = 'rgba(13,11,8,0.7)';
      ctx.fillRect(gx, canvas.height - 47, 8, Math.round(12 * selfHud.gren / SH.GREN_CD));
    }
    ctx.textAlign = 'left';
  }

  /* ---------------- Таблиця бійців ---------------- */
  function renderBoard() {
    const rows = [...roster.entries()]
      .sort((a, b) => b[1].kills - a[1].kills)
      .slice(0, 22);
    $('boardBody').innerHTML = rows.map(([id, p]) =>
      `<tr class="${id === selfId ? 'me' : ''}">
        <td>${esc(p.name)}${p.bot ? ' <span style="color:#564f3e">(бот)</span>' : ''}</td>
        <td style="color:${PAL.teams[p.team].ui}">${PAL.teams[p.team].name}</td>
        <td>${p.kills}</td><td>${p.deaths}</td>
      </tr>`).join('');
  }
  setInterval(() => { if (boardEl.style.display === 'block') renderBoard(); }, 1000);

  /* ---------------- Старт ---------------- */
  const nameInput = $('name');
  nameInput.value = localStorage.getItem('okopy_name') || '';
  function start() {
    if (net.ws && net.ws.readyState < 2) return; // вже з'єднуємось / у грі
    const name = nameInput.value.trim() || 'Боєць';
    localStorage.setItem('okopy_name', name);
    initAudio();
    if (AC && AC.state === 'suspended') AC.resume();
    connect(name);
  }
  $('play').addEventListener('click', start);
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });

  requestAnimationFrame(frame);
})();
