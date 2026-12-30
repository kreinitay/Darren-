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
  const good = (id, c) => room.overrides?.[`${id}_${c}`] !== false && clean(word(id, c)).startsWith(letter);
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
  solo(id, name, letter, answers, round, game) {
    if (Date.now() - (this.lastSolo.get(id) || 0) < 2000) return; // no flooding
    if (this.lastSolo.size > 5000) this.lastSolo.clear();
    this.lastSolo.set(id, Date.now());
    const rows = scoreRound({ players: { [id]: { name } }, submissions: { [id]: { answers } }, letter });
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

  // ---- admin data ----
  overview() {
    const words = CATS.map((c, i) => `SELECT '${c}' cat, lower(trim(w${i})) word, p${i} pts FROM plays WHERE w${i}<>''`).join(" UNION ALL ");
    const day = "date(at/1000 + 7200, 'unixepoch')"; // Israel winter time
    return {
      totals: this.all(`SELECT COUNT(DISTINCT game) games, COUNT(DISTINCT key) players, COUNT(DISTINCT game||'/'||round) rounds,
        COALESCE(SUM((w0<>'')+(w1<>'')+(w2<>'')+(w3<>'')),0) words, COALESCE(SUM((p0>0)+(p1>0)+(p2>0)+(p3>0)),0) good, COALESCE(SUM(total),0) points FROM plays`)[0],
      players: this.all(`SELECT key, MAX(name) name, COUNT(DISTINCT game) games, COUNT(*) rounds, SUM(total) points, ROUND(AVG(total),1) avg, MAX(total) best, MAX(at) last,
        SUM((p0>0)+(p1>0)+(p2>0)+(p3>0)) good FROM plays GROUP BY key ORDER BY points DESC LIMIT 500`),
      games: this.all(`SELECT g.*, COUNT(DISTINCT p.round) rounds, COUNT(DISTINCT p.player) players FROM games g LEFT JOIN plays p ON p.game=g.id GROUP BY g.id ORDER BY g.last DESC LIMIT 200`),
      words: this.all(`SELECT cat, word, COUNT(*) n, SUM(pts>0) good FROM (${words}) GROUP BY cat, word ORDER BY n DESC, word LIMIT 300`),
      letters: this.all(`SELECT letter, COUNT(*) n, ROUND(AVG(total),1) avg FROM plays GROUP BY letter ORDER BY letter`),
      cats: this.all(`SELECT ROUND(AVG(p0>0)*100) name, ROUND(AVG(p1>0)*100) place, ROUND(AVG(p2>0)*100) plant, ROUND(AVG(p3>0)*100) animal FROM plays`)[0],
      days: this.all(`SELECT ${day} day, COUNT(DISTINCT game) games, COUNT(DISTINCT key) players, ROUND(AVG(total),1) avg FROM plays GROUP BY day ORDER BY day DESC LIMIT 30`),
    };
  }
  game(id) { return { game: this.all("SELECT * FROM games WHERE id=?", id)[0] || null, plays: this.all("SELECT * FROM plays WHERE game=? ORDER BY round, total DESC", id) }; }
  player(key) { return { plays: this.all("SELECT * FROM plays WHERE key=? ORDER BY at DESC LIMIT 300", key) }; }
  csv() {
    const q = (v) => { v = String(v ?? ""); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
    const rows = this.all("SELECT p.*, g.code FROM plays p LEFT JOIN games g ON g.id=p.game ORDER BY at DESC LIMIT 50000");
    return "\ufeff" + [["Time (UTC)", "Room", "Round", "Letter", "Player", "Name", "Place", "Plant", "Animal", "Name pts", "Place pts", "Plant pts", "Animal pts", "Total"],
      ...rows.map((r) => [new Date(r.at).toISOString().slice(0, 16).replace("T", " "), r.code, r.round, r.letter, r.name, r.w0, r.w1, r.w2, r.w3, r.p0, r.p1, r.p2, r.p3, r.total])]
      .map((r) => r.map(q).join(",")).join("\r\n");
  }
  remove(kind, id) {
    this.ctx.storage.transactionSync(() => {
      if (kind === "game") { this.sql.exec("DELETE FROM plays WHERE game=?", id); this.sql.exec("DELETE FROM games WHERE id=?", id); }
      else if (kind === "player") this.sql.exec("DELETE FROM plays WHERE key=?", id);
      else if (kind === "all") { this.sql.exec("DELETE FROM plays"); this.sql.exec("DELETE FROM games"); }
      this.sql.exec("DELETE FROM games WHERE id NOT IN (SELECT game FROM plays)");
    });
    return { ok: true };
  }
}
