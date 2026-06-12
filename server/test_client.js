/* Тестовий клієнт: перевіряє протокол без браузера */
'use strict';
const WebSocket = require('ws');
const SH = require('../shared/shared.js');

const ws = new WebSocket('ws://localhost:8080');
ws.binaryType = 'arraybuffer';

let myId = 0, seq = 0, snapCount = 0, patchCount = 0;
let firstSelf = null, lastSelf = null, lastAck = 0;
let sawShot = 0, sawExpl = 0, sawDeath = 0, entMin = 1e9, entMax = 0;
let botMoved = false;
const botPos = new Map();

ws.on('open', () => ws.send(JSON.stringify({ t: 'join', name: 'Тестер' })));

ws.on('message', (data, isBinary) => {
  if (!isBinary) {
    const m = JSON.parse(data.toString());
    if (m.t === 'welcome') {
      myId = m.id;
      console.log(`welcome: id=${m.id} team=${m.team} terrain=${m.terrain.length} decor=${m.decor.length} points=${m.points.length}`);
      // надсилаємо ввід 30 Гц: біжимо вправо, інколи стріляємо
      setInterval(() => {
        seq = (seq + 1) & 0xffff;
        const b = Buffer.alloc(5);
        b.writeUInt8(0x11, 0);
        b.writeUInt16LE(seq, 1);
        b.writeUInt8(SH.BTN.R | (seq % 60 === 0 ? SH.BTN.FIRE : 0), 3);
        b.writeUInt8(0, 4);
        ws.send(b);
      }, 33);
    }
    return;
  }
  const v = new DataView(data);
  const type = v.getUint8(0);
  if (type === 0x04) { patchCount++; return; }
  if (type !== 0x02) return;
  snapCount++;
  let o = 1;
  o += 4; // tick
  lastAck = v.getUint16(o, true); o += 2;
  const sx = v.getUint16(o, true); o += 2;
  const sy = v.getUint16(o, true); o += 2;
  o += 4; // vx, vy
  const hp = v.getUint8(o); o += 6; // hp ammo reload gren respawn prot
  if (!firstSelf) firstSelf = { x: sx, y: sy };
  lastSelf = { x: sx, y: sy, hp };
  const n = v.getUint16(o, true); o += 2;
  entMin = Math.min(entMin, n); entMax = Math.max(entMax, n);
  for (let i = 0; i < n; i++) {
    const id = v.getUint16(o, true); o += 2;
    const x = v.getUint16(o, true); o += 2;
    o += 2 + 1 + 1 + 1; // y aim flags hp
    if (id !== myId) {
      const prev = botPos.get(id);
      if (prev !== undefined && Math.abs(prev - x) > 1) botMoved = true;
      botPos.set(id, x);
    }
  }
  const evN = v.getUint8(o); o += 1;
  for (let i = 0; i < evN; i++) {
    const t = v.getUint8(o); o += 1;
    if (t === 1) { sawShot++; o += 7; }
    else if (t === 2) { sawExpl++; o += 6; }
    else if (t === 3) { sawDeath++; o += 4; }
    else if (t === 4) o += 2;
    else if (t === 5) o += 2;
    else if (t === 6) o += 11;
    else if (t === 7) o += 4;
    else { console.log('НЕВІДОМА ПОДІЯ', t); process.exit(1); }
  }
  const pN = v.getUint8(o); o += 1 + pN * 2;
  o += 4; // рахунок
  const humans = v.getUint8(o); o += 1;
  const bots = v.getUint8(o); o += 1;
  if (o !== data.byteLength) {
    console.log(`ПОМИЛКА ДОВЖИНИ: розібрано ${o}, у пакеті ${data.byteLength}`);
    process.exit(1);
  }
  if (snapCount === 1) console.log(`перший снапшот: сутностей=${n} людей=${humans} ботів=${bots} байтів=${data.byteLength}`);
});

setTimeout(() => {
  console.log('---- ПІДСУМОК ----');
  console.log(`снапшотів=${snapCount} (очік. ~150 за 10с при 15 Гц)`);
  console.log(`ack останнього вводу=${lastAck} (надіслано seq=${seq})`);
  console.log(`я: старт x=${firstSelf.x} фініш x=${lastSelf.x} (рух вправо: ${lastSelf.x > firstSelf.x ? 'ТАК' : 'НІ'})`);
  console.log(`сутностей у AOI: min=${entMin} max=${entMax}`);
  console.log(`боти рухаються: ${botMoved ? 'ТАК' : 'НІ'}`);
  console.log(`подій: пострілів=${sawShot} вибухів=${sawExpl} смертей=${sawDeath} латок_рельєфу=${patchCount}`);
  const ok = snapCount > 100 && lastSelf.x > firstSelf.x && botMoved && sawShot > 0 && lastAck > 0;
  console.log(ok ? '=== ТЕСТ ПРОЙДЕНО ===' : '=== ТЕСТ ПРОВАЛЕНО ===');
  process.exit(ok ? 0 : 1);
}, 10500);
