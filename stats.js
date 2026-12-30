// The game's memory: every game, round, player and word, in one safe database.
import { DurableObject } from "cloudflare:workers";

export const CATS = ["name", "place", "plant", "animal"];
const MAX_ROWS = 200000;
const clean = (w) => String(w || "").trim().toLowerCase().replace(/\s+/g, " ");
export const cleanName = (n) => String(n || "").trim().slice(0, 16) || "Player";
export async function sha(text) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Same points as on the results screen: 10 for a word nobody else has, 5 for a shared one.
export function scoreRound(room) {
  const ids = Object.keys(room.players || {}), letter = room.letter.toLowerCase(), count = {};
  const word = (id, c) => room.submissions?.[id]?.answers?.[c] || "";
  // A word counts when it is on the list of real words, or when the teacher accepted it
  const good = (id, c) => !!clean(word(id, c)) && clean(word(id, c)).startsWith(letter) && (room.overrides?.[`${id}_${c}`] ?? room.submissions[id].known?.[c] ?? true);
  for (const id of ids) for (const c of CATS) if (good(id, c)) { const k = c + ":" + clean(word(id, c)); count[k] = (count[k] || 0) + 1; }
  return ids.map((id) => {
    const words = CATS.map((c) => word(id, c)), pts = CATS.map((c) => (good(id, c) ? (count[c + ":" + clean(word(id, c))] > 1 ? 5 : 10) : 0));
    return { id, name: room.players[id].name, words, pts, total: pts.reduce((a, b) => a + b, 0) };
  });
}

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.lastSolo = new Map();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS games (id TEXT PRIMARY KEY, code TEXT, host TEXT, started INTEGER, last INTEGER, finished INTEGER, solo INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS plays (game TEXT, round INTEGER, player TEXT, key TEXT, name TEXT, letter TEXT, at INTEGER,
        w0 TEXT, w1 TEXT, w2 TEXT, w3 TEXT, p0 INTEGER, p1 INTEGER, p2 INTEGER, p3 INTEGER, total INTEGER, stopped TEXT, PRIMARY KEY (game, round, player)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS devices (hash TEXT PRIMARY KEY, label TEXT, added INTEGER, last INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, until INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS qgames (id TEXT PRIMARY KEY, at INTEGER, level TEXT, solo INTEGER, host TEXT, count INTEGER, players TEXT, questions TEXT) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS qgames_at ON qgames (at);
      DROP TABLE IF EXISTS sessions;
      CREATE TABLE IF NOT EXISTS tries (ip TEXT PRIMARY KEY, n INTEGER, until INTEGER) WITHOUT ROWID;`);
  }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }

  // ---- saving ----
  saveRound(game, info, rows, solo = 0) {
    const at = Date.now();
    if (this.all("SELECT COUNT(*) n FROM plays")[0].n > MAX_ROWS) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO games VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET last=excluded.last, finished=MAX(finished, excluded.finished)`,
        game.id, game.code, game.host, game.startedAt, at, game.finished ? 1 : 0, solo);
      for (const r of rows)
        this.sql.exec(`INSERT INTO plays VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(game, round, player) DO UPDATE SET
          w0=excluded.w0, w1=excluded.w1, w2=excluded.w2, w3=excluded.w3, p0=excluded.p0, p1=excluded.p1, p2=excluded.p2, p3=excluded.p3, total=excluded.total`,
          game.id, info.round, r.id, clean(r.name), r.name, info.letter, at, ...r.words, ...r.pts, r.total, info.stoppedBy);
    });
  }
  solo(id, name, letter, answers, round, game, known) {
    if (Date.now() - (this.lastSolo.get(id) || 0) < 2000) return; // no flooding
    if (this.lastSolo.size > 5000) this.lastSolo.clear();
    this.lastSolo.set(id, Date.now());
    const rows = scoreRound({ players: { [id]: { name } }, submissions: { [id]: { answers, known } }, letter });
    this.saveRound({ id: `solo-${id}-${game}`, code: "Solo", host: name, startedAt: Date.now(), finished: true }, { round, letter, stoppedBy: "" }, rows, 1);
  }

  // ---- admin devices ----
  // The first device that says "I'm the admin" gets a long random key. Only its hash is kept here.
  newKey(bytes) { return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
  hasAdmin() { return this.all("SELECT 1 FROM devices LIMIT 1").length > 0; }
  async claim(label) {
    const token = this.newKey(32), hash = await sha(token);
    // From here to the insert nothing else can run, so two devices can't both be first.
    if (this.hasAdmin()) return {};
    this.sql.exec("INSERT INTO devices VALUES (?,?,?,?)", hash, label, Date.now(), Date.now());
    return { token };
  }
  async invite() {
    const key = this.newKey(16), hash = await sha(key), now = Date.now();
    this.sql.exec("DELETE FROM invites"); // only the newest link works
    this.sql.exec("INSERT INTO invites VALUES (?,?)", hash, now + 10 * 60000);
    return { key, minutes: 10 };
  }
  async join(key, label) {
    const hash = await sha(key), token = this.newKey(32), tokenHash = await sha(token);
    if (!this.all("DELETE FROM invites WHERE hash=? AND until>? RETURNING hash", hash, Date.now()).length) return {};
    this.sql.exec("INSERT INTO devices VALUES (?,?,?,?)", tokenHash, label, Date.now(), Date.now());
    return { token };
  }
  async device(token) {
    const d = this.all("SELECT * FROM devices WHERE hash=?", await sha(token))[0];
    if (d && Date.now() - d.last > 3600000) this.sql.exec("UPDATE devices SET last=? WHERE hash=?", Date.now(), d.hash);
    return d ? d.hash : null;
  }
  devices(mine) { return this.all("SELECT * FROM devices ORDER BY added").map((d) => ({ id: d.hash.slice(0, 16), label: d.label, added: d.added, last: d.last, mine: d.hash === mine })); }
  dropDevice(id, mine) {
    const d = this.all("SELECT hash FROM devices WHERE substr(hash,1,16)=?", id)[0];
    if (!d || d.hash === mine) return { error: "this device" };
    this.sql.exec("DELETE FROM devices WHERE hash=?", d.hash);
    return { ok: true };
  }
  // The way back in after a lost device, only if the owner set ADMIN_CODE in Cloudflare
  async recover(ip, right, label) {
    const token = this.newKey(32), hash = await sha(token);
    const now = Date.now(), t = this.all("SELECT * FROM tries WHERE ip=?", ip)[0], live = t && t.until > now;
    if (live && t.n >= 8) return { wait: Math.ceil((t.until - now) / 60000) };
    if (!right) {
      this.sql.exec("DELETE FROM tries WHERE until<?", now);
      this.sql.exec("INSERT OR REPLACE INTO tries VALUES (?,?,?)", ip, (live ? t.n : 0) + 1, now + 10 * 60000);
      return {};
    }
    this.sql.exec("DELETE FROM tries WHERE ip=?", ip);
    this.sql.exec("INSERT INTO devices VALUES (?,?,?,?)", hash, label, now, now);
    return { token };
  }

  // ---- the main game ----
  saveQuiz(g) {
    if (this.all("SELECT COUNT(*) n FROM qgames")[0].n > 30000) return;
    this.sql.exec(`INSERT INTO qgames VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET players=excluded.players, questions=excluded.questions`,
      g.id, g.at, g.level, g.solo ? 1 : 0, g.host, g.count, JSON.stringify(g.players), JSON.stringify(g.questions));
  }

  // ---- admin data ----
  // Both games together, newest first, 60 at a time
  history(before) {
    const until = before || Date.now() + 1e9, size = 60;
    const quiz = this.all("SELECT * FROM qgames WHERE at<? ORDER BY at DESC LIMIT ?", until, size).map((g) => ({ id: g.id, at: g.at, level: g.level, solo: !!g.solo, host: g.host, asked: JSON.parse(g.questions).length,
      players: JSON.parse(g.players).map((p) => ({ name: p.name, score: p.score, right: p.answers.filter((a) => a.ok).length })).sort((a, b) => b.score - a.score) }));
    const old = this.all("SELECT * FROM games WHERE started<? ORDER BY started DESC LIMIT ?", until, size).map((g) => {
      const players = this.all("SELECT MAX(name) name, SUM(total) score, COUNT(*) rounds FROM plays WHERE game=? GROUP BY player ORDER BY score DESC", g.id);
      return { id: g.id, at: g.started, level: "words", solo: !!g.solo, host: g.host, asked: Math.max(0, ...players.map((p) => p.rounds)), players };
    });
    const games = [...quiz, ...old].sort((a, b) => b.at - a.at).slice(0, size);
    return { games, more: games.length === size ? games.at(-1).at : 0 };
  }
  // The answers of one game
  game(id) {
    const g = this.all("SELECT * FROM qgames WHERE id=?", id)[0];
    if (g) return { game: { ...g, solo: !!g.solo, players: JSON.parse(g.players), questions: JSON.parse(g.questions) } };
    const old = this.all("SELECT * FROM games WHERE id=?", id)[0];
    return old ? { game: { id, at: old.started, level: "words", solo: !!old.solo, host: old.host }, plays: this.all("SELECT * FROM plays WHERE game=? ORDER BY round, total DESC", id) } : { game: null };
  }
  // The questions most people get wrong, and one line for each player
  data() {
    const q = new Map(), who = new Map();
    for (const g of this.all("SELECT level, players, questions FROM qgames ORDER BY at DESC LIMIT 1500")) {
      const questions = JSON.parse(g.questions);
      for (const p of JSON.parse(g.players)) {
        const k = clean(p.name), w = who.get(k) || { name: p.name, games: 0, right: 0, asked: 0, levels: {} };
        w.games++; w.levels[g.level] = (w.levels[g.level] || 0) + 1; who.set(k, w);
        p.answers.forEach((a, i) => {
          if (a.away) return; // joined later
          const [, word, clue] = questions[i], id = g.level + word, x = q.get(id) || { level: g.level, word, clue, asked: 0, wrong: 0 };
          x.asked++; w.asked++; if (a.ok) w.right++; else x.wrong++;
          q.set(id, x);
        });
      }
    }
    return {
      missed: [...q.values()].filter((x) => x.wrong).sort((a, b) => b.wrong - a.wrong || b.wrong / b.asked - a.wrong / a.asked).slice(0, 10),
      players: [...who.entries()].map(([key, w]) => ({ key, name: w.name, games: w.games, right: w.asked ? Math.round((w.right / w.asked) * 100) : 0, level: Object.entries(w.levels).sort((a, b) => b[1] - a[1])[0][0] }))
        .sort((a, b) => b.games - a.games || b.right - a.right).slice(0, 300),
    };
  }
  csv() {
    const q = (v) => { v = String(v ?? ""); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
    const time = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " "), rows = [];
    for (const g of this.all("SELECT * FROM qgames ORDER BY at DESC LIMIT 1500")) {
      const questions = JSON.parse(g.questions);
      for (const p of JSON.parse(g.players)) p.answers.forEach((a, i) => a.away || rows.push([time(g.at), g.level, g.solo ? "alone" : "class", p.name, questions[i][2], questions[i][1], a.ok ? "right" : "wrong", a.wrong.join(" "), a.pts]));
    }
    for (const r of this.all("SELECT p.*, g.solo FROM plays p LEFT JOIN games g ON g.id=p.game ORDER BY at DESC LIMIT 20000"))
      CATS.forEach((c, i) => rows.push([time(r.at), "4 words", r.solo ? "alone" : "class", r.name, `${c} with ${r.letter}`, "", r["p" + i] ? "right" : "wrong", r["w" + i], r["p" + i]]));
    return "\ufeff" + [["Time (UTC)", "Level", "Class or alone", "Player", "Question", "Answer", "Right or wrong", "What they wrote", "Points"], ...rows].map((r) => r.map(q).join(",")).join("\r\n");
  }
  remove(kind, id) {
    this.ctx.storage.transactionSync(() => {
      if (kind === "game") for (const t of ["qgames WHERE id=?", "plays WHERE game=?", "games WHERE id=?"]) this.sql.exec("DELETE FROM " + t, id);
      else if (kind === "player") {
        this.sql.exec("DELETE FROM plays WHERE key=?", id);
        for (const g of this.all("SELECT id, players FROM qgames")) {
          const all = JSON.parse(g.players), left = all.filter((p) => clean(p.name) !== id);
          if (!left.length) this.sql.exec("DELETE FROM qgames WHERE id=?", g.id);
          else if (left.length < all.length) this.sql.exec("UPDATE qgames SET players=? WHERE id=?", JSON.stringify(left), g.id);
        }
      } else if (kind === "all") for (const t of ["qgames", "plays", "games"]) this.sql.exec("DELETE FROM " + t);
      this.sql.exec("DELETE FROM games WHERE id NOT IN (SELECT game FROM plays)");
    });
    return { ok: true };
  }
}
