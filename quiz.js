// The main game: read the clue, tap the letters, build the word.
// Everything that matters happens here: the answers, the points and the clock.
import { DurableObject } from "cloudflare:workers";
import { LEVELS, QUESTIONS } from "./questions.js";
import { cleanName } from "./stats.js";

const DAY = 24 * 60 * 60 * 1000;
const COUNTS = [5, 10, 15, 20];
const HINT = 30, WRONG = 10;
const level = (k) => LEVELS.find((l) => l.key === k) || LEVELS[1];
const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export class Quiz extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => { this.g = (await ctx.storage.get("g")) || null; });
  }

  // What everybody may see. The answer is in it only after the question is over.
  view() {
    const g = this.g; if (!g) return { now: Date.now(), room: null };
    const lv = level(g.level), q = g.q >= 0 ? QUESTIONS[g.level][g.order[g.q]] : null, open = g.status === "question";
    const right = open ? null : g.answers[g.q] || {};
    return { now: Date.now(), room: {
      kind: "quiz", code: g.code, hostId: g.hostId, hostName: g.hostName, solo: g.solo, status: g.status, level: g.level, levelName: lv.name, seconds: lv.seconds,
      count: g.count, n: g.q + 1, startsAt: g.startsAt, endsAt: g.endsAt, createdAt: g.createdAt, round: g.round,
      question: q && { id: g.order[g.q], clue: q[1], size: q[0].length, letters: g.letters, ...(open ? {} : { answer: q[0], he: q[2] }) },
      players: Object.fromEntries(Object.entries(g.players).map(([id, p]) => [id, { name: p.name, score: p.score, streak: p.streak, done: !!g.answers[g.q]?.[id]?.ok, ...(right ? { got: right[id]?.pts || 0 } : {}) }])),
      ...(g.solo && g.status === "finished" ? { recap: g.order.slice(0, g.q + 1).map((i, n) => ({ word: QUESTIONS[g.level][i][0], clue: QUESTIONS[g.level][i][1], he: QUESTIONS[g.level][i][2], ok: !!g.answers[n]?.[g.hostId]?.ok })) } : {}),
    } };
  }
  // A player's own part of the open question, for a refresh in the middle of it
  mine(id) {
    const g = this.g, a = g.answers[g.q]?.[id], q = QUESTIONS[g.level][g.order[g.q]];
    return { mine: a && g.status === "question" ? { ok: a.ok, pts: a.pts, wrong: a.wrong, hint: a.hint ? { he: q[2], first: q[0][0].toUpperCase() } : null } : null };
  }

  async create(code, id, body) {
    if (this.g) return { error: "taken" };
    const solo = !!body.solo, name = cleanName(body.name);
    this.g = { code, hostId: id, hostName: name, solo, status: "lobby", level: level(body.level).key, count: COUNTS.includes(body.count) ? body.count : 10,
      players: {}, answers: {}, order: [], used: {}, q: -1, letters: "", startsAt: 0, endsAt: 0, createdAt: Date.now(), round: 1 };
    // Questions that this phone had lately when it played alone
    if (solo && Array.isArray(body.skip)) this.g.used[this.g.level] = body.skip.filter((n) => Number.isInteger(n) && n >= 0 && n < 100).slice(0, 100);
    if (solo) { this.g.players[id] = this.player(name); this.begin(); }
    await this.save();
    return { ok: true };
  }
  player(name) { return { name, score: 0, streak: 0, from: Math.max(0, this.g.q) }; } // from: the first question they saw

  begin() {
    const g = this.g, all = QUESTIONS[g.level].map((_, i) => i);
    let left = all.filter((i) => !(g.used[g.level] || []).includes(i));
    if (left.length < g.count) { g.used[g.level] = []; left = all; }
    g.order = shuffle(left).slice(0, g.count);
    g.used[g.level] = [...(g.used[g.level] || []), ...g.order];
    g.answers = {}; g.q = -1; g.gameAt = Date.now();
    for (const p of Object.values(g.players)) { p.score = 0; p.streak = 0; p.from = 0; }
    this.next();
  }
  next() {
    const g = this.g, first = g.q < 0;
    if (g.q + 1 >= g.count) { g.status = "finished"; return; }
    g.q++; const q = QUESTIONS[g.level][g.order[g.q]];
    g.letters = shuffle((q[0] + q[3]).toUpperCase()).join("");
    g.answers[g.q] = {}; g.status = "question";
    g.startsAt = Date.now() + (first ? 3200 : 1400); g.endsAt = g.startsAt + level(g.level).seconds * 1000;
  }
  reveal() {
    const g = this.g; g.status = "reveal";
    for (const [id, p] of Object.entries(g.players)) if (!g.answers[g.q][id]?.ok) p.streak = 0;
  }

  async fetch(req) {
    const url = new URL(req.url), act = url.pathname.split("/")[4] || "", id = req.headers.get("x-id"), g = this.g;
    const json = (data, status = 200) => Response.json({ now: Date.now(), ...data }, { status, headers: { "cache-control": "no-store" } });
    if (!g) return json({ error: "no room" }, 404);
    if (act === "live") {
      if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket" }, 426);
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server); server.send(JSON.stringify(this.view()));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!id) return json({ error: "key" }, 400);
    if (req.method === "GET") return json({ ...this.view(), ...this.mine(id) });
    let b = {}; try { const t = await req.text(); if (t.length > 2000) return json({ error: "too big" }, 413); b = JSON.parse(t || "{}") || {}; } catch { return json({ error: "json" }, 400); }

    if (act === "join") {
      if (g.solo) return json({ error: "no room" }, 404);
      if (!g.players[id] && Object.keys(g.players).length >= 60) return json({ error: "full" }, 409);
      g.players[id] = g.players[id] ? { ...g.players[id], name: cleanName(b.name) } : this.player(cleanName(b.name));
      await this.save(); return json({ ok: true });
    }
    if (act === "answer") return json(await this.answer(id, b));
    if (act === "hint") {
      if (g.status !== "question" || b.n !== g.q + 1 || !g.players[id] || Date.now() < g.startsAt) return json({ error: "late" }, 409);
      const a = (g.answers[g.q][id] ||= { wrong: [], ok: false, pts: 0 }); a.hint = true;
      await this.ctx.storage.put("g", g); return json(this.mine(id));
    }

    // From here on only the teacher, or the one who plays alone
    if (id !== g.hostId) return json({ error: "host" }, 403);
    if (act === "set" && g.status === "lobby") {
      if (LEVELS.some((l) => l.key === b.level)) g.level = b.level;
      if (COUNTS.includes(b.count)) g.count = b.count;
      if (typeof b.play === "boolean") { if (b.play) g.players[id] ||= this.player(g.hostName); else delete g.players[id]; }
    } else if (act === "start" && g.status === "lobby") {
      if (!Object.keys(g.players).length) return json({ error: "nobody" }, 409);
      this.begin();
    } else if (act === "end" && g.status === "question") this.reveal();
    // n says which question the button belonged to, so two quick taps don't skip one
    else if (act === "next" && g.status === "reveal" && b.n === g.q + 1) this.next();
    else if (act === "finish" && g.status !== "lobby") { if (g.status === "question") this.reveal(); g.status = "finished"; }
    else if (act === "again" && g.status === "finished") { g.round++; g.q = -1; if (g.solo) this.begin(); else g.status = "lobby"; }
    else return json({ error: "not now" }, 409);
    await this.save(); return json({ ok: true });
  }

  async answer(id, b) {
    const g = this.g, p = g.players[id], now = Date.now();
    if (g.status !== "question" || b.n !== g.q + 1 || !p || now < g.startsAt || now > g.endsAt + 600) return { late: true };
    const a = (g.answers[g.q][id] ||= { wrong: [], ok: false, pts: 0 });
    if (a.ok) return { ok: true, pts: a.pts };
    const word = String(b.word || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 12), right = QUESTIONS[g.level][g.order[g.q]][0].toLowerCase();
    if (word !== right) {
      if (word.length === right.length && a.wrong.length < 30) a.wrong.push(word);
      await this.ctx.storage.put("g", g); return { ok: false };
    }
    const secs = level(g.level).seconds * 1000, left = Math.max(0, Math.min(1, (g.endsAt - now) / secs));
    p.streak++;
    const bonus = Math.min(3, p.streak - 1) * 10;
    a.ok = true; a.ms = now - g.startsAt;
    a.pts = Math.max(10, Math.round(50 + 50 * left) - WRONG * a.wrong.length - (a.hint ? HINT : 0)) + bonus;
    p.score += a.pts;
    // Everyone is done: a short moment to enjoy it, then the answer
    if (Object.keys(g.players).every((x) => g.answers[g.q][x]?.ok)) { g.endsAt = Math.min(g.endsAt, now + 1300); g.allDone = true; }
    await this.save();
    return { ok: true, pts: a.pts, bonus, streak: p.streak };
  }

  async save() {
    const g = this.g;
    if (g.status !== "question") g.allDone = false;
    await this.ctx.storage.put("g", g);
    await this.ctx.storage.setAlarm(g.status === "question" ? g.endsAt + (g.allDone ? 0 : 700) : Date.now() + DAY);
    if (g.status === "reveal" || g.status === "finished") this.ctx.waitUntil(this.keep());
    this.send();
  }
  send() { const m = JSON.stringify(this.view()); for (const ws of this.ctx.getWebSockets()) { try { ws.send(m); } catch {} } }

  // The history on the admin page. It is saved after every question, so a closed tab loses nothing.
  async keep() {
    const g = this.g, asked = Math.min(g.q + 1, g.count);
    const players = Object.entries(g.players).map(([id, p]) => ({ name: p.name, score: p.score, answers: Array.from({ length: asked }, (_, i) => {
      const a = g.answers[i]?.[id]; return { ok: !!a?.ok, pts: a?.pts || 0, wrong: (a?.wrong || []).slice(0, 5), hint: !!a?.hint, ...(i < p.from ? { away: true } : {}) };
    }) }));
    const questions = g.order.slice(0, asked).map((i) => [i, QUESTIONS[g.level][i][0], QUESTIONS[g.level][i][1]]);
    if (!players.length || !asked) return;
    const game = { id: `${g.code}-${g.gameAt}`, at: g.gameAt, level: g.level, solo: g.solo, host: g.hostName, count: g.count, players, questions };
    for (let i = 0; i < 4; i++) {
      try { await this.env.STATS.get(this.env.STATS.idFromName("main")).saveQuiz(game); return; }
      catch { await new Promise((ok) => setTimeout(ok, 500 * (i + 1))); }
    }
  }

  async alarm() {
    const g = this.g; if (!g) return;
    if (g.status === "question") {
      if (Date.now() < g.endsAt) return this.ctx.storage.setAlarm(g.endsAt);
      this.reveal(); return this.save();
    }
    this.g = null; await this.ctx.storage.deleteAll(); this.send(); // a day with no play
  }
  webSocketClose(ws) { try { ws.close(); } catch {} }
  webSocketError() {}
}
