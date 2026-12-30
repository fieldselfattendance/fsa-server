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
      return J(await live(db));
    }
    if (!known && flood("n", ip, 60, 3600)) return J({ e: "slow" }, 429);
    const q = [db.prepare("INSERT INTO usr(id, k, t0, t1) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET t1 = excluded.t1").bind(b.i, k, t, t),
      db.prepare("INSERT INTO live(id, c, t) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET c = excluded.c, t = excluded.t").bind(b.i, cc, t), ...parcel(db, known, b, t)];
    await db.batch(q);
    const g = known && known.nk ? null : await used(db, b.i, t);
    return J({ ...(await live(db, 1)), n: known ? known.n : null, r: known && known.nk ? await refs(db, b.i) : 0, by: !!(known && known.r), s: b.s || 0, q: known ? Math.max(known.seq, Number.isInteger(b.s) ? b.s : 0) : 0, g: g ? 1 : 0 });
  }
  if (!known) return J({ e: "new" }, 409);
  if (path === "name") {
    if (flood("m", ip, 60, 3600)) return J({ e: "slow" }, 429);
    if (known.nk) return J({ ok: 1, n: known.n });          // one username per phone, set once
    if (await used(db, b.i, t)) return J({ e: "used" }, 409);
    const n = String(b.n || "").normalize("NFC").trim();
    if (!NAME.test(n) || RESERVED.test(n)) return J({ e: "form" }, 400);
    try { await db.prepare("UPDATE usr SET n = ?, nk = ?, t0 = ?, t1 = ? WHERE id = ? AND nk IS NULL").bind(n, key(n), t, t, b.i).run(); }
    catch (e) { if (/UNIQUE/i.test(String(e))) return J({ e: "taken" }, 409); throw e; }
    return J({ ok: 1, n });
  }
  if (path === "by") {         // who invited this person: once, not oneself
    if (flood("m", ip, 60, 3600)) return J({ e: "slow" }, 429);
    if (known.r) return J({ ok: 1 });
    const u = await db.prepare("SELECT id, r FROM usr WHERE nk = ?").bind(key(String(b.n || "").trim())).first();
    if (!u || u.id === b.i || u.r === b.i) return J({ e: "none" }, 404);
    await db.prepare("UPDATE usr SET r = ? WHERE id = ? AND r IS NULL").bind(u.id, b.i).run();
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
  const A = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", ...SEC, ...h } });
  if (req.method !== "POST" || req.headers.get("origin") !== url.origin) return A({ e: "bad" }, 403);
  let b; try { b = JSON.parse(await req.text()); } catch { return A({ e: "bad" }, 400); }
  const m = await db.prepare("SELECT v FROM meta WHERE k = 'pw'").first();
  const open = async () => { const s = rnd(32), t = now() + 2592000; await db.prepare("INSERT INTO meta(k, v, t) VALUES(?, '1', ?)").bind("s:" + await sha(s), t).run(); return A({ ok: 1 }, 200, { "set-cookie": "fsa=" + s + "; Path=/a; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict" }); };
  if (path === "state") { if (!m) return A({ st: "setup" }); }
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
  const ck = (/(?:^|;\s*)fsa=([0-9a-f]{64})/.exec(req.headers.get("cookie") || "") || [])[1], sk = ck && "s:" + await sha(ck);
  const s = sk && await db.prepare("SELECT 1 x FROM meta WHERE k = ? AND t > ?").bind(sk, now()).first();
  if (!s) return A({ st: "login", e: "login" }, path === "state" ? 200 : 401);
  if (path === "state") return A({ st: "in" });
  if (path === "logout") { await db.prepare("DELETE FROM meta WHERE k = ?").bind(sk).run(); return A({ ok: 1 }, 200, { "set-cookie": "fsa=; Path=/a; Max-Age=0; HttpOnly; Secure; SameSite=Strict" }); }
  const mon = /^\d{4}-\d\d$/.test(b.m || "") ? b.m : day(now()).slice(0, 7);
  if (path === "list") {
    /* 0 regular: used on 3 or more days of the last 7 - 1 new or now and then - 2 left: not used for 7 days */
    const t = now(), wk = day(t - 518400), pg = Math.max(0, b.pg | 0), so = b.so === "n" ? "t0 DESC" : b.so === "a" ? "nk" : "s DESC, nk", q = key(String(b.q || "").trim());
    const st = "CASE WHEN a >= 3 THEN 0 WHEN a > 0 OR t0 > " + (t - 604800) + " THEN 1 ELSE 2 END", a = "(SELECT COUNT(*) FROM mins w WHERE w.id = u.id AND w.d >= '" + wk + "') a";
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
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } });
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

const PAGE = String.raw`<!DOCTYPE html><html lang="ur" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>FSA ایڈمن</title><style>
:root{--ink:#101828;--mut:#5b667a;--line:#e4e9f1;--bg:#f5f7fb;--card:#fff;--ac:#0d7a6e;--bar:#12a08c;--soft:#e8f5f2;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--ink:#e8edf5;--mut:#9aa7ba;--line:#2d394b;--bg:#0f141c;--card:#18202c;--ac:#4fd1bd;--bar:#22b39e;--soft:#16302f;color-scheme:dark}}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.7 system-ui,"Noto Naskh Arabic",sans-serif}
header{position:sticky;top:0;z-index:2;background:linear-gradient(120deg,#0a2540,#0b4f6c 55%,#0d7a6e);color:#fff;padding:12px 16px;display:flex;align-items:center;gap:12px}header b{flex:1;font-size:18px}
main{max-width:860px;margin:auto;padding:16px 14px 60px}button,input,select{font:inherit;color:inherit}button{cursor:pointer}
header button,.b{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;padding:7px 14px}header button{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.3);color:#fff}
.c{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px}.c+.c{margin-top:12px}.m,small{color:var(--mut)}h2{font-size:17px;margin:0 0 10px}.big{text-align:center}.big b{display:block;font-size:40px;line-height:1.3}.big small{display:block;min-height:1.7em}
.f{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}.f input,.f select,.l input{border:1px solid var(--line);border-radius:10px;background:var(--bg);padding:9px 12px;min-width:0}.f input{flex:1 1 180px}
.r{display:flex;width:100%;align-items:center;gap:10px;text-align:start;background:none;border:0;border-top:1px solid var(--line);padding:11px 2px}.r:hover{background:var(--soft)}.r>span{flex:1;min-width:0}.r span b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.r i{font-style:normal;text-align:center;line-height:1.25}.r i b{font-size:19px;display:block}
em{flex:none;display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--line);color:var(--mut);font-style:normal;font-weight:800;font-size:16px;line-height:1}em.g{background:#12a150;color:#fff}em.d{background:#d92d20;color:#fff}.lg{display:flex;flex-wrap:wrap;gap:6px 16px;padding:4px 0 12px;font-size:14px;color:var(--mut)}.lg span{display:inline-flex;align-items:center;gap:6px}.lg em{width:20px;height:20px;font-size:12px}
.l{max-width:380px;margin:12vh auto;display:grid;gap:12px}.p{background:#0d7a6e;border:0;color:#fff;font-weight:700;border-radius:10px;padding:11px}.er{color:#d92d20;min-height:1.7em}.x{color:#d92d20}
.mo{display:flex;align-items:center;gap:10px;margin-bottom:6px}.mo b{flex:1;text-align:center}svg{display:block;width:100%;height:auto;direction:ltr}svg text{fill:var(--mut);font-size:11px;font-family:system-ui}rect.h{fill:transparent}g:hover rect.v{opacity:.75}.tp{min-height:1.7em;text-align:center}
</style></head><body><header><b id="t">FSA ایڈمن</b><button id="bk" hidden>واپس</button><button id="out" hidden>لاگ آؤٹ</button></header><main id="a"></main><script nonce="__N__">
"use strict";const $=i=>document.getElementById(i),E=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";"),a=$("a");
const N=n=>Number(n||0).toLocaleString("en"),MI=s=>s>0?Math.max(1,Math.round(s/60)):0,HM=m=>m<60?"":Math.floor(m/60)+" گھنٹے"+(m%60?" "+m%60+" منٹ":""),MN=m=>new Date(m+"-15").toLocaleDateString("ur-PK-u-nu-latn",{month:"long",year:"numeric"});
async function P(p,b){const r=await fetch("/a/"+p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b||{})}),j=await r.json();if(r.status==401&&p!="login"){login("login");throw 0}j.http=r.status;return j}
const mm=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")},sh=(m,n)=>{const d=new Date(+m.slice(0,4),+m.slice(5)-1+n,15);return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")};
const SG=["<em class=\"g\" title=\"باقاعدگی سے چلا رہا ہے\">✓</em>","<em title=\"نیا یا کبھی کبھار\">•</em>","<em class=\"d\" title=\"چلانا چھوڑ دیا\">✓</em>"];let pg=0,mo="";const head=(t,b)=>{$("t").textContent=t;$("bk").hidden=!b;$("out").hidden=false};
function chart(days,m,f,un){const n=new Date(+m.slice(0,4),+m.slice(5),0).getDate(),v=Array(n).fill(0);days.forEach(d=>v[+d.d.slice(8)-1]=f(d));const W=Math.max(300,Math.min(760,a.clientWidth-62)),H=230,L=34,B=22,T=10,top=Math.max(4,...v),st=[1,2,5,10,15,20,30,60,90,120,180,240,360].find(x=>x*4>=top)||360,mx=st*4,w=(W-L-4)/n,y=x=>T+(H-T-B)*(1-x/mx);let s="";for(let i=0;i<=4;i++)s+='<line x1="'+L+'" x2="'+W+'" y1="'+y(i*st)+'" y2="'+y(i*st)+'" stroke="var(--line)"/><text x="'+(L-6)+'" y="'+(y(i*st)+4)+'" text-anchor="end">'+N(i*st)+'</text>';
v.forEach((q,i)=>{const x=L+i*w;s+='<g data-t="'+(i+1)+" "+MN(m)+": "+N(q)+" "+un+(q>59?" ("+HM(q)+")":"")+'">'+(q?'<rect class="v" x="'+(x+w*.14)+'" y="'+y(q)+'" width="'+w*.72+'" height="'+(y(0)-y(q))+'" rx="2.500" fill="var(--bar)"/>':"")+'<rect class="h" x="'+x+'" y="'+T+'" width="'+w+'" height="'+(H-T-B)+'"/></g>';if(i==0||(i+1)%5==0)s+='<text x="'+(x+w/2)+'" y="'+(H-5)+'" text-anchor="middle">'+(i+1)+'</text>'});return'<svg viewBox="0 0 '+W+" "+H+'" role="img" aria-label="'+E(un)+'">'+s+'</svg><div class="tp m">گراف کی کسی لکیر پر دبائیں</div>'}
document.addEventListener("click",tip);document.addEventListener("pointerover",tip);function tip(e){const g=e.target.closest&&e.target.closest("g[data-t]");if(g)g.closest("svg").nextElementSibling.textContent=g.dataset.t}
const mbar=m=>'<div class="mo"><button class="b" data-m="'+sh(m,-1)+'">پچھلا</button><b>'+MN(m)+'</b><button class="b" data-m="'+sh(m,1)+'"'+(m>=mm()?" disabled":"")+'>اگلا</button></div>';
function login(st){$("bk").hidden=$("out").hidden=true;$("t").textContent="FSA ایڈمن";const s=st=="setup";a.innerHTML='<form class="l c"><h2>'+(s?"اپنا ایڈمن پاس ورڈ بنائیں":"ایڈمن لاگ اِن")+'</h2>'+(s?'<div class="m">کم از کم 10 حروف۔ یہ پاس ورڈ کسی کو نہ دیں اور لکھ کر محفوظ رکھیں۔</div>':"")+'<input id="p" type="password" autocomplete="'+(s?"new":"current")+'-password" placeholder="پاس ورڈ" required>'+(s?'<input id="p2" type="password" autocomplete="new-password" placeholder="دوبارہ وہی پاس ورڈ" required>':"")+'<button class="p">'+(s?"محفوظ کریں":"داخل ہوں")+'</button><div class="er"></div></form>';
a.querySelector("form").onsubmit=async e=>{e.preventDefault();const er=a.querySelector(".er");if(s&&$("p").value!=$("p2").value)return er.textContent="دونوں پاس ورڈ ایک جیسے نہیں";const j=await P(s?"setup":"login",{p:$("p").value});if(j.ok)return home();er.textContent={short:"پاس ورڈ کم از کم 10 حروف کا ہو",wrong:"پاس ورڈ غلط ہے",wait:"بہت بار غلط پاس ورڈ۔ 15 منٹ بعد کوشش کریں",done:"پاس ورڈ پہلے سے بن چکا ہے۔ صفحہ دوبارہ کھولیں"}[j.e]||"کچھ غلط ہوا، دوبارہ کوشش کریں"}}
async function home(m){mo=m||mo||mm();m=mo;head("FSA ایڈمن",0);a.innerHTML='<div class="c"><h2>یوزر نیم: <span id="al">–</span></h2>'+mbar(m)+'<div class="f"><input id="q" placeholder="یوزر نیم تلاش کریں"><select id="so"><option value="o">زیادہ منٹ پہلے</option><option value="n">نئے پہلے</option><option value="a">نام کی ترتیب</option></select></div><div class="lg" id="lg"></div><div id="ls"></div></div>';
a.onclick=e=>{const b=e.target.closest("[data-m]"),r=e.target.closest("[data-i]");if(b)home(b.dataset.m);else if(r)user(r.dataset.i,mo);else if(e.target.id=="mr"){pg++;list(1)}};let h=0;$("q").oninput=()=>{clearTimeout(h);h=setTimeout(()=>{pg=0;list()},300)};$("so").onchange=()=>{pg=0;list()};pg=0;await list()}
let ln=0;async function list(add){const k=++ln,j=await P("list",{q:$("q").value,so:$("so").value,pg,m:mo});if(k!=ln||!$("ls"))return;$("al").textContent=N(j.all);$("lg").innerHTML=SG.map((x,i)=>'<span>'+x+["باقاعدہ","نیا / کبھی کبھار","چھوڑ گیا"][i]+": "+N(j.c[i])+'</span>').join("");const h=j.l.map(u=>'<button class="r" data-i="'+E(u.id)+'"><span><b><bdi>'+E(u.n)+'</bdi></b></span><i><b>'+N(MI(u.s))+'</b><small>منٹ</small></i>'+SG[u.st]+'</button>').join("")+(j.more?'<button class="b" id="mr">مزید دکھائیں</button>':"");if($("mr"))$("mr").remove();if(add)$("ls").insertAdjacentHTML("beforeend",h);else $("ls").innerHTML=h||'<div class="m">کوئی یوزر نہیں ملا</div>'}
async function user(i,m){mo=m;const j=await P("user",{i,m});if(j.e)return home();const u=j.u,t=MI(j.days.reduce((s,d)=>s+d.s,0));head(u.n,1);scrollTo(0,0);
a.innerHTML='<div class="c big"><small>'+MN(m)+' میں کل</small><b>'+N(t)+' منٹ</b><small>'+HM(t)+'</small></div><div class="c"><h2>ہر دن کتنے منٹ چلایا</h2>'+mbar(m)+chart(j.days,m,d=>MI(d.s),"منٹ")+'</div><p><button class="b x" id="del">یہ یوزر ڈیلیٹ کریں</button></p>';
a.onclick=async e=>{const b=e.target.closest("[data-m]");if(b)return user(i,b.dataset.m);if(e.target.id=="del"){if(!e.target.dataset.s){e.target.dataset.s=1;e.target.textContent="پکا؟ ڈیلیٹ کرنے کے لیے دوبارہ دبائیں";return}await P("wipe",{i});home()}}}
$("bk").onclick=()=>home();$("out").onclick=async()=>{await P("logout");login("login")};
P("state").then(j=>j.st=="in"?home():login(j.st)).catch(()=>a.textContent="سرور سے رابطہ نہیں ہوا");
</script></body></html>`;
