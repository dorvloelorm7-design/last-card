'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_ROOMS = 500;
const MAX_PLAYERS = 15;
const TRACKS = 7;
const THEMES = 10; // table themes; clients know the names // number of background songs; clients know the names
const COLORS = ['R', 'Y', 'G', 'B'];
const CN = { R: 'Red', Y: 'Yellow', G: 'Green', B: 'Blue' };
const BOT_NAMES = ['Robo', 'Zippy', 'Nova', 'Pixel', 'Turbo', 'Echo', 'Blaze', 'Comet', 'Dash', 'Ember', 'Fuzz', 'Glitch', 'Jolt', 'Kiko', 'Luna'];
const rooms = new Map();

/* ---------------- rules helpers ---------------- */
function makeDeck(copies, custom) {
  const d = []; let id = 0;
  for (let k = 0; k < (copies || 1); k++) {
  for (const c of COLORS) {
    d.push({ id: id++, c, v: '0' });
    for (let n = 1; n <= 9; n++) for (let k = 0; k < 2; k++) d.push({ id: id++, c, v: String(n) });
    for (const v of ['S', 'R', 'D']) for (let k = 0; k < 2; k++) d.push({ id: id++, c, v });
  }
  for (let j = 0; j < 4; j++) { d.push({ id: id++, c: 'W', v: 'W' }); d.push({ id: id++, c: 'W', v: 'F' }); }
  if (custom) { for (const c of COLORS) { d.push({ id: id++, c, v: 'K' }); d.push({ id: id++, c, v: 'K' }); } d.push({ id: id++, c: 'W', v: 'Q' }); d.push({ id: id++, c: 'W', v: 'Q' }); }
  }
  return d;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function fits(card, hand, top, color, drawn, pend, bluffOk) {
  if (pend) return card.v === pend.v; // stacking: only the same penalty card may answer
  if (drawn != null && card.id !== drawn) return false;
  if (card.c === 'W') return card.v === 'W' || card.v === 'Q' || !!bluffOk || !hand.some(x => x.c === color);
  return card.c === color || card.v === top.v;
}
const rid = n => crypto.randomBytes(n).toString('hex');
const cleanChat = s => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
const cleanAv = a => (a && Number.isInteger(a.f) && Number.isInteger(a.c) && a.f >= 0 && a.f < 8 && a.c >= 0 && a.c < 8) ? { f: a.f, c: a.c } : null;
const cardPts = c => c.c === 'W' ? 50 : /^\d$/.test(c.v) ? +c.v : 20;
const cleanName = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 14);

/* ---------------- room ---------------- */
class Room {
  constructor(code) {
    this.code = code; this.players = []; this.phase = 'lobby'; this.hostId = null;
    this.deck = []; this.discard = []; this.cur = 0; this.dir = 1; this.color = null;
    this.drawn = null; this.vuln = null; this.winner = null; this.log = [];
    this.botT = null; this.dieT = null; this.touched = Date.now(); this.track = 0; this.theme = 0;
    this.rules = { stack: false, jump: false, swap: false, score: false, goal: 200, timer: 0, teams: false, custom: false, challenge: false, drawUntil: false, force: false, bots: 1 };
    this.specs = []; this.callUrl = '';
    this.chal = null; this.winCard = null; this.pw = ''; this.practice = false; this.pend = null; this.tT = null; this.tKey = ''; this.tEnd = 0; this.roundPts = 0; this.matchWin = null;
  }
  glog(s) { this.log.push(s); this.logN = (this.logN || 0) + 1; if (this.log.length > 30) this.log.shift(); }
  humans() { return this.players.filter(p => !p.bot); }
  everyone() { return this.players.concat(this.specs); }
  promoteSpecs() { while (this.specs.length && this.players.length < MAX_PLAYERS) { const s = this.specs.shift(); s.spec = false; s.hand = []; s.score = 0; this.players.push(s); } }
  connected() { return this.players.filter(p => !p.bot && p.ws); }
  addPlayer(name, sec, ws, av) {
    const p = { id: rid(4), sec, name, bot: false, hand: [], uno: false, ws, dropT: null, score: 0, av: av || null };
    this.players.push(p); if (!this.hostId) this.hostId = p.id; return p;
  }
  ensureHost() {
    const h = this.players.find(p => p.id === this.hostId && !p.bot);
    if (h && (h.ws || !this.connected().length)) return;
    const n = this.connected()[0] || this.humans()[0];
    this.hostId = n ? n.id : null;
  }
  removePlayer(p) {
    clearTimeout(p.dropT);
    const si = this.specs.indexOf(p); if (si >= 0) { this.specs.splice(si, 1); this.afterChange(); return; }
    const i = this.players.indexOf(p); if (i < 0) return;
    if (this.phase === 'lobby') this.players.splice(i, 1);
    else { p.bot = true; p.ws = null; if (!/\(bot\)$/.test(p.name)) p.name += ' (bot)'; }
    this.ensureHost(); this.afterChange();
  }
  afterChange() {
    if (!this.connected().length) {
      clearTimeout(this.botT); clearTimeout(this.tT);
      clearTimeout(this.dieT);
      this.dieT = setTimeout(() => this.destroy(), 3 * 60 * 1000);
      return;
    }
    clearTimeout(this.dieT);
    this.broadcast(); this.scheduleBot();
  }
  destroy() {
    clearTimeout(this.botT); clearTimeout(this.dieT); clearTimeout(this.tT);
    this.everyone().forEach(p => { clearTimeout(p.dropT); if (p.ws) { try { p.ws.send(JSON.stringify({ t: 'closed' })); } catch (e) {} p.ws.room = null; p.ws.p = null; } });
    rooms.delete(this.code);
  }
  view(p) {
    return {
      you: p.id, hist: this.log.slice(), logN: this.logN || 0, specs: p.id === this.hostId ? this.specs.map(q => ({ id: q.id, name: q.name })) : undefined, chal: this.chal ? { by: this.chal.by } : null, winCard: this.winCard, locked: !!this.pw, pw: p.id === this.hostId ? this.pw : undefined, practice: this.practice, spec: !!p.spec, specN: this.specs.length, callUrl: this.callUrl, phase: this.phase, code: this.code, host: this.hostId, track: this.track, theme: this.theme, rules: this.rules, pend: this.pend, roundPts: this.roundPts, matchWin: this.matchWin,
      tleft: this.rules.timer && this.tEnd && this.phase === 'play' ? Math.max(0, this.tEnd - Date.now()) : null,
      players: this.players.map(q => ({ id: q.id, name: q.name, bot: q.bot, n: q.hand.length, uno: q.uno, away: !q.bot && !q.ws, score: q.score || 0, av: q.av || null, ready: q.bot || !!q.ready, again: !!q.again,
        team: this.rules.teams && this.players.length >= 4 && this.players.length % 2 === 0 ? this.players.indexOf(q) % (this.players.length / 2) : null })),
      top: this.discard[this.discard.length - 1] || null, color: this.color, cur: this.cur, dir: this.dir,
      deckN: this.deck.length, log: this.log.slice(-5), winner: this.winner, vuln: this.vuln,
      drawn: this.cur < this.players.length && this.players[this.cur] === p ? this.drawn : null,
      hand: p.spec ? [] : p.hand
    };
  }
  broadcast() {
    this.touched = Date.now();
    for (const p of this.everyone()) if (p.ws && p.ws.readyState === 1) {
      try { p.ws.send(JSON.stringify({ t: 'state', v: this.view(p) })); } catch (e) {}
    }
  }
  toLobby() {
    this.phase = 'lobby'; this.players.forEach(q => { q.hand = []; q.ready = false; q.again = false; if (this.matchWin) q.score = 0; });
    this.matchWin = null; this.pend = null; this.chal = null; this.winCard = null; this.log = []; this.promoteSpecs(); this.afterChange();
  }
  canStart() {
    const n = this.players.length;
    if (n < 2) return 'Need at least 2 players.';
    if (this.rules.teams && (n < 4 || n % 2)) return 'Teams need 4, 6, 8... players (an even number, at least 4).';
    return '';
  }
  start() {
    const ps = this.players; if (this.canStart()) return;
    this.deck = shuffle(makeDeck(ps.length > 6 ? 2 : 1, this.rules.custom)); // 7+ players play with two decks
    ps.forEach(p => { p.hand = []; p.uno = false; p.ready = false; p.again = false; });
    this.pend = null; this.chal = null; this.winCard = null; this.tKey = ''; this.tEnd = 0; this.roundPts = 0;
    for (let i = 0; i < 7; i++) ps.forEach(p => p.hand.push(this.deck.pop()));
    const i = this.deck.findIndex(x => /^\d$/.test(x.v));
    const c = this.deck.splice(i, 1)[0];
    this.discard = [c]; this.color = c.c; this.cur = crypto.randomInt(ps.length); this.dir = 1;
    this.drawn = null; this.vuln = null; this.winner = null; this.phase = 'play'; this.log = [];
    this.glog('Game started. ' + ps[this.cur].name + ' goes first.');
    this.afterChange();
  }
  drawCards(p, n) {
    let last = null;
    for (let i = 0; i < n; i++) {
      if (!this.deck.length) { const top = this.discard.pop(); this.deck = shuffle(this.discard); this.discard = [top]; }
      if (!this.deck.length) break;
      last = this.deck.pop(); p.hand.push(last);
    }
    p.uno = false; return last;
  }
  nextIdx(from, steps) { const n = this.players.length; return (((from + this.dir * steps) % n) + n) % n; }
  canPlay(card, p, strict) {
    if (this.chal && !this.rules.stack) return false; // must challenge or accept the Wild Draw Four first
    return fits(card, p.hand, this.discard[this.discard.length - 1], this.color, this.drawn, this.pend, this.rules.challenge && !strict);
  }
  act(p, a) {
    if (this.phase !== 'play' || !a || typeof a !== 'object') return;
    const pi = this.players.indexOf(p); if (pi < 0) return;
    if (a.k === 'uno') {
      if (p.hand.length <= 2) { p.uno = true; if (this.vuln === p.id) this.vuln = null; this.glog(p.name + ' calls UNO!'); }
    } else if (a.k === 'catch') {
      const v = this.players.find(x => x.id === this.vuln);
      if (v && v !== p) { this.drawCards(v, 2); this.glog(p.name + ' caught ' + v.name + ' without calling UNO! +2 cards.'); this.vuln = null; }
      else return;
    } else if (a.k === 'play' && pi !== this.cur && this.rules.jump && !this.pend && !this.chal) {
      const top = this.discard[this.discard.length - 1], card = p.hand.find(c => c.id === a.id);
      if (!card || card.c === 'W' || card.c !== top.c || card.v !== top.v) return;
      this.cur = pi; this.drawn = null; this.glog(p.name + ' jumps in!');
      return this.act(p, a);
    } else if (pi === this.cur) {
      if (a.k === 'play') {
        const card = p.hand.find(c => c.id === a.id);
        if (!card || !this.canPlay(card, p)) return;
        if (card.c === 'W' && !COLORS.includes(a.color)) return;
        let tgt = null;
        if (this.rules.swap && card.v === '7' && this.players.length > 1) {
          tgt = this.players.find(q => q.id === a.target && q !== p);
          if (!tgt) return;
        }
        p.hand = p.hand.filter(c => c.id !== card.id); this.discard.push(card);
        const bluff = card.v === 'F' && p.hand.some(x => x.c === this.color), underPend = !!this.pend;
        this.chal = null; this.winCard = card.v;
        this.color = card.c === 'W' ? a.color : card.c; this.drawn = null; this.vuln = null;
        const nm = { S: 'Skip', R: 'Reverse', D: 'Draw Two', W: 'Wild', F: 'Wild Draw Four', K: 'Double Skip', Q: 'Hand Shuffle' }[card.v] || card.v;
        this.glog(p.name + ' played ' + (card.c === 'W' ? '' : CN[card.c] + ' ') + nm + (card.c === 'W' ? ' (' + CN[a.color] + ')' : '') + '.');
        if (p.hand.length === 0) {
          this.phase = 'over'; this.winner = p.id; this.pend = null; this.glog(p.name + ' wins!');
          this.roundPts = this.players.reduce((s, q) => s + q.hand.reduce((t, c) => t + cardPts(c), 0), 0);
          if (this.rules.score) {
            const tv = this.view(p), team = this.players.filter(q => tv.players.find(x => x.id === q.id).team !== null && tv.players.find(x => x.id === q.id).team === tv.players.find(x => x.id === p.id).team);
            const winners = team.length ? team : [p];
            winners.forEach(q => { q.score += this.roundPts; });
            this.glog(winners.map(q => q.name).join(' & ') + ' score' + (winners.length > 1 ? '' : 's') + ' ' + this.roundPts + ' points.');
            const m = winners.find(q => q.score >= this.rules.goal); if (m) { this.matchWin = m.id; this.glog(winners.map(q => q.name).join(' & ') + ' win the match!'); }
          }
          this.afterChange(); return;
        }
        if (this.rules.swap && card.v === '7' && tgt) {
          [p.hand, tgt.hand] = [tgt.hand, p.hand]; p.uno = false; tgt.uno = false; this.vuln = null;
          this.glog(p.name + ' swapped hands with ' + tgt.name + '!');
        } else if (this.rules.swap && card.v === '0') {
          const hs = this.players.map(q => q.hand);
          this.players.forEach((q, i) => { q.hand = hs[this.nextIdx(i, -1)]; q.uno = false; }); this.vuln = null;
          this.glog('Everyone passes their hand along!');
        }
        if (p.hand.length === 1 && !p.uno) this.vuln = p.id;
        let step = 1;
        if (card.v === 'R') { if (this.players.length === 2) step = 2; else this.dir *= -1; }
        else if (card.v === 'S') step = 2;
        else if (card.v === 'K') { step = this.players.length <= 2 ? 2 : 3; this.glog('Two players miss their turn!'); }
        else if (card.v === 'Q') {
          const sizes = this.players.map(q => q.hand.length), pool = shuffle(this.players.flatMap(q => q.hand));
          this.players.forEach((q, i) => { q.hand = pool.splice(0, sizes[i]); q.uno = false; }); this.vuln = null;
          this.glog('Hands shuffled! Everyone keeps the same number of cards.');
        }
        else if ((card.v === 'D' || card.v === 'F') && this.rules.stack) {
          const k = card.v === 'D' ? 2 : 4;
          this.pend = { v: card.v, n: (this.pend ? this.pend.n : 0) + k };
          this.glog('Penalty stack: ' + this.pend.n + ' cards!'); step = 1;
          if (card.v === 'F' && this.rules.challenge && !underPend) { this.chal = { by: p.id, bluff }; this.glog(this.players[this.nextIdx(this.cur, 1)].name + ' may challenge the Wild Draw Four.'); }
        }
        else if (card.v === 'F' && this.rules.challenge) {
          this.chal = { by: p.id, bluff }; step = 1; this.glog(this.players[this.nextIdx(this.cur, 1)].name + ' may challenge the Wild Draw Four.');
        }
        else if (card.v === 'D' || card.v === 'F') {
          const vic = this.players[this.nextIdx(this.cur, 1)];
          const k = card.v === 'D' ? 2 : 4; this.drawCards(vic, k); this.glog(vic.name + ' draws ' + k + '.'); step = 2;
        }
        this.cur = this.nextIdx(this.cur, step);
      } else if (a.k === 'challenge') {
        const ch = this.chal, by = ch && this.players.find(q => q.id === ch.by);
        if (!ch || !by || by === p) return;
        const n = this.pend ? this.pend.n : 4;
        if (ch.bluff) { this.drawCards(by, 4); this.glog(p.name + ' challenged ' + by.name + "'s Wild Draw Four. It was a bluff! " + by.name + ' draws 4.'); }
        else { this.drawCards(p, n + 2); this.glog(p.name + ' challenged ' + by.name + "'s Wild Draw Four and was wrong! " + p.name + ' draws ' + (n + 2) + '.'); this.cur = this.nextIdx(this.cur, 1); }
        this.pend = null; this.chal = null; this.vuln = null; this.drawn = null;
      } else if (a.k === 'draw') {
        if (this.pend) {
          this.drawCards(p, this.pend.n); this.glog(p.name + ' draws ' + this.pend.n + '.'); this.pend = null; this.chal = null; this.vuln = null;
          this.cur = this.nextIdx(this.cur, 1);
        } else if (this.chal) {
          this.drawCards(p, 4); this.glog(p.name + ' accepts and draws 4.'); this.chal = null; this.vuln = null;
          this.cur = this.nextIdx(this.cur, 1);
        } else {
        if (this.drawn != null) return;
        if (this.rules.force && p.hand.some(c => this.canPlay(c, p))) return; // house rule: you must play when you can
        this.vuln = null;
        let c = this.drawCards(p, 1), got = 1;
        if (this.rules.drawUntil) while (c && !this.canPlay(c, p) && got < 40) { c = this.drawCards(p, 1); got++; }
        if (c && this.canPlay(c, p)) { this.drawn = c.id; this.glog(p.name + ' drew ' + (got > 1 ? got + ' cards.' : 'a card.')); }
        else { this.glog(p.name + ' drew ' + (got > 1 ? got + ' cards' : 'a card') + ' and passed.'); this.cur = this.nextIdx(this.cur, 1); }
        }
      } else if (a.k === 'pass') {
        if (this.drawn == null) return;
        this.drawn = null; this.glog(p.name + ' passed.'); this.cur = this.nextIdx(this.cur, 1);
      } else return;
    } else return;
    this.afterChange();
  }
  scheduleBot() {
    clearTimeout(this.botT);
    if (this.phase !== 'play') { clearTimeout(this.tT); this.tKey = ''; this.tEnd = 0; return; }
    const p = this.players[this.cur]; if (!p) return;
    const away = !p.bot && !p.ws;
    if (!p.bot && !away) {
      if (this.rules.timer) {
        const key = this.cur + ':' + this.drawn + ':' + (this.pend ? this.pend.n : 0) + ':' + this.discard.length;
        if (key !== this.tKey) {
          clearTimeout(this.tT); this.tKey = key; this.tEnd = Date.now() + this.rules.timer * 1000;
          this.tT = setTimeout(() => this.botMove(true), this.rules.timer * 1000);
          this.broadcast(); // so everyone sees the fresh countdown
        }
      }
      return;
    }
    clearTimeout(this.tT); this.tKey = ''; this.tEnd = 0;
    const base = this.rules.bots === 2 ? 700 : this.rules.bots === 0 ? 1500 : 1100;
    this.botT = setTimeout(() => this.botMove(), process.env.LC_FAST ? 25 : away ? 5000 : base + Math.random() * 700);
  }
  botMove(force) {
    if (this.phase !== 'play') return;
    const p = this.players[this.cur]; if (!p || (!p.bot && p.ws && !force)) return;
    if (force && !p.bot && p.ws) { this.glog(p.name + ' ran out of time.'); this.tKey = ''; }
    const lvl = (force && !p.bot) ? 1 : (this.rules.bots == null ? 1 : this.rules.bots);
    if (this.vuln && !force) {
      const v = this.players.find(x => x.id === this.vuln);
      if (v && !v.bot && v.ws && Math.random() < (lvl === 2 ? 0.8 : lvl === 0 ? 0.15 : 0.4)) { this.act(p, { k: 'catch' }); return; }
    }
    if (this.chal && this.chal.by !== p.id && !(this.pend && p.hand.some(c => this.canPlay(c, p, true)))) {
      const ch = !force && Math.random() < (lvl === 2 ? 0.4 : lvl === 1 ? 0.2 : 0.05);
      this.act(p, { k: ch ? 'challenge' : 'draw' }); return;
    }
    const ok = p.hand.filter(c => this.canPlay(c, p, true));
    if (!ok.length) { this.act(p, { k: this.drawn == null ? 'draw' : 'pass' }); return; }
    const nxt = this.players[this.nextIdx(this.cur, 1)];
    let pool;
    if (lvl === 0) pool = ok;
    else if (lvl === 2) {
      const att = nxt && nxt.hand.length <= 3;
      const rank = c => (att && ['D', 'S', 'K', 'F'].includes(c.v)) ? 0 : c.c !== 'W' ? 1 : c.v === 'W' ? 2 : 3;
      const best = Math.min(...ok.map(rank)); pool = ok.filter(c => rank(c) === best);
      const hi = Math.max(...pool.map(cardPts)); pool = pool.filter(c => cardPts(c) === hi);
    } else {
      const rank = c => c.c !== 'W' ? 0 : c.v === 'W' ? 1 : 2;
      const best = Math.min(...ok.map(rank)); pool = ok.filter(c => rank(c) === best);
    }
    const card = pool[crypto.randomInt(pool.length)];
    const cnt = { R: 0, Y: 0, G: 0, B: 0 }; p.hand.forEach(c => { if (cnt[c.c] != null) cnt[c.c]++; });
    const color = lvl === 0 ? COLORS[crypto.randomInt(4)] : COLORS.slice().sort((a, b) => cnt[b] - cnt[a])[0];
    if (p.hand.length === 2 && Math.random() < (lvl === 2 ? 1 : lvl === 0 ? 0.4 : 0.85)) this.act(p, { k: 'uno' });
    let target;
    if (this.rules.swap && card.v === '7') {
      const others = this.players.filter(q => q !== p).sort((x, y) => x.hand.length - y.hand.length);
      target = others[0] && others[0].id;
    }
    this.act(p, { k: 'play', id: card.id, color, target });
  }
}

/* ---------------- message handling ---------------- */
function reply(ws, o) { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} }
function newCode() {
  const L = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  for (let t = 0; t < 50; t++) {
    let c = ''; for (let i = 0; i < 4; i++) c += L[crypto.randomInt(L.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
function detach(ws, explicit) {
  const room = ws.room, p = ws.p;
  ws.room = null; ws.p = null;
  if (!room || !p) return;
  if (p.ws === ws) p.ws = null;
  if (explicit || p.spec) { room.removePlayer(p); return; }
  if (p.ws) return; // already re-attached by a newer socket
  clearTimeout(p.dropT);
  p.dropT = setTimeout(() => { if (!p.ws) room.removePlayer(p); }, 90 * 1000);
  room.ensureHost(); room.afterChange();
}
function handle(ws, m) {
  if (m.t === 'create' || m.t === 'join') {
    const name = cleanName(m.name), sec = String(m.id || '');
    if (!name) return reply(ws, { t: 'error', msg: 'Please enter a name.' });
    if (sec.length < 8 || sec.length > 64) return reply(ws, { t: 'error', msg: 'Bad session.' });
    if (ws.room) detach(ws, true);
    let room, p;
    if (m.t === 'create') {
      if (rooms.size >= MAX_ROOMS) return reply(ws, { t: 'error', msg: 'Server is busy. Try again later.' });
      const code = newCode(); if (!code) return reply(ws, { t: 'error', msg: 'Server is busy.' });
      room = new Room(code); rooms.set(code, room); p = room.addPlayer(name, sec, ws, cleanAv(m.av));
      if (m.practice) {
        room.practice = true; room.rules.bots = 0;
        ['Robo', 'Zippy', 'Nova'].forEach(nm => room.players.push({ id: rid(4), sec: null, name: nm, bot: true, hand: [], uno: false, ws: null, dropT: null, score: 0, av: null }));
        room.start();
      }
    } else {
      const code = String(m.code || '').toUpperCase().trim();
      room = rooms.get(code);
      if (!room) return reply(ws, { t: 'error', msg: 'No room found with that code.' });
      p = room.players.find(q => !q.bot && q.sec === sec) || room.specs.find(q => q.sec === sec);
      if (p) { clearTimeout(p.dropT); if (p.ws && p.ws !== ws) { const old = p.ws; old.room = null; old.p = null; try { old.close(); } catch (e) {} } p.ws = ws; const av = cleanAv(m.av); if (av) p.av = av; }
      else if (room.pw && String(m.pw || '') !== room.pw) return reply(ws, { t: 'error', msg: 'This room has a password. Enter it and try again.', pw: true });
      else if (room.phase === 'lobby' && room.players.length < MAX_PLAYERS) p = room.addPlayer(name, sec, ws, cleanAv(m.av));
      else if (room.phase === 'lobby') return reply(ws, { t: 'error', msg: 'That room is full.' });
      else if (room.specs.length >= 30) return reply(ws, { t: 'error', msg: 'Too many spectators.' });
      else { p = { id: rid(4), sec, name, bot: false, hand: [], uno: false, ws, dropT: null, score: 0, av: cleanAv(m.av), spec: true }; room.specs.push(p); }
    }
    ws.room = room; ws.p = p; room.ensureHost(); room.afterChange();
    return;
  }
  const room = ws.room, p = ws.p;
  if (!room || !p) return;
  if (m.t === 'leave') { detach(ws, true); return; }
  if (m.t === 'ready' && room.phase === 'lobby' && !p.spec) { p.ready = !!m.v; room.afterChange(); return; }
  if (m.t === 'again' && room.phase === 'over' && !p.spec) {
    p.again = true;
    const hs = room.humans().filter(q => q.ws);
    if (hs.length && hs.every(q => q.again)) { room.toLobby(); const why = room.canStart(); if (!why) room.start(); } else room.afterChange();
    return;
  }
  if (m.t === 'chat') {
    const text = cleanChat(m.text), now = Date.now();
    if (!text || now - (p.chatT || 0) < 900) return;
    p.chatT = now;
    const msg = JSON.stringify({ t: 'chat', p: p.id, name: p.name, text });
    room.everyone().forEach(q => { if (q.ws && q.ws.readyState === 1) { try { q.ws.send(msg); } catch (e) {} } });
    return;
  }
  if (m.t === 'react') {
    const i = Number(m.i) | 0, now = Date.now();
    if (i < 0 || i > 7 || now - (p.reactT || 0) < 700) return;
    p.reactT = now;
    const msg = JSON.stringify({ t: 'react', p: p.id, i });
    room.everyone().forEach(q => { if (q.ws && q.ws.readyState === 1) { try { q.ws.send(msg); } catch (e) {} } });
    return;
  }
  if (m.t === 'nudge' && room.phase === 'play' && !p.spec) {
    const t = room.players[room.cur], now = Date.now();
    if (!t || t === p || t.bot || !t.ws || now - (p.nudgeT || 0) < 8000 || now - (t.nudgedT || 0) < 5000) return;
    p.nudgeT = now; t.nudgedT = now; reply(t.ws, { t: 'nudge', name: p.name });
    return;
  }
  if (m.t === 'act') { room.act(p, m.a); return; }
  if (m.t === 'host' && m.a && p.id === room.hostId) {
    const a = m.a;
    if (a.k === 'addbot' && room.phase === 'lobby' && room.players.length < MAX_PLAYERS) {
      const used = room.players.map(q => q.name);
      const nm = BOT_NAMES.find(x => !used.includes(x)) || 'Bot' + room.players.length;
      room.players.push({ id: rid(4), sec: null, name: nm, bot: true, hand: [], uno: false, ws: null, dropT: null, score: 0, av: null });
      room.afterChange();
    } else if (a.k === 'remove' && room.phase === 'lobby') {
      const q = room.players.find(x => x.id === a.id);
      if (q && q !== p) {
        room.players.splice(room.players.indexOf(q), 1);
        if (q.ws) { reply(q.ws, { t: 'closed' }); q.ws.room = null; q.ws.p = null; }
        room.afterChange();
      }
    } else if (a.k === 'call') {
      const u = String(a.url || '').trim().slice(0, 200);
      if (u === '' || /^https:\/\/[^\s<>"']+$/i.test(u)) { room.callUrl = u; room.afterChange(); } else reply(ws, { t: 'error', msg: 'The call link must start with https://' });
    } else if (a.k === 'rule' && room.phase === 'lobby') {
      const R = room.rules, n = a.n;
      if (n === 'stack' || n === 'jump' || n === 'swap' || n === 'teams' || n === 'custom' || n === 'challenge' || n === 'drawUntil' || n === 'force') R[n] = !!a.v;
      else if (n === 'bots' && [0, 1, 2].includes(+a.v)) R.bots = +a.v;
      else if (n === 'score') { R.score = !!a.v; room.players.forEach(q => q.score = 0); room.matchWin = null; }
      else if (n === 'goal' && [100, 200, 300, 500].includes(+a.v)) R.goal = +a.v;
      else if (n === 'timer' && [0, 15, 30, 60].includes(+a.v)) R.timer = +a.v;
      else return;
      room.afterChange();
    } else if (a.k === 'kick') {
      const q = room.everyone().find(x => x.id === a.id);
      if (q && q !== p && !q.bot) {
        if (q.spec || room.phase === 'lobby') {
          clearTimeout(q.dropT);
          const si = room.specs.indexOf(q); if (si >= 0) room.specs.splice(si, 1); else room.players.splice(room.players.indexOf(q), 1);
          if (q.ws) { reply(q.ws, { t: 'closed' }); q.ws.room = null; q.ws.p = null; q.ws = null; }
          room.afterChange();
        } else { q.bot = true; q.name += ' (bot)'; if (q.ws) { reply(q.ws, { t: 'closed' }); q.ws.room = null; q.ws.p = null; q.ws = null; } room.afterChange(); }
      }
    } else if (a.k === 'makehost') {
      const q = room.players.find(x => x.id === a.id && !x.bot && x.ws);
      if (q && q !== p) { room.hostId = q.id; room.glog(q.name + ' is now the host.'); room.afterChange(); }
    } else if (a.k === 'pw') {
      room.pw = String(a.v || '').replace(/[^\w-]/g, '').slice(0, 12); room.afterChange();
    } else if (a.k === 'theme') {
      const i = Number(a.i) | 0;
      if (i >= 0 && i < THEMES && i !== room.theme) { room.theme = i; room.afterChange(); }
    } else if (a.k === 'track') {
      const i = Number(a.i) | 0;
      if (i >= 0 && i < TRACKS && i !== room.track) { room.track = i; room.afterChange(); }
    } else if (a.k === 'start' && room.phase === 'lobby') { const why = room.canStart(); if (why) reply(ws, { t: 'error', msg: why }); else room.start(); }
    else if (a.k === 'again' && room.phase === 'over') room.toLobby()
    else if (a.k === 'tobot' && room.phase === 'play') {
      const q = room.players.find(x => x.id === a.id);
      if (q && !q.bot && q !== p) { q.bot = true; q.name += ' (bot)'; if (q.ws) { reply(q.ws, { t: 'closed' }); q.ws.room = null; q.ws.p = null; q.ws = null; } room.afterChange(); }
    }
  }
}

/* ---------------- http + websocket ---------------- */
const INDEX = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('Server error'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(buf);
    });
    return;
  }
  const ST = { '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'application/javascript'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'], '/favicon-32.png': ['favicon-32.png', 'image/png'], '/favicon.ico': ['favicon.ico', 'image/x-icon'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
  if (ST[url]) {
    return fs.readFile(path.join(__dirname, 'public', ST[url][0]), (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': ST[url][1], 'Cache-Control': url === '/sw.js' ? 'no-cache' : 'public, max-age=3600' });
      res.end(buf);
    });
  }
  const mm = /^\/music\/(sparkle|titan)\.mp3$/.exec(url);
  if (mm) {
    const f = path.join(__dirname, 'public', 'music', mm[1] + '.mp3');
    fs.stat(f, (err, st) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      const h = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (r && (r[1] || r[2])) {
        let a = r[1] ? +r[1] : st.size - +r[2], b = r[1] && r[2] ? +r[2] : st.size - 1;
        if (b >= st.size) b = st.size - 1;
        if (a > b || a < 0) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
        res.writeHead(206, { ...h, 'Content-Range': 'bytes ' + a + '-' + b + '/' + st.size, 'Content-Length': b - a + 1 });
        return fs.createReadStream(f, { start: a, end: b }).pipe(res);
      }
      res.writeHead(200, { ...h, 'Content-Length': st.size });
      fs.createReadStream(f).pipe(res);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
});
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2048 });
wss.on('connection', ws => {
  ws.alive = true; ws.room = null; ws.p = null; ws.msgs = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', data => {
    if (++ws.msgs > 40) return; // flood guard (reset every second)
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    try { handle(ws, m); } catch (e) { console.error('handler error', e); }
  });
  ws.on('close', () => detach(ws, false));
  ws.on('error', () => {});
});
setInterval(() => { wss.clients.forEach(ws => { ws.msgs = 0; }); }, 1000);
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; try { ws.ping(); } catch (e) {} });
  const now = Date.now();
  for (const r of rooms.values()) if (now - r.touched > 6 * 60 * 60 * 1000) r.destroy();
}, 30000);
server.listen(PORT, () => console.log('Last Card listening on port ' + PORT));
