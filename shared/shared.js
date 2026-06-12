/* ============================================================
   ОКОПИ 1916 — спільне ядро (сервер + клієнт)
   Один і той самий код фізики виконується на сервері (авторитетно)
   і на клієнті (передбачення власного гравця). Це обов'язкова умова
   для коректної reconciliation при 100-200 гравцях.
   ============================================================ */
(function (EX) {
  'use strict';

  // --- Світ ---
  EX.TICK = 30;                 // тіків симуляції за секунду
  EX.DT = 1 / 30;
  EX.SNAP_EVERY = 2;            // снапшот кожні 2 тіки => 15 Гц
  EX.TILE = 8;                  // ширина колонки рельєфу, px
  EX.COLS = 512;
  EX.W = EX.COLS * EX.TILE;     // 4096 px
  EX.H = 768;

  // --- Гравець ---
  EX.PLAYER_W = 10;
  EX.PLAYER_H = 20;
  EX.CROUCH_H = 13;
  EX.MOVE = 96;                 // px/с
  EX.CROUCH_MOVE = 44;
  EX.GRAV = 640;
  EX.JUMP = 290;                // вистачає, щоб вилізти з окопу (глибина ~44px)
  EX.STEP_UP = 9;               // авто-крок на нерівностях
  EX.MAX_FALL = 900;
  EX.MAX_HP = 100;

  // --- Зброя: гвинтівка з поздовжньо-ковзним затвором ---
  EX.RIFLE_DMG = 62;
  EX.RIFLE_SPEED = 980;         // px/с
  EX.RIFLE_DROP = 130;          // легке падіння кулі
  EX.RIFLE_COOLDOWN = 38;       // тіків (~1.27 c, затвор)
  EX.CLIP = 5;
  EX.RELOAD_TICKS = 78;         // ~2.6 c (обойма)
  EX.BULLET_LIFE = 40;          // тіків

  // --- Граната ---
  EX.GREN_CD = 160;             // тіків між кидками
  EX.GREN_FUSE = 72;            // ~2.4 c
  EX.GREN_R = 54;
  EX.GREN_DMG = 95;
  EX.GREN_THROW = 330;

  // --- Артилерія ---
  EX.SHELL_R = 80;
  EX.SHELL_DMG = 120;
  EX.SHELL_FALL_TICKS = 54;     // 1.8 c від свистка до вибуху

  EX.RESPAWN_TICKS = 120;       // 4 c
  EX.SPAWN_PROT_TICKS = 75;     // 2.5 c невразливості

  // --- Кнопки (бітова маска у вхідному пакеті) ---
  EX.BTN = { L: 1, R: 2, JUMP: 4, CROUCH: 8, FIRE: 16, GREN: 32, RELOAD: 64 };

  // --- Точки захоплення ---
  EX.POINTS = [
    { x: Math.round(EX.W * 0.32), r: 95, name: 'А' },
    { x: Math.round(EX.W * 0.50), r: 95, name: 'Б' },
    { x: Math.round(EX.W * 0.68), r: 95, name: 'В' }
  ];
  EX.WIN_SCORE = 750;
  EX.KILL_SCORE = 4;

  // --- Рельєф: terr[col] = Y поверхні (менше = вище) ---
  EX.groundAt = function (terr, x) {
    var c = (x / EX.TILE) | 0;
    if (c < 0) c = 0; else if (c >= EX.COLS) c = EX.COLS - 1;
    return terr[c];
  };

  // поверхня під ногами з урахуванням ширини гравця
  EX.surfaceUnder = function (terr, x) {
    var h = EX.PLAYER_W / 2 - 1;
    var a = EX.groundAt(terr, x - h);
    var b = EX.groundAt(terr, x + h);
    return a < b ? a : b;
  };

  /* Крок фізики гравця. p: {x,y,vx,vy,grounded,crouch,dead}
     y — рівень НІГ. input: {buttons}. Детермінований і однаковий
     на сервері та клієнті. */
  EX.stepPlayer = function (p, buttons, terr) {
    if (p.dead) return;
    var DT = EX.DT;
    var crouch = !!(buttons & EX.BTN.CROUCH) && p.grounded;
    p.crouch = crouch;

    var dir = 0;
    if (buttons & EX.BTN.L) dir -= 1;
    if (buttons & EX.BTN.R) dir += 1;
    p.vx = dir * (crouch ? EX.CROUCH_MOVE : EX.MOVE);

    if ((buttons & EX.BTN.JUMP) && p.grounded && !crouch) {
      p.vy = -EX.JUMP;
      p.grounded = false;
    }
    p.vy += EX.GRAV * DT;
    if (p.vy > EX.MAX_FALL) p.vy = EX.MAX_FALL;

    // Горизонталь: стіни та авто-крок
    var nx = p.x + p.vx * DT;
    var half = EX.PLAYER_W / 2;
    if (nx < half) nx = half;
    if (nx > EX.W - half) nx = EX.W - half;
    var ahead = EX.surfaceUnder(terr, nx);
    var rise = p.y - ahead; // >0: попереду земля вище за ноги
    if (p.grounded) {
      if (rise > EX.STEP_UP) {
        nx = p.x;             // стіна (стінка окопу) — потрібен стрибок
      } else if (rise > 0) {
        p.y = ahead;          // авто-крок угору
      }
    } else if (rise > 2) {
      nx = p.x;               // у польоті впираємось у стінку, поки не перелетіли край
    }
    p.x = nx;

    // Вертикаль
    var ny = p.y + p.vy * DT;
    var surf = EX.surfaceUnder(terr, p.x);
    if (ny >= surf) {
      ny = surf; p.vy = 0; p.grounded = true;
    } else {
      p.grounded = false;
    }
    p.y = ny;
  };

  // Кут прицілу: u8 <-> радіани (повне коло / 256)
  EX.packAim = function (rad) {
    var a = rad % (Math.PI * 2);
    if (a < 0) a += Math.PI * 2;
    return Math.round(a / (Math.PI * 2) * 255) & 255;
  };
  EX.unpackAim = function (b) { return b / 255 * Math.PI * 2; };

  EX.clamp = function (v, a, b) { return v < a ? a : (v > b ? b : v); };

  // Перевірка прямої видимості над рельєфом (для ботів)
  EX.lineOfSight = function (terr, x0, y0, x1, y1) {
    var dx = x1 - x0, dy = y1 - y0;
    var dist = Math.sqrt(dx * dx + dy * dy);
    var steps = Math.max(2, (dist / 14) | 0);
    for (var i = 1; i < steps; i++) {
      var t = i / steps;
      var sx = x0 + dx * t, sy = y0 + dy * t;
      if (sy >= EX.groundAt(terr, sx)) return false;
    }
    return true;
  };
})(typeof module !== 'undefined' && module.exports ? module.exports : (window.SH = {}));
