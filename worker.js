/* Field Self Attendance - online server (Cloudflare Worker + D1 database)
   What it keeps: a random device number, and - only for people who saved a username - how many minutes the app was on the screen each day.
   The country is used only for the online count and is not kept with the username. Nothing about what is done in the app comes here. No password is written in this file. */
const YEAR = 31536000;           // after deleting a username the phone cannot make a new one for this long
const LIVE = 70;                 // seconds: the app reports every 30 s while it is on the screen
const APK = "https://github.com/fieldselfattendance/field-self-attendance/releases/download/apk/FSA.apk";
const NAME = /^[\p{L}\p{M}\p{N}_.]{3,20}$/u, RESERVED = /^(admin|administrator|support|fsa|root|system)$/i;
const SQL = [
  "CREATE TABLE IF NOT EXISTS usr(id TEXT PRIMARY KEY, k TEXT NOT NULL, n TEXT, nk TEXT, t0 INTEGER, t1 INTEGER, r TEXT, seq INTEGER DEFAULT 0)",
  "CREATE UNIQUE INDEX IF NOT EXISTS usr_name ON usr(nk) WHERE nk IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS usr_ref ON usr(r) WHERE r IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS live(id TEXT PRIMARY KEY, c TEXT, t INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS codes(k TEXT PRIMARY KEY, n TEXT, t TEXT, t0 INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS gone(id TEXT PRIMARY KEY, t INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS mins(id TEXT, d TEXT, s INTEGER, PRIMARY KEY(id, d)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT, t INTEGER) WITHOUT ROWID"
];
const now = () => Math.floor(Date.now() / 1000);
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1)); return d === 0; };
const day = t => new Date(t * 1000).toISOString().slice(0, 10);
const key = n => n.normalize("NFKC").toLowerCase();
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", ...h } });
const SEC = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store" };

let ready = null, cache = null, sweep = 0;
const init = db => ready || (ready = db.batch(SQL.map(q => db.prepare(q))).catch(e => { ready = null; throw e; }));
/* a small brake against floods, kept in memory only: the address is never stored */
const hits = new Map();
function flood(what, ip, max, sec) {
  const t = now(), k = what + ip, h = hits.get(k);
  if (hits.size > 5000) hits.clear();
  if (!h || t - h[1] > sec) { hits.set(k, [1, t]); return false; }
  return ++h[0] > max;
}
async function live(db, fresh) {
  const t = now();
  if (!fresh && cache && t - cache.t < 5) return cache.v;
  const { results } = await db.prepare("SELECT c, COUNT(*) n FROM live WHERE t > ? GROUP BY c ORDER BY n DESC, c").bind(t - LIVE).all();
  const v = { live: results.reduce((s, x) => s + x.n, 0), c: Object.fromEntries(results.map(x => [x.c, x.n])) };
  cache = { t, v };
  if (t - sweep > 600) {       // tidy up: old live rows, and devices without a username that stayed away 30 days
    sweep = t;
    await db.batch([db.prepare("DELETE FROM live WHERE t < ?").bind(t - 600), db.prepare("DELETE FROM gone WHERE t < ?").bind(t - YEAR), db.prepare("DELETE FROM usr WHERE nk IS NULL AND t1 < ?").bind(t - 2592000), db.prepare("DELETE FROM meta WHERE k LIKE 's:%' AND t < ?").bind(t)]);
  }
  return v;
}
/* what the administrator can change for everybody */
const DEF = { an: "", ss: 0, on: 1, rf: 1, ad: 1, em: "fieldselfattendance@gmail.com", v: 0, u: APK };
let cfgC = null;
async function cfg(db, fresh) {
  if (!fresh && cfgC && now() - cfgC.t < 60) return cfgC.v;
  const m = await db.prepare("SELECT v FROM meta WHERE k = 'cfg'").first();
  cfgC = { t: now(), v: { ...DEF, ...(m ? JSON.parse(m.v) : {}) } };
  return cfgC.v;
}
/* 0 still using - 1 joined in the last 7 days - 2 not used for 7 days */
const ST = t => "CASE WHEN a >= 3 OR (a > 0 AND t0 <= " + (t - 604800) + ") THEN 0 WHEN t0 > " + (t - 604800) + " THEN 1 ELSE 2 END";
const AC = t => "(SELECT COUNT(*) FROM mins w WHERE w.id = u.id AND w.d >= '" + day(t - 518400) + "') a";
const used = (db, id, t) => db.prepare("SELECT 1 x FROM gone WHERE id = ? AND t > ?").bind(id, t - YEAR).first();
const refs = async (db, id) => (await db.prepare("SELECT COUNT(*) n FROM usr WHERE r = ? AND nk IS NOT NULL").bind(id).first()).n;

/* seconds on the screen per day, in numbered parcels: the same parcel arriving twice is not counted twice */
function parcel(db, u, b, t) {
  const q = [];
  if (!u || !u.nk || !Number.isInteger(b.s) || b.s <= u.seq || !b.o || typeof b.o !== "object") return q;
  const max = day(t + 50400), min = day(t - 34560000);
  for (const [d, n] of Object.entries(b.o).slice(0, 60)) if (/^\d{4}-\d\d-\d\d$/.test(d) && d <= max && d >= min && Number.isInteger(n) && n > 0)
    q.push(db.prepare("INSERT INTO mins(id, d, s) SELECT id, ?, ? FROM usr WHERE id = ? AND seq < ? ON CONFLICT(id, d) DO UPDATE SET s = MIN(86400, s + excluded.s)").bind(d, Math.min(n, 86400), u.id, b.s));
  q.push(db.prepare("UPDATE usr SET seq = ? WHERE id = ? AND seq < ?").bind(b.s, u.id, b.s));
  return q;
}

async function api(path, req, db, ip, cc) {
  let b; try { const s = await req.text(); if (s.length > 9000) throw 0; b = JSON.parse(s); } catch { return J({ e: "bad" }, 400); }
  if (!b || !/^[0-9a-f]{16}$/.test(b.i) || !/^[0-9a-f]{32}$/.test(b.k)) return J({ e: "bad" }, 400);
  const t = now(), k = await sha(b.k);
  const known = path === "ping" && !b.f ? null : await db.prepare("SELECT * FROM usr WHERE id = ?").bind(b.i).first();
  if (known && !same(known.k, k)) return J({ e: "key" }, 403);

  if (path === "bye") {
    if (known) await db.batch([db.prepare("DELETE FROM live WHERE id = ?").bind(b.i), ...parcel(db, known, b, t)]);
    cache = null; return J({ ok: 1 });
  }
  if (path === "ping") {
    if (!b.f) {                // ordinary heartbeat: one single row
      const r = await db.prepare("INSERT INTO live(id, c, t) SELECT id, ?, ? FROM usr WHERE id = ? AND k = ? ON CONFLICT(id) DO UPDATE SET c = excluded.c, t = excluded.t").bind(cc, t, b.i, k).run();
      if (!r.meta.changes) return J({ e: "new" }, 409);
      if (t - sweep > 600) await live(db);
      return J({ live: 0, c: {} });
    }
    if (!known && flood("n", ip, 60, 3600)) return J({ e: "slow" }, 429);
    const q = [db.prepare("INSERT INTO usr(id, k, t0, t1) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET t1 = excluded.t1").bind(b.i, k, t, t),
      db.prepare("INSERT INTO live(id, c, t) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET c = excluded.c, t = excluded.t").bind(b.i, cc, t), ...parcel(db, known, b, t)];
    await db.batch(q);
    const g = known && known.nk ? null : await used(db, b.i, t);
    if (t - sweep > 600) await live(db);
    return J({ live: 0, c: {}, n: known ? known.n : null, r: known && known.nk ? await refs(db, b.i) : 0, by: !!(known && known.r), s: b.s || 0, cfg: await cfg(db), q: known ? Math.max(known.seq, Number.isInteger(b.s) ? b.s : 0) : 0, g: g ? 1 : 0 });
  }
  if (!known) return J({ e: "new" }, 409);
  if (path === "name") {
    if (flood("m", ip, 60, 3600)) return J({ e: "slow" }, 429);
    if (known.nk) return J({ ok: 1, n: known.n });          // one username per phone, set once
    if (await used(db, b.i, t)) return J({ e: "used" }, 409);
    const n = String(b.n || "").normalize("NFC").trim();
    if (!NAME.test(n) || RESERVED.test(n)) return J({ e: "form" }, 400);
    if (await db.prepare("SELECT 1 x FROM codes WHERE k = ?").bind(key(n)).first()) return J({ e: "taken" }, 409);
    try { await db.prepare("UPDATE usr SET n = ?, nk = ?, t0 = ?, t1 = ? WHERE id = ? AND nk IS NULL").bind(n, key(n), t, t, b.i).run(); }
    catch (e) { if (/UNIQUE/i.test(String(e))) return J({ e: "taken" }, 409); throw e; }
    return J({ ok: 1, n });
  }
  if (path === "by") {         // who invited this person: once, not oneself
    if (flood("m", ip, 60, 3600)) return J({ e: "slow" }, 429);
    if (known.r) return J({ ok: 1 });
    const q = key(String(b.n || "").trim()), u = await db.prepare("SELECT id, r FROM usr WHERE nk = ?").bind(q).first();
    const c = u ? null : await db.prepare("SELECT k FROM codes WHERE k = ?").bind(q).first();
    if (!c && (!u || u.id === b.i || u.r === b.i)) return J({ e: "none" }, 404);
    await db.prepare("UPDATE usr SET r = ? WHERE id = ? AND r IS NULL").bind(c ? "#" + c.k : u.id, b.i).run();
    return J({ ok: 1 });
  }
  if (path === "delete") {
    if (known.nk) await db.prepare("INSERT INTO gone(id, t) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET t = excluded.t").bind(b.i, t).run();
    await wipe(db, b.i); return J({ ok: 1 }); }
  return J({ e: "bad" }, 404);
}
async function wipe(db, id) {
  await db.batch([db.prepare("DELETE FROM mins WHERE id = ?").bind(id), db.prepare("DELETE FROM live WHERE id = ?").bind(id), db.prepare("UPDATE usr SET r = NULL WHERE r = ?").bind(id), db.prepare("DELETE FROM usr WHERE id = ?").bind(id)]);
  cache = null;
}

/* ---------------- admin ---------------- */
const pass = async (p, salt) => hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 20000 }, await crypto.subtle.importKey("raw", new TextEncoder().encode(p), "PBKDF2", false, ["deriveBits"]), 256));
async function admin(path, req, db, ip, url) {
  const app = req.headers.get("origin") !== url.origin, CO = { "access-control-allow-origin": "*" };
  const A = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", ...SEC, ...(app ? CO : {}), ...h } });
  if (req.method !== "POST") return A({ e: "bad" }, 403);
  let b; try { b = JSON.parse(await req.text()); } catch { return A({ e: "bad" }, 400); }
  const m = await db.prepare("SELECT v FROM meta WHERE k = 'pw'").first();
  /* a page of another address never gets or uses the cookie; the app keeps its own key and sends it in a header */
  const open = async () => { const s = rnd(32), t = now() + 2592000; await db.prepare("INSERT INTO meta(k, v, t) VALUES(?, '1', ?)").bind("s:" + await sha(s), t).run(); return app ? A({ ok: 1, tk: s }) : A({ ok: 1 }, 200, { "set-cookie": "fsa=" + s + "; Path=/a; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict" }); };
  if (path === "state") { if (!m) return A({ st: "setup" }); }
  if (path === "setup" && app) return A({ e: "setup" }, 403);
  if (path === "setup") {      // works once only: the first visitor of a new server chooses the password
    if (m) return A({ e: "done" }, 403);
    if (String(b.p || "").length < 10) return A({ e: "short" }, 400);
    const salt = rnd(16), r = await db.prepare("INSERT INTO meta(k, v, t) VALUES('pw', ?, 0) ON CONFLICT(k) DO NOTHING").bind(salt + ":" + await pass(String(b.p), salt)).run();
    return r.meta.changes ? open() : A({ e: "done" }, 403);
  }
  if (path === "login") {
    if (!m) return A({ e: "setup" }, 403);
    const t = now(), fk = "f:" + (await sha(ip + m.v)).slice(0, 24), f = await db.prepare("SELECT v, t FROM meta WHERE k = ?").bind(fk).first();
    if (f && t - f.t < 900 && +f.v >= 8) return A({ e: "wait" }, 429);
    const [salt, h] = m.v.split(":");
    if (same(h, await pass(String(b.p || ""), salt))) { await db.prepare("DELETE FROM meta WHERE k = ?").bind(fk).run(); return open(); }
    await db.prepare("INSERT INTO meta(k, v, t) VALUES(?, '1', ?) ON CONFLICT(k) DO UPDATE SET v = CASE WHEN ? - t < 900 THEN v + 1 ELSE 1 END, t = excluded.t").bind(fk, t, t).run();
    return A({ e: "wrong" }, 401);
  }
  const ck = app ? (/^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("authorization") || "") || [])[1] : (/(?:^|;\s*)fsa=([0-9a-f]{64})/.exec(req.headers.get("cookie") || "") || [])[1], sk = ck && "s:" + await sha(ck);
  const s = sk && await db.prepare("SELECT 1 x FROM meta WHERE k = ? AND t > ?").bind(sk, now()).first();
  if (!s) return A({ st: "login", e: "login" }, path === "state" ? 200 : 401);
  if (path === "state") return A({ st: "in" });
  if (path === "logout") { await db.prepare("DELETE FROM meta WHERE k = ?").bind(sk).run(); return A({ ok: 1 }, 200, app ? {} : { "set-cookie": "fsa=; Path=/a; Max-Age=0; HttpOnly; Secure; SameSite=Strict" }); }
  const mon = /^\d{4}-\d\d$/.test(b.m || "") ? b.m : day(now()).slice(0, 7);
  if (path === "live") return A(await live(db, 1));
  if (path === "home") {
    const t = now(), r = await db.batch([
      db.prepare("SELECT " + ST(t) + " st, COUNT(*) n FROM (SELECT u.t0, " + AC(t) + " FROM usr u WHERE u.nk IS NOT NULL) GROUP BY st").bind(),
      db.prepare("SELECT COUNT(*) n FROM usr WHERE r IS NOT NULL AND nk IS NOT NULL").bind(),
      db.prepare("SELECT d, SUM(s) s FROM mins WHERE d >= ? AND d <= ? GROUP BY d").bind(mon + "-01", mon + "-31")]);
    const c = [0, 0, 0]; for (const x of r[0].results) c[x.st] = x.n;
    return A({ ...(await live(db, 1)), st: c, named: c[0] + c[1] + c[2], refs: r[1].results[0].n, days: r[2].results });
  }
  if (path === "refs") {
    const q = key(String(b.q || "").trim()), t = now();
    if (!q) {
      const r = await db.batch([db.prepare("SELECT c.n, c.t, 1 c, (SELECT COUNT(*) FROM usr u WHERE u.r = '#' || c.k AND u.nk IS NOT NULL) k FROM codes c ORDER BY k DESC, c.k LIMIT 200").bind(),
        db.prepare("SELECT x.n, COUNT(*) k FROM usr u JOIN usr x ON x.id = u.r WHERE u.nk IS NOT NULL AND x.nk IS NOT NULL GROUP BY x.id ORDER BY k DESC, x.nk LIMIT 200").bind()]);
      return A({ by: [...r[0].results, ...r[1].results], l: [] });
    }
    /* names and codes that begin with the letters searched, and everybody they brought */
    const { results } = await db.prepare("SELECT id, n, t0, by, s, " + ST(t) + " st FROM (SELECT u.id, u.n, u.nk, u.t0, COALESCE(x.n, c.n, substr(u.r, 2)) by, COALESCE(x.nk, substr(u.r, 2)) bk, " + AC(t) + ", (SELECT COALESCE(SUM(s), 0) FROM mins d WHERE d.id = u.id AND d.d >= ? AND d.d <= ?) s FROM usr u LEFT JOIN usr x ON x.id = u.r LEFT JOIN codes c ON '#' || c.k = u.r WHERE u.nk IS NOT NULL) WHERE substr(nk, 1, ?) = ? OR substr(bk, 1, ?) = ? ORDER BY st, s DESC, nk LIMIT 2001").bind(mon + "-01", mon + "-31", [...q].length, q, [...q].length, q).all();
    return A({ l: results.slice(0, 2000), cut: results.length > 2000 ? 1 : 0, by: [] });
  }
  if (path === "code") {
    const n = String(b.c || "").normalize("NFC").trim(), k = key(n);
    if (!/^[\p{L}\p{M}\p{N}_.]{2,10}$/u.test(n)) return A({ e: "form" }, 400);
    if (await db.prepare("SELECT 1 x FROM usr WHERE nk = ?").bind(k).first() || !(await db.prepare("INSERT INTO codes(k, n, t, t0) VALUES(?, ?, ?, ?) ON CONFLICT(k) DO NOTHING").bind(k, n, String(b.t || "").slice(0, 60), now()).run()).meta.changes) return A({ e: "taken" }, 409);
    return A({ ok: 1 });
  }
  if (path === "uncode") { await db.prepare("DELETE FROM codes WHERE k = ?").bind(key(String(b.c || ""))).run(); return A({ ok: 1 }); }
  if (path === "cfg") return A({ cfg: await cfg(db, 1) });
  if (path === "setcfg") {
    const i = b.cfg || {}, s = (x, n) => String(x == null ? "" : x).trim().slice(0, n), c = { an: s(i.an, 300), ss: i.ss ? 1 : 0, on: i.on ? 1 : 0, rf: i.rf ? 1 : 0, ad: i.ad ? 1 : 0, em: s(i.em, 120), v: Math.max(0, Math.min(9999, i.v | 0)), u: s(i.u, 300) };
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(c.em)) return A({ e: "em" }, 400);
    if (!/^https:\/\/[^\s<>"']+$/.test(c.u)) return A({ e: "u" }, 400);
    await db.prepare("INSERT INTO meta(k, v, t) VALUES('cfg', ?, 0) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(c)).run();
    return A({ ok: 1, cfg: await cfg(db, 1) });
  }
  if (path === "pw") {
    const [salt, h] = m.v.split(":");
    if (flood("p", ip, 8, 900)) return A({ e: "wait" }, 429);
    if (!same(h, await pass(String(b.o || ""), salt))) return A({ e: "wrong" }, 403);
    if (String(b.p || "").length < 10) return A({ e: "short" }, 400);
    const n = rnd(16);
    await db.batch([db.prepare("UPDATE meta SET v = ? WHERE k = 'pw'").bind(n + ":" + await pass(String(b.p), n)), db.prepare("DELETE FROM meta WHERE k LIKE 's:%' AND k <> ?").bind(sk)]);
    return A({ ok: 1 });
  }
  if (path === "list") {
    const t = now(), pg = Math.max(0, b.pg | 0), so = b.so === "n" ? "t0 DESC" : b.so === "a" ? "nk" : "s DESC, nk", q = key(String(b.q || "").trim()), st = ST(t), a = AC(t);
    const r = await db.batch([db.prepare("SELECT id, n, s, " + st + " st FROM (SELECT u.id, u.n, u.nk, u.t0, " + a + ", (SELECT COALESCE(SUM(s), 0) FROM mins d WHERE d.id = u.id AND d.d >= ? AND d.d <= ?) s FROM usr u WHERE u.nk IS NOT NULL AND instr(u.nk, ?) > 0) ORDER BY st, " + so + " LIMIT 51 OFFSET ?").bind(mon + "-01", mon + "-31", q, pg * 50),
      db.prepare("SELECT " + st + " st, COUNT(*) n FROM (SELECT u.t0, " + a + " FROM usr u WHERE u.nk IS NOT NULL) GROUP BY st").bind()]);
    const c = [0, 0, 0]; for (const x of r[1].results) c[x.st] = x.n;
    return A({ l: r[0].results.slice(0, 50), more: r[0].results.length > 50, all: c[0] + c[1] + c[2], c });
  }
  if (path === "user") {
    const u = await db.prepare("SELECT id, n FROM usr WHERE id = ? AND nk IS NOT NULL").bind(String(b.i)).first();
    if (!u) return A({ e: "none" }, 404);
    const { results } = await db.prepare("SELECT d, s FROM mins WHERE id = ? AND d >= ? AND d <= ? ORDER BY d").bind(u.id, mon + "-01", mon + "-31").all();
    return A({ u, days: results });
  }
  if (path === "wipe") { await wipe(db, String(b.i)); return A({ ok: 1 }); }
  return A({ e: "bad" }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, ip = req.headers.get("cf-connecting-ip") || "", c0 = (req.cf && req.cf.country) || req.headers.get("cf-ipcountry") || "", cc = /^[A-Z]{2}$/.test(c0) ? c0 : "XX";
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400" } });
      if (p === "/admin") { const n = rnd(12); return new Response(PAGE.replaceAll("__N__", n), { headers: { "content-type": "text/html; charset=utf-8", ...SEC, "content-security-policy": "default-src 'none'; script-src 'nonce-" + n + "'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } }); }
      if (p === "/invite") return new Response(INVITE, { headers: { "content-type": "text/html; charset=utf-8", ...SEC, "content-security-policy": "default-src 'none'; script-src 'sha256-" + await inviteHash() + "'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
      if (p.startsWith("/v1/") && req.method === "POST") { await init(env.DB); return await api(p.slice(4), req, env.DB, ip, cc); }
      if (p.startsWith("/a/")) { await init(env.DB); return await admin(p.slice(3), req, env.DB, ip, url); }
      if (p === "/") return new Response("Field Self Attendance server is running.", { headers: { "content-type": "text/plain; charset=utf-8", ...SEC } });
      return new Response("Not found", { status: 404 });
    } catch (e) { console.error(e); return J({ e: "server" }, 500); }
  }
};

const ISCRIPT = 'var u=(location.hash||"").slice(1);try{u=decodeURIComponent(u)}catch(e){u=""}if(/^[^\\s<>]{3,20}$/.test(u)){document.getElementById("u").textContent=u;document.getElementById("w").hidden=false}';
let ih = null;
const inviteHash = async () => ih || (ih = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ISCRIPT))))));
const INVITE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Field Self Attendance</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(150deg,#0a2540,#0b4f6c 55%,#0d7a6e);color:#fff;font:17px/1.6 system-ui,sans-serif;text-align:center}main{padding:28px;max-width:420px}h1{font-size:28px;line-height:1.25;margin:0 0 8px}a{display:block;margin:26px 0;padding:16px;border-radius:14px;background:#fff;color:#0b4f6c;font-weight:700;text-decoration:none}b.u{display:block;font-size:24px;margin-top:4px}div{padding:16px;border:1px solid rgba(255,255,255,.35);border-radius:14px}[hidden]{display:none}</style></head><body><main><h1>Field Self Attendance</h1>Attendance, working hours and salary. Works offline.<a href="${APK}">Download for Android (APK)</a><div id="w" hidden>Invited by<b class="u" id="u" dir="auto"></b><small>Enter this username in the app: Menu &rarr; Referral</small></div></main><script>${ISCRIPT}</script></body></html>`;

const PAGE = String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>FSA Admin</title><style>html,body{margin:0;height:100%}body{display:flex;flex-direction:column}header{flex:none;background:linear-gradient(120deg,#0a2540,#0b4f6c 55%,#0d7a6e);color:#fff;padding:13px 18px;font:700 18px/1.5 system-ui,"Noto Naskh Arabic",sans-serif}#a{flex:1;overflow:auto}
.adm{--ai:#17212f;--am:#5e6b7e;--al:#e3e8ef;--ag:#f5f7f9;--ac:#fff;--ap:#0d7a6e;--ab:#2a9d8f;--as:#e7f3f1;color:var(--ai);background:var(--ag);font:400 16px/1.7 fsaa,fsa,system-ui,"Noto Naskh Arabic",sans-serif;padding:14px 14px 60px;box-sizing:border-box}
.adm.dk{--ai:#e8edf5;--am:#9aa7ba;--al:#2d394b;--ag:#0f141c;--ac:#18202c;--ap:#0f8a7c;--ab:#2fb3a2;--as:#16302f}
.adm *{box-sizing:border-box}.adm [hidden]{display:none!important}.adm button,.adm input,.adm select,.adm textarea{font:inherit;color:inherit;margin:0}.adm button{cursor:pointer}.adm button:disabled{opacity:.45}
.adm :focus-visible{outline:2px solid var(--ab);outline-offset:2px}
.adm .tb{display:flex;gap:4px;position:sticky;top:0;z-index:2;max-width:820px;margin:0 auto 14px;padding:4px;border-radius:14px;background:var(--ac);border:1px solid var(--al)}.adm .tb button{flex:1;border:0;background:none;border-radius:10px;padding:8px 4px;color:var(--am);font-weight:600}.adm .tb .on{background:var(--ap);color:#fff}
.adm .bdy{max-width:820px;margin:auto}.adm .c{background:var(--ac);border:1px solid var(--al);border-radius:16px;padding:16px;margin:0 0 12px}.adm h2{font-size:18px;font-weight:700;margin:0 0 10px}.adm h3{font-size:16px;font-weight:700;margin:20px 0 4px}.adm .m,.adm small{color:var(--am)}.adm small{font-size:13px}.adm .w8{text-align:center;padding:26px 8px}
.adm .ks{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px;margin:0 0 12px}.adm .k{margin:0;padding:12px 8px;text-align:center}.adm .k b{display:block;font-size:26px;line-height:1.25;font-weight:700}.adm .k span{font-size:13px;color:var(--am);line-height:1.4;display:block}.adm .g b{color:#12915a}.adm .d b{color:#d0382b}.adm .lv b{color:var(--ab)}
.adm.dk .g b{color:#3ccf8e}.adm.dk .d b{color:#ff8a80}
.adm .cc{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:4px 20px}.adm .cc div{display:flex;gap:8px}.adm .cc span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.adm .mo{display:flex;align-items:center;gap:8px;margin-bottom:10px}.adm .mo b{flex:1;text-align:center}
.adm .b{border:1px solid var(--al);background:var(--ac);border-radius:11px;padding:7px 14px}.adm .p{border:0;background:var(--ap);color:#fff;font-weight:700;border-radius:12px;padding:11px 18px;width:100%}.adm .x{color:#d0382b}.adm.dk .x{color:#ff8a80}.adm .bk{margin-bottom:12px}
.adm input:not([type=checkbox]),.adm select,.adm textarea{width:100%;border:1px solid var(--al);border-radius:11px;background:var(--ag);padding:10px 12px;min-width:0}.adm .f{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}.adm .f input{flex:1 1 170px;width:auto}.adm .f select{flex:0 1 auto;width:auto}
.adm .acf{margin-top:10px}.adm .acf .p{width:auto;flex:1 1 120px}
.adm .lx{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:14px;color:var(--am);padding:2px 0 10px}.adm .lx span{display:inline-flex;align-items:center;gap:6px}
.adm em{flex:none;display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--al);color:var(--am);font-style:normal;font-weight:700;font-size:15px;line-height:1}.adm em.s0{background:#12915a;color:#fff}.adm em.s2{background:#d0382b;color:#fff}.adm .lx em{width:19px;height:19px;font-size:11px}
.adm .r{display:flex;width:100%;align-items:center;gap:12px;text-align:start;background:none;border:0;border-top:1px solid var(--al);padding:10px 2px}.adm .r>span,.adm .nb{flex:1;min-width:0}.adm .nb{border:0;background:none;text-align:start;padding:0}.adm .r span b,.adm .r small,.adm .nb b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.adm .r i{font-style:normal;text-align:center;line-height:1.3}.adm .r i b{display:block;font-size:18px}
.adm .big{text-align:center}.adm .big>b{display:block;font-size:38px;line-height:1.35}.adm .big small{display:block}
.adm .ch{display:block;width:100%;height:auto;direction:ltr}.adm .ch text{fill:var(--am);font-size:11px;font-family:system-ui,sans-serif}.adm .tp{text-align:center;min-height:1.7em}
.adm .alg{max-width:380px;margin:9vh auto 0;display:grid;gap:12px}.adm .er{color:#d0382b;min-height:1.6em}.adm.dk .er{color:#ff8a80}.adm .er.ok{color:#12915a}.adm.dk .er.ok{color:#3ccf8e}
.adm .asg{display:flex;gap:4px;padding:4px;border-radius:12px;background:var(--ag);margin-bottom:10px}.adm .asg button{flex:1;border:0;background:none;border-radius:9px;padding:8px 4px;color:var(--am);font-weight:600;font-size:14px}.adm .asg .on{background:var(--ac);color:var(--ai);box-shadow:0 1px 3px rgba(16,24,40,.14)}.adm .acs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}.adm .acs button{border:1px solid var(--al);background:none;border-radius:99px;padding:3px 13px;font-size:14px}.adm .acs .on{background:var(--as);border-color:var(--ab)}
.adm .cgf,.adm .pwf{display:grid;gap:14px}.adm .cgf h2,.adm .pwf h2,.adm .cgf h3{margin:0}.adm .tl{display:grid;gap:5px;font-weight:600}.adm .tl input,.adm .tl textarea{font-weight:400;resize:vertical}.adm .asw{display:flex;align-items:center;gap:14px;cursor:pointer}.adm .asw span{flex:1}.adm .asw b,.adm .asw small{display:block;line-height:1.5}
.adm .asw input{appearance:none;flex:none;width:48px;height:28px;border-radius:99px;background:var(--al);position:relative;cursor:pointer;margin:0;transition:background .15s}.adm .asw input::after{content:"";position:absolute;top:3px;inset-inline-start:3px;width:22px;height:22px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:inset-inline-start .15s}.adm .asw input:checked{background:var(--ap)}.adm .asw input:checked::after{inset-inline-start:23px}
</style></head><body><header>FSA Admin</header><main id="a"></main><script nonce="__N__">"use strict";
/* admin panel: the same code runs on the /admin page of the server and inside the app
   o.api(path, body) -> answer; o.save(blob, name); o.on(signedIn, cfg) */
function FSAAdm(root,o){
const E=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";"),$=q=>root.querySelector(q);
let nm;try{nm=new Intl.DisplayNames(["en"],{type:"region"})}catch(e){}
const CN=c=>{if(!c||c=="XX")return"Unknown";try{return nm.of(c)}catch(e){return c}},FL=c=>/^[A-Z]{2}$/.test(c)&&c!="XX"?String.fromCodePoint(...[...c].map(x=>127397+x.charCodeAt(0))):"🌐";
const N=n=>Number(n||0).toLocaleString("en"),MI=s=>s>0?Math.max(1,Math.round(s/60)):0,HM=m=>m<60?"":Math.floor(m/60)+" h"+(m%60?" "+m%60+" min":""),lc=(d,x)=>d.toLocaleDateString("en-GB",x),MN=m=>lc(new Date(m+"-15T12:00"),{month:"long",year:"numeric"}),DT=t=>lc(new Date(t*1000),{day:"numeric",month:"short",year:"numeric"}),DD=d=>d?lc(new Date(d+"T12:00"),{day:"numeric",month:"short",year:"numeric"}):"–";
const mm=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")},sh=(m,n)=>{const d=new Date(+m.slice(0,4),+m.slice(5)-1+n,15);return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")};
const SL=["Active","New","Stopped"],mk=i=>'<em class="s'+i+'" title="'+SL[i]+'">'+(i==1?"•":"✓")+"</em>";
let tab="o",mo=mm(),pg=0,ln=0,tm=0,R=null,rq="",rs="r",rb="",alive=1;
async function P(p,b){const j=await o.api(p,b||{});if(j.http==401&&p!="login"&&p!="pw"){login("login");throw 0}return j}
const err=e=>{if(e===0||!alive)return;const b=$(".bdy");if(b)b.innerHTML='<div class="c m">Could not reach the server. Check the internet and try again.</div>'};
const mbar=()=>'<div class="mo"><button class="b" data-m="'+sh(mo,-1)+'">Previous</button><b>'+MN(mo)+'</b><button class="b" data-m="'+sh(mo,1)+'"'+(mo>=mm()?" disabled":"")+'>Next</button></div>';
function chart(days,f,un){const m=mo,n=new Date(+m.slice(0,4),+m.slice(5),0).getDate(),v=Array(n).fill(0);days.forEach(d=>v[+d.d.slice(8)-1]=f(d));const W=Math.max(280,Math.min(760,root.clientWidth-64)),H=220,L=34,B=22,T=10,top=Math.max(4,...v),st=[1,2,5,10,15,20,30,60,90,120,180,240,360].find(x=>x*4>=top)||Math.ceil(top/4),mx=st*4,w=(W-L-4)/n,y=x=>T+(H-T-B)*(1-x/mx);let s="";
for(let i=0;i<=4;i++)s+='<line x1="'+L+'" x2="'+W+'" y1="'+y(i*st)+'" y2="'+y(i*st)+'" stroke="var(--al)"/><text x="'+(L-6)+'" y="'+(y(i*st)+4)+'" text-anchor="end">'+N(i*st)+"</text>";
v.forEach((q,i)=>{const x=L+i*w;s+='<g data-t="'+(i+1)+" "+MN(m)+": "+N(q)+" "+un+(q>59&&un=="min"?" ("+HM(q)+")":"")+'">'+(q?'<rect x="'+(x+w*.14)+'" y="'+y(q)+'" width="'+w*.72+'" height="'+(y(0)-y(q))+'" rx="2.5" fill="var(--ab)"/>':"")+'<rect x="'+x+'" y="'+T+'" width="'+w+'" height="'+(H-T-B)+'" fill="transparent"/></g>';if(i==0||(i+1)%5==0)s+='<text x="'+(x+w/2)+'" y="'+(H-5)+'" text-anchor="middle">'+(i+1)+"</text>"});
return'<svg class="ch" viewBox="0 0 '+W+" "+H+'" role="img" aria-label="'+un+'">'+s+'</svg><div class="tp m">Tap a bar</div>'}
/* ---- sign in ---- */
function login(st){clearInterval(tm);o.on&&o.on(0);const s=st=="setup";root.innerHTML='<form class="c alg"><h2>'+(s?"Create your admin password":"Admin sign in")+"</h2>"+(s?'<div class="m">At least 10 characters. Do not share it, and keep a written copy in a safe place.</div>':"")+'<input class="p1" type="password" autocomplete="'+(s?"new":"current")+'-password" placeholder="Password" required>'+(s?'<input class="p2" type="password" autocomplete="new-password" placeholder="Same password again" required>':"")+'<button class="p">'+(s?"Save":"Sign in")+'</button><div class="er"></div></form>';
$("form").onsubmit=async e=>{e.preventDefault();const er=$(".er");if(s&&$(".p1").value!=$(".p2").value)return er.textContent="The two passwords are not the same";er.textContent="…";try{const j=await o.api(s?"setup":"login",{p:$(".p1").value});if(j.ok)return start();er.textContent=PE[j.e]||"Something went wrong. Try again."}catch(x){er.textContent="No internet, or the server was not found"}}}
const PE={short:"The password needs at least 10 characters",wrong:"Wrong password",wait:"Too many wrong passwords. Try again in 15 minutes.",done:"The password was already created. Open the page again.",setup:"First open /admin in a browser and create the password"};
/* ---- frame ---- */
function start(){root.innerHTML='<nav class="tb">'+[["o","Overview"],["u","Users"],["r","Referrals"],["c","Control"]].map(([k,l])=>'<button data-tab="'+k+'">'+l+"</button>").join("")+'</nav><div class="bdy"></div>';P("cfg").then(j=>o.on&&o.on(1,j.cfg)).catch(()=>{});go("o")}
function go(t){tab=t;clearInterval(tm);root.querySelectorAll("[data-tab]").forEach(b=>b.classList.toggle("on",b.dataset.tab==t));$(".bdy").innerHTML='<div class="m w8">…</div>';root.scrollTop=0;({o:over,u:users,r:refs,c:ctrl})[t]().catch(err)}
const kp=(n,l,c)=>'<div class="c k'+(c||"")+'"><b>'+N(n)+"</b><span>"+l+"</span></div>";
async function over(){const d=()=>P("home",{m:mo}),h=j=>'<div class="ks">'+kp(j.live,"Online now"," lv")+kp(j.named,"Usernames")+kp(j.st[0],SL[0]," g")+kp(j.st[1],SL[1])+kp(j.st[2],SL[2]," d")+kp(j.refs,"Referrals")+"</div>",cc=j=>{const l=Object.entries(j.c);return'<div class="c"><h2>Online by country</h2>'+(l.length?'<div class="cc">'+l.map(([c,n])=>"<div>"+FL(c)+"<span>"+E(CN(c))+"</span><b>"+N(n)+"</b></div>").join("")+"</div>":'<div class="m">Nobody is online right now</div>')+"</div>"},j=await d();if(tab!="o")return;
$(".bdy").innerHTML='<div class="l1">'+h(j)+cc(j)+'</div><div class="c"><h2>Minutes used by everyone together</h2>'+mbar()+chart(j.days,x=>MI(x.s),"min")+"</div>";
tm=setInterval(()=>{if(!document.hidden&&root.isConnected&&tab=="o")d().then(k=>{const a=$(".l1");if(a)a.innerHTML=h(k)+cc(k)}).catch(()=>{})},2e4)}
/* ---- users ---- */
async function users(){$(".bdy").innerHTML='<div class="c">'+mbar()+'<div class="f"><input class="q" type="search" placeholder="Type a few letters of a username" autocomplete="off"><select class="so"><option value="o">Most minutes first</option><option value="n">Newest first</option><option value="a">By name</option></select></div><div class="lx"></div><div class="ls"></div></div>';let h=0;$(".q").oninput=()=>{clearTimeout(h);h=setTimeout(()=>{pg=0;list().catch(err)},300)};$(".so").onchange=()=>{pg=0;list().catch(err)};pg=0;await list()}
async function list(add){const k=++ln,j=await P("list",{q:$(".q").value,so:$(".so").value,pg,m:mo});if(k!=ln||!$(".ls"))return;$(".lx").innerHTML=[0,1,2].map(i=>"<span>"+mk(i)+SL[i]+": "+N(j.c[i])+"</span>").join("");
const h=j.l.map(u=>'<button class="r" data-i="'+E(u.id)+'"><span><b><bdi>'+E(u.n)+"</bdi></b></span><i><b>"+N(MI(u.s))+"</b><small>min</small></i>"+mk(u.st)+"</button>").join("")+(j.more?'<button class="b mr">Show more</button>':"");const m=$(".mr");m&&m.remove();if(add)$(".ls").insertAdjacentHTML("beforeend",h);else $(".ls").innerHTML=h||'<div class="m w8">'+($(".q").value?"No user found with this name":"Nobody has saved a username yet. As soon as someone does, it appears here.")+"</div>"}
async function user(i){const j=await P("user",{i,m:mo});if(j.e)return go("u");clearInterval(tm);const u=j.u,t=MI(j.days.reduce((s,d)=>s+d.s,0));tab="x";root.scrollTop=0;
$(".bdy").innerHTML='<button class="b bk">‹ Back</button><div class="c big"><h2><bdi>'+E(u.n)+"</bdi></h2><small>"+MN(mo)+"</small><b>"+N(t)+" min</b><small>"+HM(t)+'</small></div><div class="c"><h2>Minutes used each day</h2>'+mbar()+chart(j.days,d=>MI(d.s),"min")+'</div><button class="b x" data-del="'+E(i)+'">Delete this user</button>';cur=i}
let cur="";
/* ---- referrals ---- */
async function refs(){$(".bdy").innerHTML='<div class="c"><h2>Search referrals</h2><div class="f"><input class="rq" type="search" value="'+E(rq)+'" placeholder="First 2 or 3 letters of a name or code" autocomplete="off"></div><div class="rr"></div></div>';let h=0;$(".rq").oninput=()=>{clearTimeout(h);h=setTimeout(()=>{rq=$(".rq").value.trim();rb="";find().catch(err)},300)};await find()}
async function find(){const k=++ln,j=await P("refs",{q:rq,m:mo});if(k!=ln||!$(".rr"))return;R=j;
if(!rq){$(".rr").innerHTML='<h3>Referral codes</h3><div class="m">Give a person a code of 2 or 3 letters. People type this code on the Referral page of the app and are counted under it.</div><form class="f acf"><input class="cd1" maxlength="10" placeholder="Code, for example AZ" autocomplete="off"><input class="cd2" maxlength="60" placeholder="Whose code is it" autocomplete="off"><button class="p">Create code</button></form><div class="er ce"></div>'+(j.by.length?j.by.map(x=>'<div class="r"><button class="nb" data-q="'+E(x.n)+'"><b><bdi>'+E(x.n)+"</bdi></b><small>"+(x.c?"Code"+(x.t?", "+E(x.t):""):"Username")+"</small></button><i><b>"+N(x.k)+"</b><small>referrals</small></i>"+(x.c?'<button class="b x" data-cd="'+E(x.n)+'">Remove</button>':"")+"</div>").join(""):'<div class="m w8">No referrals yet</div>');
$(".acf").onsubmit=async e=>{e.preventDefault();const c=await P("code",{c:$(".cd1").value.trim(),t:$(".cd2").value.trim()});if(c.ok)return find();$(".ce").textContent={form:"A code has 2 to 10 letters or numbers, without spaces",taken:"This code or username already exists"}[c.e]||"Something went wrong"};return}
if(!R.l.some(x=>x.by&&hit(x.by))&&R.l.length)rs="n";else rs="r";show()}
const lo=s=>String(s||"").normalize("NFKC").toLowerCase(),hit=s=>lo(s).startsWith(lo(rq));
const pick=()=>R.l.filter(x=>rs=="r"?x.by&&hit(x.by)&&(!rb||lo(x.by)==rb):hit(x.n));
const cnt=l=>[0,1,2].map(i=>l.filter(x=>x.st==i).length);
function show(){const l=pick(),c=cnt(l),bys=[...new Set(R.l.filter(x=>x.by&&hit(x.by)).map(x=>x.by))],a=R.l.filter(x=>x.by&&hit(x.by)).length,n=R.l.filter(x=>hit(x.n)).length;
$(".rr").innerHTML='<div class="asg"><button data-rs="r" class="'+(rs=="r"?"on":"")+'">Invited by them ('+N(a)+')</button><button data-rs="n" class="'+(rs=="n"?"on":"")+'">Name starts with it ('+N(n)+")</button></div>"+(rs=="r"&&bys.length>1?'<div class="acs"><button data-rb="" class="'+(rb?"":"on")+'">All</button>'+bys.map(b=>'<button data-rb="'+E(lo(b))+'" class="'+(rb==lo(b)?"on":"")+'"><bdi>'+E(b)+"</bdi></button>").join("")+"</div>":"")+
'<div class="ks">'+kp(l.length,"Referrals")+kp(c[0],SL[0]," g")+kp(c[1],SL[1])+kp(c[2],SL[2]," d")+"</div>"+(l.length?'<button class="p pdf">Make a PDF of these</button>':"")+(R.cut?'<div class="er">Too many results: only the first 2000 are shown. Type more letters.</div>':"")+'<div class="er pe"></div>'+(l.map(u=>'<button class="r" data-i="'+E(u.id)+'"><span><b><bdi>'+E(u.n)+"</bdi></b><small>"+(u.by?"Invited by <bdi>"+E(u.by)+"</bdi>, ":"")+DT(u.t0)+"</small></span><i><b>"+N(MI(u.s))+"</b><small>min</small></i>"+mk(u.st)+"</button>").join("")||'<div class="m w8">Nothing found</div>')}
/* ---- PDF: pages are drawn on a canvas, so that every script is printed as it looks on the screen ---- */
async function pdf(){const l=pick(),c=cnt(l),W=1240,H=1754,M=84,RH=50,F="fsaa,fsa,'Noto Naskh Arabic','Segoe UI',system-ui,sans-serif",pages=[];if(document.fonts&&document.fonts.load)try{await Promise.all([document.fonts.load("400 24px fsaa","ا"),document.fonts.load("700 24px fsaa","ا"),document.fonts.load("500 24px fsa","A"),document.fonts.load("700 24px fsa","A")])}catch(e){}
let g,y,cv;const tx=(s,x,yy,z,w,col,al,mw,di)=>{g.font=(w||400)+" "+z+"px "+F;g.fillStyle=col||"#101828";g.textAlign=al||"left";g.direction=di||"ltr";s=String(s);if(mw&&g.measureText(s).width>mw){while(s.length>1&&g.measureText(s+"…").width>mw)s=s.slice(0,-1);s+="…"}g.fillText(s,x,yy)};
const X=[M,M+66,M+426,M+660,M+830,M+945],hd=()=>{g.fillStyle="#e8f2f3";g.fillRect(M,y,W-2*M,RH);["#","Username","Invited by","Joined","Minutes","Status"].forEach((s,i)=>tx(s,X[i]+10,y+33,21,700,"#0b4f6c"));y+=RH};
const np=()=>{cv=document.createElement("canvas");cv.width=W;cv.height=H;g=cv.getContext("2d");g.fillStyle="#fff";g.fillRect(0,0,W,H);y=M;pages.push(cv)};
np();tx("Field Self Attendance",M,y+30,24,700,"#0d7a6e");y+=84;tx("Referral report",M,y+20,46,700);y+=70;tx((rs=="r"?"Search: ":"Name starts with: ")+"\u2068"+(rb&&rs=="r"?(l[0]||{}).by||rb:rq)+"\u2069",M,y+16,28,500,"#344054");y+=48;tx("Date: "+lc(new Date(),{day:"numeric",month:"long",year:"numeric"})+"      Minutes in: "+MN(mo),M,y+12,23,400,"#5b667a");y+=52;
const bw=(W-2*M-60)/4;[[l.length,"Referrals","#101828"],[c[0],SL[0],"#0f8a4b"],[c[1],SL[1],"#5b667a"],[c[2],SL[2],"#c4281c"]].forEach(([n,t,k],i)=>{const x=M+i*(bw+20)+bw;g.strokeStyle="#dfe5ee";g.lineWidth=2;g.strokeRect(x-bw,y,bw,112);tx(N(n),x-bw/2,y+56,44,700,k,"center");tx(t,x-bw/2,y+92,21,500,"#5b667a","center")});y+=146;hd();
const COL=["#0f8a4b","#5b667a","#c4281c"];l.forEach((u,i)=>{if(y+RH>H-M-30){np();hd()}if(i%2){g.fillStyle="#f8fafc";g.fillRect(M,y,W-2*M,RH)}const b=y+33;tx(N(i+1),X[0]+10,b,21,400,"#5b667a");tx("\u2068"+u.n+"\u2069",X[1]+10,b,23,600,"",0,330);tx(u.by?"\u2068"+u.by+"\u2069":"–",X[2]+10,b,21,400,"#344054",0,205);tx(DT(u.t0),X[3]+10,b,19,400,"#344054",0,168);tx(N(MI(u.s))+"",X[4]+10,b,19,500,"#344054",0,100);tx(SL[u.st],X[5]+10,b,19,700,COL[u.st],0,118);g.fillStyle="#e7ecf2";g.fillRect(M,y+RH-1,W-2*M,1);y+=RH});
pages.forEach((p,i)=>{g=p.getContext("2d");tx(N(i+1)+" / "+N(pages.length),W/2,H-44,20,400,"#98a2b3","center",0,"ltr")});
const en=new TextEncoder(),out=[],off=[];let len=0;const put=x=>{const b=typeof x=="string"?en.encode(x):x;out.push(b);len+=b.length},ob=(n,x)=>{off[n]=len;put(n+" 0 obj\n"+x)};put("%PDF-1.4\n%\u00e2\u00e3\n");const K=pages.length;ob(1,"<</Type/Catalog/Pages 2 0 R>>\nendobj\n");ob(2,"<</Type/Pages/Count "+K+"/Kids["+pages.map((_,i)=>3+i*3+" 0 R").join(" ")+"]>>\nendobj\n");
for(let i=0;i<K;i++){const n=3+i*3,im=Uint8Array.from(atob(pages[i].toDataURL("image/jpeg",.88).split(",")[1]),q=>q.charCodeAt(0)),ct="q 595 0 0 842 0 0 cm /I Do Q";ob(n,"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</XObject<</I "+(n+1)+" 0 R>>>>/Contents "+(n+2)+" 0 R>>\nendobj\n");ob(n+1,"<</Type/XObject/Subtype/Image/Width "+W+"/Height "+H+"/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length "+im.length+">>\nstream\n");put(im);put("\nendstream\nendobj\n");ob(n+2,"<</Length "+ct.length+">>\nstream\n"+ct+"\nendstream\nendobj\n")}
const xr=len,T=3+K*3;put("xref\n0 "+T+"\n0000000000 65535 f \n"+off.slice(1).map(v=>String(v).padStart(10,"0")+" 00000 n \n").join("")+"trailer\n<</Size "+T+"/Root 1 0 R>>\nstartxref\n"+xr+"\n%%EOF");
await o.save(new Blob(out,{type:"application/pdf"}),"FSA_Referral_"+(rq.replace(/[^\p{L}\p{M}\p{N}_-]/gu,"")||"all")+"_"+new Date().toISOString().slice(0,10)+".pdf")}
/* ---- control ---- */
async function ctrl(){const c=(await P("cfg")).cfg||{},sw=(k,l,d,v)=>'<label class="asw"><span><b>'+l+"</b><small>"+d+'</small></span><input type="checkbox" data-c="'+k+'"'+(v?" checked":"")+"></label>";if(tab!="c")return;
$(".bdy").innerHTML='<form class="c cgf"><h2>For all users</h2><div class="m">A change here reaches each user the next time the app is opened with internet.</div><label class="tl">Message to everyone (on the home page)<textarea data-c="an" rows="3" maxlength="300" placeholder="Leave empty for no message">'+E(c.an||"")+"</textarea></label>"+sw("ss","Users can take screenshots","When off, no user can. You are the admin, so you always can.",c.ss)+sw("rf","Show the Referral page","Usernames and inviting friends",c.rf!==0)+sw("ad","Show the ad space","Keep it off until real ads are added: the app looks cleaner",c.ad!==0)+'<label class="tl">Contact email<input data-c="em" type="email" dir="ltr" maxlength="120" value="'+E(c.em||"fieldselfattendance@gmail.com")+'"></label><h3>New version</h3><div class="m">When a new APK is ready, type its number here. People with an older version then see an Update button.</div><label class="tl">Latest version number<input data-c="v" inputmode="numeric" dir="ltr" maxlength="4" value="'+(c.v||"")+'"></label><label class="tl">Download link<input data-c="u" dir="ltr" maxlength="300" value="'+E(c.u||"https://github.com/fieldselfattendance/field-self-attendance/releases/download/apk/FSA.apk")+'"></label><button class="p">Save</button><div class="er"></div></form><form class="c pwf"><h2>Change the admin password</h2><input class="ao1" type="password" autocomplete="current-password" placeholder="Old password" required><input class="n1" type="password" autocomplete="new-password" placeholder="New password, at least 10 characters" required><button class="b">Change password</button><div class="er"></div></form><button class="b x out">Sign out</button>';
$(".cgf").onsubmit=async e=>{e.preventDefault();const b={},er=$(".cgf .er");root.querySelectorAll("[data-c]").forEach(i=>b[i.dataset.c]=i.type=="checkbox"?+i.checked:i.value.trim());b.v=+b.v||0;try{const j=await P("setcfg",{cfg:b});er.className=j.ok?"er ok":"er";er.textContent=j.ok?"Saved":{em:"This email address is not valid",u:"The link must start with https://"}[j.e]||"Something went wrong";if(j.ok&&o.on)o.on(1,j.cfg)}catch(x){er.className="er";er.textContent="Not saved. Check the internet."}};
$(".pwf").onsubmit=async e=>{e.preventDefault();const er=$(".pwf .er");try{const j=await P("pw",{o:$(".ao1").value,p:$(".n1").value});er.className=j.ok?"er ok":"er";er.textContent=j.ok?"Password changed":PE[j.e]||"Something went wrong";if(j.ok)e.target.reset()}catch(x){er.textContent="Check the internet"}};}
/* ---- taps ---- */
root.onclick=async e=>{const t=e.target,q=s=>t.closest(s);let b;const g=q("g[data-t]");if(g){g.closest("svg").nextElementSibling.textContent=g.dataset.t;return}
try{if(b=q("[data-tab]"))go(b.dataset.tab);else if(b=q("[data-m]")){mo=b.dataset.m;if(tab=="x")await user(cur);else go(tab)}
else if(q(".bk"))go(R&&bkr?"r":"u");else if(b=q("[data-i]")){bkr=tab=="r";await user(b.dataset.i)}else if(q(".mr")){pg++;await list(1)}
else if(b=q("[data-del]")){if(!b.dataset.s){b.dataset.s=1;b.textContent="Sure? Tap again to delete";return}await P("wipe",{i:b.dataset.del});go("u")}
else if(b=q("[data-q]")){rq=b.dataset.q;rb="";$(".rq").value=rq;await find()}else if(b=q("[data-rs]")){rs=b.dataset.rs;show()}else if(b=q("[data-rb]")){rb=b.dataset.rb;show()}
else if(b=q("[data-cd]")){if(!b.dataset.s){b.dataset.s=1;b.textContent="Sure?";return}await P("uncode",{c:b.dataset.cd});await find()}
else if(b=q(".pdf")){b.disabled=true;const s=b.textContent;b.textContent="Making the PDF…";try{await pdf()}catch(x){const p=$(".pe");if(p)p.textContent="The PDF could not be made"}b.disabled=false;b.textContent=s}
else if(q(".out")){await P("logout");login("login")}}catch(x){err(x)}};
let bkr=false;
root.classList.add("adm");root.dir="ltr";root.lang="en";root.innerHTML='<div class="m w8">…</div>';
o.api("state",{}).then(j=>j.st=="in"?start():login(j.st)).catch(()=>{root.innerHTML='<div class="c m">Could not reach the server. Check the internet and open this again.</div>'});
return{stop(){alive=0;clearInterval(tm)}}}

const a=document.getElementById("a"),d=matchMedia("(prefers-color-scheme:dark)"),k=()=>a.classList.toggle("dk",d.matches);d.addEventListener("change",k);
FSAAdm(a,{api:async(p,b)=>{const r=await fetch("/a/"+p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)}),j=await r.json();j.http=r.status;return j},save(b,n){const l=document.createElement("a");l.href=URL.createObjectURL(b);l.download=n;document.body.appendChild(l);l.click();l.remove();setTimeout(()=>URL.revokeObjectURL(l.href),6e4)}});k();
</script></body></html>`;
