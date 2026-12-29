// 디스코드 VIP·VVIP 역할을 읽어서 codes.json(입장 명단)을 만들고,
// 처음 등급을 받은 사람에게 봇이 개인 메시지로 입장 코드를 보냅니다.
// 깃허브 Actions에서 1시간마다 실행됩니다. 비밀 값은 저장소 Secrets에 넣습니다.
import { createHmac, createHash, randomBytes, pbkdf2Sync, createCipheriv, createDecipheriv } from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const { DISCORD_TOKEN, GUILD_ID, VIP_ROLE_ID, VVIP_ROLE_ID, ADMIN_ROLE_ID, CODE_SALT, SITE_URL, DRY_RUN } = process.env;
for (const [k, v] of Object.entries({ DISCORD_TOKEN, GUILD_ID, VIP_ROLE_ID, VVIP_ROLE_ID, CODE_SALT })) {
  if (!v) { console.log(`설정 값 ${k} 이(가) 아직 없어서 이번에는 건너뛰어요. 저장소 Settings > Secrets and variables > Actions 에 넣어 주세요.`); process.exit(0); }
}
const API = process.env.DISCORD_API || "https://discord.com/api/v10";
const HEAD = { Authorization: `Bot ${DISCORD_TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (weapon-master-sync, 1.0)" };
const SITE = SITE_URL || "https://jmk021106-ui.github.io/weapon-master/";
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, opt = {}) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(API + path, { ...opt, headers: HEAD });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep(((j.retry_after || 1) + 0.2) * 1000); continue; }
    if (!r.ok) { const t = await r.text(); const e = new Error(`${path} ${r.status} ${t}`); e.status = r.status; e.body = t; throw e; }
    return r.status === 204 ? null : r.json();
  }
  throw new Error(`${path} 요청이 계속 제한돼요`);
}

// 사람마다 고정되는 코드: 디스코드 사용자 ID + 비밀 값으로 만듭니다 (WM-XXXX-XXXX).
const ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function codeFor(userId, rev = 0) {
  const d = createHmac("sha256", CODE_SALT).update(String(userId) + (rev ? ":r" + rev : "")).digest();
  let s = ""; for (let i = 0; i < 8; i++) s += ABC[d[i] % 32];
  return `WM-${s.slice(0, 4)}-${s.slice(4)}`;
}
const norm = c => c.toUpperCase().replace(/[^A-Z0-9]/g, "");
const sha = s => createHash("sha256").update(s).digest("hex");
const idKey = id => sha(CODE_SALT + ":id:" + id).slice(0, 24); // 공개 파일에 실제 ID를 남기지 않기 위함
const mask = n => (n || "?").slice(0, 2) + "***";

const members = [];
let after = "0";
for (;;) {
  const batch = await api(`/guilds/${GUILD_ID}/members?limit=1000&after=${after}`);
  members.push(...batch);
  if (batch.length < 1000) break;
  after = batch[batch.length - 1].user.id;
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
// 관리자 설정: 만료일(exp), 차단(block), 재발급 횟수(rev). 키는 공개해도 되는 idKey입니다.
const ADM = readJson("admin.json", {});
const EXP = ADM.exp || {}, BLOCK = new Set(ADM.block || []), REV = ADM.rev || {};
const todayKST = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
// 자동 사용 기한: VIP·VVIP 역할을 처음 확인한 날부터 한 달 (그날 포함, 한 달 뒤 전날까지).
// start.json 에 시작일을 적어 둡니다. 처음 만들 때 이미 있던 멤버는 "old"(자동 기한 없음, 관리자가 직접 입력).
// 관리자가 직접 넣은 기한(admin.json)이 항상 먼저입니다. 역할이 빠졌다가 다시 받으면 그날부터 다시 한 달.
const START0 = readJson("start.json", null), START = { ...(START0 || {}) }, initStart = !START0;
const addM = d => { const [y, m, dd] = d.split("-").map(Number); const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); const t = new Date(Date.UTC(y, m, Math.min(dd, last))); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };
const autoExp = k => START[k] && START[k] !== "old" ? addM(START[k]) : "";
const effExp = k => EXP[k] || autoExp(k);
const expired = k => !!effExp(k) && effExp(k) < todayKST;
const codes = {}, codeExp = {}, tiers = new Map();
// 관리자가 직접 만든 코드(디스코드 멤버가 아닌 공용 계정): admin.json 의 extra = { 이름: "VIP" | "VVIP" }
const EXTRA = Object.entries(ADM.extra || {}).filter(([, t]) => t === "VIP" || t === "VVIP");
const pseudo = EXTRA.map(([n, t]) => ({ user: { id: "extra:" + n, username: "직접 만든 코드" }, nick: n, roles: [t === "VVIP" ? VVIP_ROLE_ID : VIP_ROLE_ID], extra: true }));
// 체험 코드: admin.json 의 trial = { 메모: { t: "VIP"|"VVIP", exp: "끝나는 시각(ISO)" } } — 끝나는 시각이 지나면 자동으로 막혀요.
// 체험 코드는 VVIP 권한으로 열리고, 사이트에서 VIP·VVIP 화면을 골라 볼 수 있어요 (codes.json trial).
const TRIALH = {};
for (const [n, v] of Object.entries(ADM.trial || {})) if (v && v.exp) pseudo.push({ user: { id: "trial:" + n, username: "체험 코드" }, nick: n, roles: [VVIP_ROLE_ID], extra: true, trial: v.exp });
for (const m of [...members, ...pseudo]) {
  if (!m.user || m.user.bot) continue;
  const roles = m.roles || [];
  const tier = ADMIN_ROLE_ID && roles.includes(ADMIN_ROLE_ID) ? "ADMIN" : roles.includes(VVIP_ROLE_ID) ? "VVIP" : roles.includes(VIP_ROLE_ID) ? "VIP" : null;
  if (!tier) continue;
  const k = idKey(m.user.id), rev = REV[k] || 0;
  if (tier !== "ADMIN" && !m.extra && !(k in START)) START[k] = initStart ? "old" : todayKST;
  const st = tier === "ADMIN" ? "ok" : BLOCK.has(k) ? "block" : m.trial ? (Date.parse(m.trial) <= Date.now() ? "exp" : "ok") : expired(k) ? "exp" : "ok";
  const h = sha(norm(codeFor(m.user.id, rev)));
  tiers.set(m.user.id, { tier, name: m.nick || m.user.global_name || m.user.username, user: m.user.username, k, rev, st, extra: !!m.extra, h, trial: m.trial || "" });
  if (st !== "ok") continue;
  if (m.trial) { codes[h] = tier; codeExp[h] = m.trial; TRIALH[h] = 1; continue; }
  codes[h] = tier;
  if (tier !== "ADMIN" && effExp(k)) codeExp[h] = effExp(k);
}
// ── 기기 수 제한: 한 코드를 최근 7일 동안 서로 다른 기기 DEV_MAX대보다 많이 쓰면 자동으로 잠그고, 본인과 관리자에게 DM ──
// 기기 기록은 사이트가 GoatCounter에 남기는 "기기/코드해시/기기ID/종류" 기록에서 읽어요.
// 관리자가 관리 페이지에서 "확인했어요·잠금 풀기"를 누르면 admin.json devok[k]=그날 → 그날까지의 기기는 세지 않아요.
// 1분마다 도는 경우, 무거운 일(사용 기록·접속 기록 모으기)은 5분에 한 번만 (관리 페이지 "지금 갱신"·GitHub 예약 실행은 항상)
const HEAVY = process.env.FULL_RUN === "1" || process.env.GITHUB_EVENT_NAME === "schedule" || !process.env.GITHUB_EVENT_NAME || new Date().getUTCMinutes() % 5 === 0;
const GC = process.env.GOATCOUNTER_TOKEN, GC_SITE = process.env.GOATCOUNTER_SITE || "https://mandu.goatcounter.com";
const DEV_MAX = 3, DEV_DAYS = 7;
let HITS = null;
async function gcHits() {
  if (HITS) return HITS;
  const end = new Date(); end.setUTCMinutes(0, 0, 0); end.setUTCHours(end.getUTCHours() + 1);
  const start = new Date(end.getTime() - 30 * 864e5);
  const hits = [], ex = [];
  for (let pg = 0; pg < 60; pg++) {
    const q = new URLSearchParams({ start: start.toISOString(), end: end.toISOString(), limit: "100", group: "day" });
    ex.forEach(x => q.append("exclude_paths", x));
    const r = await fetch(`${GC_SITE}/api/v0/stats/hits?${q}`, { headers: { Authorization: `Bearer ${GC}`, "Content-Type": "application/json" } });
    if (r.status === 429) { await sleep(2000); pg--; continue; }
    if (!r.ok) throw new Error(`GoatCounter ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json(); (j.hits || []).forEach(h => { hits.push(h); ex.push(String(h.path_id)); });
    if (!j.more || !(j.hits || []).length) break;
    await sleep(300);
  }
  return HITS = hits;
}
const DEVS = new Map(); // k → [{id, kind, first, last}]
const DB0 = readJson("devblock.json", null), DB = { ...(DB0 || {}) }, DEVOK = ADM.devok || {};
if (GC) {
  try {
    const byH10 = new Map([...tiers.values()].map(x => [x.h.slice(0, 10), x]));
    for (const h of await gcHits()) {
      const mm = /기기\/([0-9a-f]{10})\/([0-9a-z]{6,16})\/([^/?#]+)(?:\/([^/?#]+))?(?:\/([^/?#]+))?/.exec(decodeURIComponent(h.path || "")); if (!mm) continue;
      const x = byH10.get(mm[1]); if (!x) continue;
      const days = (h.stats || []).filter(s => (s.daily || 0) > 0).map(s => s.day).sort(); if (!days.length) continue;
      const L = DEVS.get(x.k) || []; DEVS.set(x.k, L);
      const e = L.find(d => d.id === mm[2]);
      const nk = mm[4] && mm[4] !== "-" ? mm[4] : "";
      const md = mm[5] && mm[5] !== "-" ? mm[5] : "";
      if (e) { e.first = e.first < days[0] ? e.first : days[0]; e.last = e.last > days[days.length - 1] ? e.last : days[days.length - 1]; if (nk && !e.nicks.includes(nk)) e.nicks.push(nk); if (md) e.model = md; }
      else L.push({ id: mm[2], kind: mm[3], first: days[0], last: days[days.length - 1], nicks: nk ? [nk] : [], model: md });
    }
    // 같은 폰 묶기: OS가 같고, 모델이 같거나(모르면 통과) 닉네임이 하나라도 같으면 한 대로 셈
    for (const L of DEVS.values()) {
      const P = L.map((_, i) => i), f = i => P[i] === i ? i : (P[i] = f(P[i]));
      const os = d => d.kind.split(" ")[0];
      for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
        const a = L[i], b = L[j];
        if (os(a) !== os(b)) continue; if (a.model && b.model && a.model !== b.model) continue;
        if (!a.nicks.some(n => b.nicks.includes(n))) continue;
        P[f(i)] = f(j);
      }
      L.forEach((d, i) => d.g = f(i));
    }
    const grp = A => new Set(A.map(d => d.g)).size;
    const since = new Date(Date.parse(todayKST) - (DEV_DAYS - 1) * 864e5).toISOString().slice(0, 10);
    const admins = [...tiers.entries()].filter(([, x]) => x.tier === "ADMIN" && !x.extra).map(([id]) => id);
    const dm = async (id, text) => { if (DRY_RUN) { console.log("[연습] DM: " + text.split("\n")[0]); return true; } try { const ch = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: id }) }); await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify({ content: text }) }); await sleep(1200); return true; } catch (e) { console.log(`기기 알림 DM 실패 (${e.status || "?"})`); return false; } };
    for (const [id, x] of tiers) {
      if (x.tier === "ADMIN" || x.extra) { delete DB[x.k]; continue; }
      const ok = DEVOK[x.k] || "";
      if (DB[x.k] && ok && DB[x.k].at <= ok) delete DB[x.k]; // 관리자가 풀어 줌
      const act = (DEVS.get(x.k) || []).filter(d => d.last >= since && d.last > ok);
      if (!DB[x.k] && grp(act) > DEV_MAX && x.st === "ok") {
        DB[x.k] = { at: todayKST, n: grp(act), kinds: act.map(d => d.kind) };
        console.log(`기기 ${grp(act)}대 → 자동 잠금: ${mask(x.name)}`);
      }
      const b = DB[x.k]; if (!b) continue;
      if (x.st === "ok") { x.st = "dev"; delete codes[x.h]; delete codeExp[x.h]; }
      if (!b.u && !x.extra) b.u = (await dm(id, `무기마스터 합성 추천기 입장 코드가 최근 ${DEV_DAYS}일 동안 **기기 ${b.n}대**에서 쓰여서 **자동으로 잠겼어요.**\n입장 코드는 다른 사람과 같이 쓰면 안 되고, 공유하면 영구적으로 이용이 제한될 수 있어요.\n모두 본인 기기라면 관리자에게 말해 주세요. 확인되면 다시 풀어 드려요.`)) ? 1 : 0;
      if (!b.a && admins.length) { let s = 0; for (const a of admins) s += await dm(a, `⚠ **코드 공유 의심** — ${x.name} (@${x.user}, ${x.tier})\n최근 ${DEV_DAYS}일 동안 기기 ${b.n}대에서 써서 자동으로 잠갔어요.\n기기: ${(act.length ? act.map(d => d.kind + (d.model ? " · " + d.model : "") + (d.nicks.length ? ` (닉: ${d.nicks.join("/")})` : "")) : b.kinds).join(", ")}\n관리 페이지 › 멤버 관리에서 확인하고 풀 수 있어요.\n${SITE}?p=admin`) ? 1 : 0; b.a = s ? 1 : 0; }
    }
    const live = new Set([...tiers.values()].map(x => x.k)); for (const k of Object.keys(DB)) if (!live.has(k)) delete DB[k];
  } catch (e) { console.log("기기 기록을 못 가져왔어요: " + e.message); }
}
{ const so = o => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  if (JSON.stringify(so(DB)) !== JSON.stringify(so(DB0 || {}))) fs.writeFileSync("devblock.json", JSON.stringify(so(DB), null, 1) + "\n"); }
{ const live = new Set([...tiers.values()].filter(x => x.tier !== "ADMIN").map(x => x.k));
  for (const k of Object.keys(START)) if (!live.has(k)) delete START[k];
  const so = o => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  if (JSON.stringify(so(START)) !== JSON.stringify(so(START0 || {})) || initStart) fs.writeFileSync("start.json", JSON.stringify(so(START), null, 1) + "\n"); }

const sent = readJson("sent.json", {});
let dmOk = 0, dmFail = 0; const FRESH = new Set();
for (const [id, { tier, name, k, rev, st, extra }] of tiers) {
  if (st !== "ok" || extra) continue;
  const want = rev ? `${tier}#${rev}` : tier;
  if (sent[k] === want) continue; // 이미 안내함 (같은 등급·같은 코드)
  const first = !sent[k], prevRev = first ? 0 : +(String(sent[k]).split("#")[1] || 0);
  const lb = tier === "ADMIN" ? "관리자" : tier, exp = effExp(k) && effExp(k) < "9999" && tier !== "ADMIN" ? `\n이용 기간: ${effExp(k)}까지` : "";
  const text = first
    ? `무기마스터 합성 추천기 입장 코드가 나왔어요.\n\n입장 코드: **${codeFor(id, rev)}**\n등급: ${lb}${exp}\n사이트: ${SITE}\n\n다른 사람에게 알려 주지 마세요. 디스코드 등급이 없어지거나 기간이 끝나면 코드도 자동으로 막혀요.`
    : prevRev !== rev
    ? `무기마스터 합성 추천기 입장 코드가 **새로 바뀌었어요.**\n\n새 입장 코드: **${codeFor(id, rev)}**\n예전 코드는 이제 쓸 수 없어요. 사이트에서 '코드 바꾸기'를 눌러 새 코드를 넣어 주세요.\n사이트: ${SITE}`
    : `무기마스터 합성 추천기 등급이 **${lb}**(으)로 바뀌었어요. 입장 코드는 그대로 쓰면 돼요.${exp}`;
  if (DRY_RUN) { console.log(`[연습] ${mask(name)} 에게 보낼 메시지 (${want})`); sent[k] = want; FRESH.add(k); continue; }
  try {
    const ch = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: id }) });
    await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify({ content: text }) });
    sent[k] = want; FRESH.add(k); dmOk++;
  } catch (e) {
    dmFail++;
    console.log(`개인 메시지 실패: ${mask(name)} (${e.status || "?"}) - 서버 멤버의 개인 메시지 허용이 꺼져 있을 수 있어요. 다음 실행 때 다시 보내요.`);
  }
  await sleep(1200);
}
// 사용 기한 알림 DM: 3일 전 · 끝난 날 · 기한이 늘어났을 때. notified.json 에 보낸 기록을 남겨 한 번씩만 보냅니다.
// 처음 실행할 때는 지금 기한만 기록하고 보내지 않아요. 3일 전·끝남 알림은 한국 시간 10시~22시에만 보내요.
{
  const N0 = readJson("notified.json", null), N = { ...(N0 || {}) }, init = !N0;
  const hourKST = (new Date().getUTCHours() + 9) % 24, day = hourKST >= 10 && hourKST < 22;
  const md = d => `${+d.slice(5, 7)}월 ${+d.slice(8, 10)}일`;
  const dleft = d => Math.round((Date.parse(d) - Date.parse(todayKST)) / 864e5);
  let ok = 0, fail = 0;
  const ENDED = [];
  for (const [id, x] of tiers) {
    if (x.tier === "ADMIN" || x.extra) continue;
    const e = effExp(x.k), real = e && e < "9999" ? e : "", r = N[x.k] || {};
    let text = null, mark = null;
    if (init) { N[x.k] = { e: real }; continue; }
    if (real !== (r.e || "") && !(r.e === undefined && !real)) {
      if (real && (!r.e || real > r.e) && x.st === "ok" && sent[x.k] && !FRESH.has(x.k)) { text = r.e ? `무기마스터 합성 추천기 이용 기간이 **${md(real)}까지 연장**됐어요. 감사합니다!\n사이트: ${SITE}` : `무기마스터 합성 추천기 이용 기간은 **${md(real)}까지**예요.\n사이트: ${SITE}`; }
      mark = { e: real };
    } else if (real && x.st === "ok" && dleft(real) <= 3 && dleft(real) >= 0 && r.d3 !== real && day) {
      text = `무기마스터 합성 추천기 이용 기간이 **${dleft(real) === 0 ? "오늘" : dleft(real) + "일 뒤"}(${md(real)})** 끝나요.\n계속 쓰시려면 관리자에게 연장을 요청해 주세요.`;
      mark = { ...r, e: real, d3: real };
    } else if (real && x.st === "exp" && r.end !== real && day) {
      text = `무기마스터 합성 추천기 이용 기간(${md(real)}까지)이 끝나서 입장 코드가 잠겼어요.\n연장하면 같은 코드로 바로 다시 쓸 수 있어요. 관리자에게 문의해 주세요.`;
      mark = { ...r, e: real, end: real };
      ENDED.push(`${x.name} (${x.tier}, ${md(real)}까지)`);
    }
    if (!mark) { if (!N[x.k]) N[x.k] = { e: real }; continue; }
    if (text && !DRY_RUN) {
      try { const ch = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: id }) }); await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify({ content: text }) }); ok++; await sleep(1200); }
      catch (err) { fail++; console.log(`기한 알림 실패: ${mask(x.name)} (${err.status || "?"})`); continue; }
    } else if (text) console.log(`[연습] ${mask(x.name)} 기한 알림: ${text.split("\n")[0]}`);
    N[x.k] = mark;
  }
  const live = new Set([...tiers.values()].map(x => x.k)); for (const k of Object.keys(N)) if (!live.has(k)) delete N[k];
  const so = o => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  if (init || JSON.stringify(so(N)) !== JSON.stringify(so(N0 || {}))) fs.writeFileSync("notified.json", JSON.stringify(so(N), null, 1) + "\n");
  if (ok || fail) console.log(`기한 알림 DM 성공 ${ok} / 실패 ${fail}`);
  if (ENDED.length) {
    const admins = [...tiers.entries()].filter(([, x]) => x.tier === "ADMIN" && !x.extra).map(([id]) => id);
    const msg = `⏰ **이용 기간이 끝난 멤버 ${ENDED.length}명** (입장 코드 잠김)\n${ENDED.map(n => "· " + n).join("\n")}`;
    for (const a of admins) { if (DRY_RUN) { console.log("[연습] 관리자 DM: " + msg.split("\n")[0]); continue; } try { const dc = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: a }) }); await api(`/channels/${dc.id}/messages`, { method: "POST", body: JSON.stringify({ content: msg, allowed_mentions: { parse: [] } }) }); await sleep(1200); } catch (e) { console.log(`만료 알림 관리자 DM 실패 (${e.status || "?"})`); } }
  }
}
// 등급이 없어진 사람은 안내 기록도 지워서, 나중에 다시 등급을 받으면 다시 안내합니다.
const keep = new Set([...tiers.values()].filter(x => x.st === "ok" || x.st === "dev").map(x => x.k));
for (const k of Object.keys(sent)) if (!keep.has(k)) delete sent[k];

const sortObj = o => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const prev = readJson("codes.json", { codes: {} });
const changed = JSON.stringify(sortObj(prev.codes || {})) !== JSON.stringify(sortObj(codes)) || JSON.stringify(sortObj(prev.exp || {})) !== JSON.stringify(sortObj(codeExp));
const lock = Object.fromEntries([...tiers.values()].filter(x => x.st === "dev").map(x => [x.h, "dev"]));
const changed2 = changed || JSON.stringify(sortObj(prev.lock || {})) !== JSON.stringify(sortObj(lock)) || JSON.stringify(sortObj(prev.trial || {})) !== JSON.stringify(sortObj(TRIALH));
if (changed2) fs.writeFileSync("codes.json", JSON.stringify({ updated: new Date().toISOString(), codes: sortObj(codes), exp: sortObj(codeExp), lock: sortObj(lock), trial: sortObj(TRIALH) }, null, 1) + "\n");
fs.writeFileSync("sent.json", JSON.stringify(sortObj(sent), null, 1) + "\n");

// 관리자 전용 멤버 코드표: 관리자 각자의 입장 코드로만 열리게 암호화해서 저장합니다.
const ORDER = { ADMIN: 0, VVIP: 1, VIP: 2 };
// ── 접속 기록(시각까지): GoatCounter "Individual pageviews"를 켜 두면 CSV 내보내기로 접속 하나하나를 받아요 (1시간에 한 번).
// 새로 생긴 것만 받아서 visits.enc.json(비밀 값으로 암호화)에 30일치를 모아 둬요.
const VIS = new Map(); // k → [[iso, kind, nick]]
if (GC) {
  const vkey = createHash("sha256").update(CODE_SALT + ":visits").digest();
  const enc = o => { const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", vkey, iv); const ct = Buffer.concat([c.update(JSON.stringify(o)), c.final(), c.getAuthTag()]); return { iv: iv.toString("base64"), ct: ct.toString("base64") }; };
  const dec = e => { const b = Buffer.from(e.ct, "base64"), d = createDecipheriv("aes-256-gcm", vkey, Buffer.from(e.iv, "base64")); d.setAuthTag(b.subarray(b.length - 16)); return JSON.parse(Buffer.concat([d.update(b.subarray(0, b.length - 16)), d.final()]).toString()); };
  const V0 = readJson("visits.enc.json", null); let V = { last: 0, v: [] };
  try { if (V0 && V0.data) V = { last: V0.last || 0, v: dec(V0.data) }; } catch (e) { console.log("접속 기록 파일을 못 열었어요. 새로 모아요."); }
  const csv = t => { const rows = []; let r = [], f = "", q = false; for (let i = 0; i < t.length; i++) { const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true; else if (c === ",") { r.push(f); f = ""; } else if (c === "\n" || c === "\r") { if (c === "\r" && t[i + 1] === "\n") i++; r.push(f); rows.push(r); r = []; f = ""; } else f += c; }
    if (f || r.length) { r.push(f); rows.push(r); } return rows; };
  const GH = { Authorization: `Bearer ${GC}`, "Content-Type": "application/json" };
  let added = 0;
  const dueX = HEAVY; // 5분마다 새 접속 기록만 가져와요
  if (dueX) try {
    const r = await fetch(`${GC_SITE}/api/v0/export`, { method: "POST", headers: GH, body: JSON.stringify({ format: "csv", start_from_hit_id: V.last || 0 }) });
    if (!r.ok) throw new Error(`내보내기 시작 ${r.status} ${(await r.text()).slice(0, 150)}`);
    let ex = await r.json();
    for (let i = 0; i < 40 && !ex.finished_at && !ex.error; i++) { await sleep(3000); const g = await fetch(`${GC_SITE}/api/v0/export/${ex.id}`, { headers: GH }); if (g.ok) ex = await g.json(); }
    if (ex.error) throw new Error("내보내기 오류 " + ex.error);
    if (!ex.finished_at) throw new Error("내보내기가 아직 안 끝났어요");
    if (ex.num_rows > 0) {
      const d = await fetch(`${GC_SITE}/api/v0/export/${ex.id}/download`, { headers: GH });
      if (!d.ok) throw new Error(`내려받기 ${d.status}`);
      let buf = Buffer.from(await d.arrayBuffer()); if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      const rows = csv(buf.toString("utf8")); const hd = rows.shift() || [];
      if (/^\d+$/.test(hd[0] || "") && hd[1] === "Path") hd.shift(); else if (/^\d+,?Path$/.test(hd[0] || "")) hd[0] = "Path";
      if (hd[0] !== "Path" || hd.indexOf("Date") < 0) throw new Error("내보내기 형식이 바뀌었어요: " + hd.slice(0, 3).join(","));
      const iD = hd.indexOf("Date");
      for (const row of rows) { let p = row[0] || ""; try { p = decodeURIComponent(p); } catch {}
        const mm = /기기\/([0-9a-f]{10})\/([0-9a-z]{6,16})\/([^/?#]+)(?:\/([^/?#]+))?(?:\/([^/?#]+))?/.exec(p); if (!mm) continue;
        V.v.push([mm[1], mm[2], mm[3], mm[4] && mm[4] !== "-" ? mm[4] : "", row[iD] || row[row.length - 1], mm[5] && mm[5] !== "-" ? mm[5] : ""]); added++; }
    }
    console.log(`접속 기록 내보내기 성공: 새 기록 ${ex.num_rows || 0}줄 (그중 기기 기록 ${added}개)`);
    if (ex.last_hit_id) V.last = ex.last_hit_id;
  } catch (e) { console.log("접속 기록(시각)을 못 가져왔어요: " + e.message + " — GoatCounter Settings에서 Individual pageviews를 켜 주세요."); }
  const cut = new Date(Date.now() - 31 * 864e5).toISOString(); V.v = V.v.filter(x => x[4] >= cut);
  if (added || !V0 || (V0.last || 0) !== V.last) { fs.writeFileSync("visits.enc.json", JSON.stringify({ last: V.last, data: enc(V.v) }) + "\n"); console.log(`접속 기록 ${added}개 추가 · 30일치 ${V.v.length}개`); }
  const byH10 = new Map([...tiers.values()].map(x => [x.h.slice(0, 10), x.k]));
  for (const [h10, , kind, nick, t, md] of V.v) { const k = byH10.get(h10); if (!k) continue; const L = VIS.get(k) || []; VIS.set(k, L); L.push([t, kind, nick, md || ""]); }
  for (const L of VIS.values()) { L.sort((a, b) => b[0].localeCompare(a[0])); L.splice(60); }
}
const list = [...tiers.entries()].map(([id, x]) => ({ n: x.name, u: x.user, t: x.tier, c: codeFor(id, x.rev), k: x.k, s: x.st, e: x.trial || effExp(x.k), tr: x.trial ? 1 : 0, a: START[x.k] || "", x: x.extra ? 1 : 0, dv: (DEVS.get(x.k) || []).sort((p, q) => q.last.localeCompare(p.last)).map(d => [d.kind, d.first, d.last, d.nicks, d.model || "", d.g]), ab: DB[x.k] ? DB[x.k].at : "", ok: DEVOK[x.k] || "", vs: VIS.get(x.k) || [] }))
  .sort((a, b) => ORDER[a.t] - ORDER[b.t] || a.n.localeCompare(b.n, "ko"));
const plain = JSON.stringify(list);
const ph = sha(CODE_SALT + ":members:" + plain);
const prevM = readJson("members.enc.json", {});
if (prevM.h !== ph) {
  const gcm = (key, data) => { const iv = randomBytes(12); const c = createCipheriv("aes-256-gcm", key, iv); const ct = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]); return { iv: iv.toString("base64"), ct: ct.toString("base64") }; };
  const ck = randomBytes(32), salt = randomBytes(16);
  const keys = list.filter(x => x.t === "ADMIN").map(x => gcm(pbkdf2Sync(norm(x.c), salt, 200000, 32, "sha256"), ck));
  fs.writeFileSync("members.enc.json", JSON.stringify({ updated: new Date().toISOString(), h: ph, salt: salt.toString("base64"), it: 200000, keys, data: gcm(ck, Buffer.from(plain)) }) + "\n");
  console.log(`멤버 코드표 갱신 (관리자 ${keys.length}명이 열 수 있음)`);
}
const cnt = t => [...tiers.values()].filter(x => x.tier === t).length;
const nb = [...tiers.values()].filter(x => x.st !== "ok").length;
console.log(`서버 멤버 ${members.length}명 확인 · 관리자 ${cnt("ADMIN")}명 · VVIP ${cnt("VVIP")}명 · VIP ${cnt("VIP")}명 · 차단·만료 ${nb}명 · 명단 ${changed ? "바뀜" : "그대로"} · 메시지 성공 ${dmOk} / 실패 ${dmFail}`);

// 멤버별 사용 기록: GoatCounter에 쌓인 "사용/…" 기록을 1시간에 한 번 모아서 관리자만 열 수 있게 암호화해 둡니다.
// 저장소 Secrets에 GOATCOUNTER_TOKEN(통계 읽기 권한 API 키)이 있어야 동작해요.
const prevU = readJson("usage.enc.json", {});
const dueU = HEAVY; // 5분마다 갱신
if (GC && dueU) {
  try {
    const hits = await gcHits();
    const byH = new Map(list.map(x => [sha(norm(x.c)).slice(0, 10), x]));
    const U = new Map();
    for (const h of hits) {
      const p = decodeURIComponent(h.path || "");
      const m = /사용\/([0-9a-f]{10})\/([^/?#]+)/.exec(p), mm = /분\/([0-9a-f]{10})\/([^/?#]+)/.exec(p); if (!m && !mm) continue;
      const mem = byH.get((m || mm)[1]); if (!mem) continue;
      const u = U.get(mem.k) || { f: {}, m: {}, days: new Set(), dd: {} }; U.set(mem.k, u);
      let c = 0; for (const s of h.stats || []) if ((s.daily || 0) > 0) {
        c += s.daily; u.days.add(s.day); const e = u.dd[s.day] || (u.dd[s.day] = [0, 0, {}, {}]);
        if (mm) { e[1] += s.daily; e[3][mm[2]] = (e[3][mm[2]] || 0) + s.daily; } else { if (m[2] === "입장") e[0] += s.daily; e[2][m[2]] = (e[2][m[2]] || 0) + s.daily; }
      }
      if (c) { if (mm) u.m[mm[2]] = (u.m[mm[2]] || 0) + c; else u.f[m[2]] = (u.f[m[2]] || 0) + c; }
    }
    const rows = list.map(x => { const u = U.get(x.k); const d = u ? [...u.days].sort() : [];
      return { n: x.n, u: x.u, t: x.t, e: x.e, l: d[d.length - 1] || "", d: d.length, f: u ? u.f : {}, m: u ? u.m : {}, dd: u ? Object.entries(u.dd).sort((a, b) => b[0].localeCompare(a[0])).map(([k, v]) => [k, v[0], v[1], v[2], v[3]]) : [] }; });
    const plainU = JSON.stringify(rows), uh = sha(CODE_SALT + ":usage:" + plainU);
    if (uh === prevU.h) { console.log("사용 기록 그대로"); } else {
    const gcm = (key, data) => { const iv = randomBytes(12); const c = createCipheriv("aes-256-gcm", key, iv); const ct = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]); return { iv: iv.toString("base64"), ct: ct.toString("base64") }; };
    const ck = randomBytes(32), salt = randomBytes(16);
    const keys = list.filter(x => x.t === "ADMIN").map(x => gcm(pbkdf2Sync(norm(x.c), salt, 200000, 32, "sha256"), ck));
    fs.writeFileSync("usage.enc.json", JSON.stringify({ updated: new Date().toISOString(), h: uh, salt: salt.toString("base64"), it: 200000, keys, data: gcm(ck, Buffer.from(plainU)) }) + "\n");
    console.log(`사용 기록 갱신: 기록 ${hits.length}줄 · 사용한 멤버 ${U.size}명`); }
  } catch (e) { console.log("사용 기록을 못 가져왔어요: " + e.message); }
} else if (!GC) console.log("GOATCOUNTER_TOKEN이 없어서 사용 기록은 건너뛰어요.");

// ── 보스카드 수령 체크표: 매일 새벽 1시(한국 시간)에 새 표를 올리고, ✅ 반응을 누른 사람 이름을 표에 적어요 ──
// 채널은 이름으로 찾아요 (admin.json check = { category: "VIP", channel: "채팅" } 로 바꿀 수 있음). 표 메시지 번호만 check.json 에 저장.
{
  const CFG = { category: "VIP", channel: "채팅", ...(ADM.check || {}) };
  const day = new Date(Date.now() + 9 * 3600e3 - 3600e3).toISOString().slice(0, 10); // 새벽 1시에 날짜가 바뀌는 "체크 날짜"
  const S0 = readJson("check.json", null), S = { ...(S0 || {}) };
  const low = s => String(s || "").toLowerCase().replace(/[\s\-_|·・]+/g, "");
  try {
    if (CFG.off) throw new Error("꺼 둠");
    const chs = await api(`/guilds/${GUILD_ID}/channels`);
    const cats = chs.filter(c => c.type === 4 && low(c.name).includes(low(CFG.category)));
    const cand = chs.filter(c => (c.type === 0 || c.type === 5) && low(c.name).includes(low(CFG.channel)) && cats.some(k => k.id === c.parent_id));
    const ch = cand.find(c => low(c.name) === low(CFG.channel)) || cand[0];
    if (process.env.CHECK_DEBUG) console.log('체크표 채널 목록: ' + chs.filter(c => c.type === 4).map(k => k.name + ' > ' + chs.filter(c => c.parent_id === k.id && (c.type === 0 || c.type === 5)).map(c => c.name).join(', ')).join(' / ') + ' / (분류 없음) > ' + chs.filter(c => !c.parent_id && (c.type === 0 || c.type === 5)).map(c => c.name).join(', '));
    const chh = ch ? sha(ch.id).slice(0, 12) : "";
    if (S.msg && S.chh !== chh) { // 채널이 바뀌었거나 잘못 올린 표는 지움
      for (const c of chs.filter(c => c.type === 0 || c.type === 5)) { if (sha(c.id).slice(0, 12) === chh) continue; try { if (!DRY_RUN) await api(`/channels/${c.id}/messages/${S.msg}`, { method: "DELETE" }); console.log(`예전 체크표를 지웠어요 (#${c.name})`); break; } catch (e) { if (e.status !== 404 && e.status !== 403) console.log(`예전 체크표 삭제 실패 (${e.status || "?"})`); } }
      delete S.msg; delete S.day; delete S.txt;
    }
    S.chh = chh;
    if (!ch) throw new Error(`"${CFG.category}" 안의 "${CFG.channel}" 채널을 못 찾았어요 — 봇이 그 채널을 볼 수 있게 권한을 주세요`);
    const me = await api(`/users/@me`);
    const E = encodeURIComponent("✅");
    const md = d => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`, next = new Date(Date.parse(day) + 864e5).toISOString().slice(0, 10);
    const who = new Map(members.map(m => [m.user.id, m.nick || m.user.global_name || m.user.username]));
    const want = [...tiers.entries()].filter(([, x]) => !x.extra && x.st === "ok" && (x.tier === "VIP" || x.tier === "VVIP")).map(([id]) => id);
    const body = got => {
      const ok = got.filter(id => want.includes(id)).map(id => who.get(id) || "?"), not = want.filter(id => !got.includes(id)).map(id => who.get(id) || "?");
      return `📋 **보스카드 수령 체크**\n보스카드를 다 받았으면 아래 ✅를 눌러 주세요.\n✅ **받음 ${ok.length}명**\n⬜ **아직 ${not.length}명**`;
    };
    if (S.day !== day || !S.msg) {
      if (DRY_RUN) console.log("[연습] 새 수령 체크표:\n" + body([]));
      else {
        // 어제 표에서 누가 체크했는지 기록해 두고(아이디는 가려서 저장), 3일 연속 체크 안 한 사람을 관리자에게 DM
        if (S.msg && S.day) {
          try {
            const us = await api(`/channels/${ch.id}/messages/${S.msg}/reactions/${E}?limit=100`);
            const hid = id => sha("chk:" + id).slice(0, 12);
            S.h = { ...(S.h || {}), [S.day]: { c: us.map(u => u.id).filter(id => id !== me.id).map(hid), w: want.map(hid) } };
            const days = Object.keys(S.h).sort().reverse(); for (const d of days.slice(10)) delete S.h[d];
            const miss3 = want.filter(id => { const h = hid(id); let n = 0; for (const d of days.slice(0, 10)) { const r = S.h[d]; if (r && r.w.includes(h) && !r.c.includes(h)) n++; else break; } return n === 3; });
            if (miss3.length && false) { // 관리자 요청(12/29): 3일 연속 미체크 DM은 보내지 않아요
              const names = miss3.map(id => who.get(id) || "?");
              console.log(`3일 연속 체크 안 함: ${miss3.length}명`);
              const admins = [...tiers.entries()].filter(([, x]) => x.tier === "ADMIN" && !x.extra).map(([id]) => id);
              for (const a of admins) { if (DRY_RUN) { console.log("[연습] DM: " + names.join(", ")); continue; } try { const dc = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: a }) }); await api(`/channels/${dc.id}/messages`, { method: "POST", body: JSON.stringify({ content: `📋 **보스카드 수령 체크 — 3일 연속 체크 안 한 사람** (${md(days[2])}~${md(days[0])})\n${names.join(", ")}` }) }); await sleep(1200); } catch (e) { console.log(`미체크 알림 DM 실패 (${e.status || "?"})`); } }
            }
          } catch (e) { console.log(`어제 체크 기록을 못 읽었어요 (${e.status || "?"})`); }
        }
        if (S.msg) { try { await api(`/channels/${ch.id}/messages/${S.msg}`, { method: "DELETE" }); } catch (e) { console.log(`어제 체크표를 못 지웠어요 (${e.status || "?"})`); } }
        const m = await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify({ content: body([]), allowed_mentions: { parse: [] } }) });
        await api(`/channels/${ch.id}/messages/${m.id}/reactions/${E}/@me`, { method: "PUT" });
        try { await api(`/channels/${ch.id}/pins/${m.id}`, { method: "PUT" }); } catch (e) { console.log(`체크표 고정 실패 (${e.status || "?"}) — 봇에 메시지 관리 권한이 필요해요`); }
        S.day = day; S.msg = m.id; S.txt = sha(body([])).slice(0, 16);
        console.log(`새 수령 체크표를 올렸어요 (#${ch.name})`);
      }
    } else {
      /* 같은 표가 두 번 올라간 경우(실행이 겹칠 때) 지금 표만 남기고 지워요 */
      try { const rec = await api(`/channels/${ch.id}/messages?limit=30`); for (const x of rec) if (x.author && x.author.id === me.id && x.id !== S.msg && String(x.content || "").startsWith("📋 **보스카드 수령 체크**")) { if (DRY_RUN) { console.log("[연습] 겹친 체크표 지움"); continue; } await api(`/channels/${ch.id}/messages/${x.id}`, { method: "DELETE" }); console.log("겹쳐 올라간 체크표를 지웠어요"); await sleep(500); } } catch (e) { console.log(`겹친 체크표 확인 실패 (${e.status || "?"})`); }
      const us = await api(`/channels/${ch.id}/messages/${S.msg}/reactions/${E}?limit=100`);
      const got = us.map(u => u.id).filter(id => id !== me.id);
      const t = body(got), th = S.txt;
      const cur = await api(`/channels/${ch.id}/messages/${S.msg}`).catch(() => null);
      if (cur && cur.content !== t) { if (!DRY_RUN) await api(`/channels/${ch.id}/messages/${S.msg}`, { method: "PATCH", body: JSON.stringify({ content: t, allowed_mentions: { parse: [] } }) }); console.log(`수령 체크표 갱신: 받음 ${got.filter(id => want.includes(id)).length}명`); }
    }
  } catch (e) { if (e.message !== "꺼 둠") console.log("수령 체크표: " + e.message); }
  if (JSON.stringify(S) !== JSON.stringify(S0 || {})) fs.writeFileSync("check.json", JSON.stringify({ day: S.day, msg: S.msg, txt: S.txt, chh: S.chh, h: S.h }, null, 1) + "\n");
}

// 디스코드 상자(테두리 있는 틀) 메시지: 컴포넌트 V2 컨테이너 안에 글자를 넣어요
const boxMsg = (txt, color) => ({ flags: 1 << 15, components: [{ type: 17, ...(color ? { accent_color: color } : {}), components: [{ type: 10, content: txt }] }], allowed_mentions: { parse: [] } });
const NAVY = 0x3B4F8C;
const codeMsg = txt => ({ content: "```\n" + String(txt).replace(/\*\*/g, "").replace(/```/g, "") + "\n```", allowed_mentions: { parse: [] } });
// ── 추방 기록: 감사 로그에서 새 "멤버 추방"을 찾아 이름에 "추방"이 들어간 채널에 올려요 (모두가 보는 채널) ──
// 처음 켤 때는 예전 추방은 올리지 않고 지금부터만. 마지막으로 올린 기록 번호만 kick.json 에 저장.
{
  const CFG = { channel: "추방", ...(ADM.kick || {}) };
  const K0 = readJson("kick.json", null), K = JSON.parse(JSON.stringify(K0 || {}));
  try {
    if (CFG.off) throw new Error("꺼 둠");
    const chs = await api(`/guilds/${GUILD_ID}/channels`);
    const low = s => String(s || "").toLowerCase().replace(/[\s\-_|·・]+/g, "");
    const ch = chs.find(c => (c.type === 0 || c.type === 5) && low(c.name).includes(low(CFG.channel)));
    if (!ch) throw new Error(`이름에 "${CFG.channel}"이 들어간 채널이 아직 없어요`);
    const r = await api(`/guilds/${GUILD_ID}/audit-logs?action_type=20&limit=25`);
    const ents = (r.audit_log_entries || []).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const users = new Map((r.users || []).map(u => [u.id, u]));
    if (!K.last) { K.last = ents.length ? ents[ents.length - 1].id : "0"; console.log("추방 기록: 지금부터 올려요"); }
    if (!K.fix1 && !DRY_RUN) { // 예전 형식(@아이디 표시) 글에서 아이디 빼기 (한 번만)
      const me = await api(`/users/@me`), ms = await api(`/channels/${ch.id}/messages?limit=30`);
      for (const x of ms) if (x.author && x.author.id === me.id && /^🚪 \*\*추방\*\* — .* \(@[^)]+\) · /.test(x.content)) await api(`/channels/${ch.id}/messages/${x.id}`, { method: "PATCH", body: JSON.stringify({ content: x.content.replace(/ \(@[^)]+\) · /, " · "), allowed_mentions: { parse: [] } }) });
      K.fix1 = 1;
    }
    if (!K.hello && !DRY_RUN) { await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify(codeMsg("📋 추방 기록 채널이에요. 앞으로 멤버가 추방되면 여기에 표시돼요.")) }); K.hello = 1; console.log("추방 기록: 안내 글을 올렸어요"); }
    if (!K.fix2 && !DRY_RUN) { // 예전에 올린 일반 글을 상자 모양으로 다시 올림 (한 번만)
      const me = await api(`/users/@me`), ms = (await api(`/channels/${ch.id}/messages?limit=30`)).filter(x => x.author && x.author.id === me.id && x.content).reverse();
      for (const x of ms) { await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify(boxMsg(x.content)) }); await api(`/channels/${ch.id}/messages/${x.id}`, { method: "DELETE" }); await sleep(800); }
      K.fix2 = 1; console.log(`추방 기록: 예전 글 ${ms.length}개를 상자 모양으로 바꿨어요`);
    }
    if (!K.fix3 && !DRY_RUN) { // 상자에 남색 줄 넣기 (한 번만)
      const me = await api(`/users/@me`), ms = (await api(`/channels/${ch.id}/messages?limit=30`)).filter(x => x.author && x.author.id === me.id && x.components && x.components[0] && x.components[0].type === 17);
      for (const x of ms) { const t = ((x.components[0].components || [])[0] || {}).content; if (!t) continue; await api(`/channels/${ch.id}/messages/${x.id}`, { method: "PATCH", body: JSON.stringify(boxMsg(t, NAVY)) }); await sleep(600); }
      K.fix3 = 1; console.log(`추방 기록: 상자 ${ms.length}개에 남색 넣음`);
    }
    if (!K.fix4 && !DRY_RUN) { // 상자 글을 코드 블록 모양으로 다시 올림 (한 번만)
      const me = await api(`/users/@me`), ms = (await api(`/channels/${ch.id}/messages?limit=30`)).filter(x => x.author && x.author.id === me.id && x.components && x.components[0] && x.components[0].type === 17).reverse();
      for (const x of ms) { const t = ((x.components[0].components || [])[0] || {}).content; if (!t) continue; await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify(codeMsg(t)) }); await api(`/channels/${ch.id}/messages/${x.id}`, { method: "DELETE" }); await sleep(800); }
      K.fix4 = 1; console.log(`추방 기록: ${ms.length}개를 코드 블록 모양으로 바꿈`);
    }
    else for (const e of ents) {
      if (BigInt(e.id) <= BigInt(K.last)) continue;
      const u = users.get(e.target_id) || {}, nm = u.global_name || u.username || "알 수 없음";
      const t = new Date(Number((BigInt(e.id) >> 22n) + 1420070400000n) + 9 * 3600e3), hm = `${t.getUTCMonth() + 1}/${t.getUTCDate()} ${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`;
      const txt = `🚪 **추방** — ${nm} · ${hm}${e.reason ? `\n사유: ${e.reason}` : ""}`;
      if (DRY_RUN) console.log("[연습] " + txt);
      else await api(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify(codeMsg(txt)) });
      K.last = e.id; console.log("추방 기록을 올렸어요");
    }
    // 추방됐던 사람이 다시 들어오면 관리자에게 DM (아이디는 가려서 저장, 감사 로그에 남은 추방 기준)
    {
      K.kk = K.kk || {};
      const kday = e => new Date(Number((BigInt(e.id) >> 22n) + 1420070400000n)).toISOString();
      for (const e of ents) { const h = sha("kick:" + e.target_id).slice(0, 16), d = kday(e); if (!K.kk[h] || K.kk[h].d < d) K.kk[h] = { d }; }
      const admins = [...tiers.entries()].filter(([, x]) => x.tier === "ADMIN" && !x.extra).map(([id]) => id);
      const kst = iso => { const t = new Date(Date.parse(iso) + 9 * 3600e3); return `${t.getUTCMonth() + 1}/${t.getUTCDate()} ${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
      for (const mb of members) {
        const h = sha("kick:" + mb.user.id).slice(0, 16), k = K.kk[h];
        if (!k || k.a || !mb.joined_at || mb.joined_at < k.d) continue;
        const nm = mb.nick || mb.user.global_name || mb.user.username;
        const txt = `⚠ **추방됐던 사람이 다시 들어왔어요**\n${nm} (@${mb.user.username}) · 추방 ${kst(k.d)} · 다시 들어옴 ${kst(mb.joined_at)}${mb.pending ? " · 아직 가입 절차 중" : ""}`;
        let ok = 0;
        for (const a of admins) { if (DRY_RUN) { console.log("[연습] DM: " + txt.split("\n")[1]); ok = 1; continue; } try { const dc = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: a }) }); await api(`/channels/${dc.id}/messages`, { method: "POST", body: JSON.stringify({ content: txt }) }); ok = 1; await sleep(1000); } catch (e) { console.log(`재가입 알림 DM 실패 (${e.status || "?"})`); } }
        if (ok) { k.a = 1; console.log("추방됐던 사람 재가입 알림을 보냈어요"); }
      }
      // 가입 신청(승인 전) 단계에서도 확인: 신청자가 예전에 추방된 사람이면 관리자에게 DM (봇에 "멤버 추방하기" 권한 필요, 추방·승인은 안 함)
      try {
        const rq = await api(`/guilds/${GUILD_ID}/requests?status=SUBMITTED&limit=100`);
        const items = rq.guild_join_requests || rq.requests || (Array.isArray(rq) ? rq : []);
        K.rq = K.rq || [];
        for (const it of items) {
          const u = it.user || {}, uid = it.user_id || u.id; if (!uid) continue;
          const h = sha("kick:" + uid).slice(0, 16), k = K.kk[h], rid = sha("rq:" + (it.id || uid) + ":" + (it.created_at || "")).slice(0, 12);
          if (!k || k.r || K.rq.includes(rid)) continue;
          const nm = u.global_name || u.username || "알 수 없음";
          const txt = `⚠ **추방됐던 사람이 가입 신청했어요** (아직 승인 전)\n${nm}${u.username ? ` (@${u.username})` : ""} · 추방 ${kst(k.d)}${it.created_at ? ` · 신청 ${kst(it.created_at)}` : ""}`;
          let ok = 0;
          for (const a of admins) { if (DRY_RUN) { console.log("[연습] DM: " + txt); ok = 1; continue; } try { const dc = await api(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: a }) }); await api(`/channels/${dc.id}/messages`, { method: "POST", body: JSON.stringify({ content: txt }) }); ok = 1; await sleep(1000); } catch (e) { console.log(`가입 신청 알림 DM 실패 (${e.status || "?"})`); } }
          if (ok) { k.r = 1; K.rq.push(rid); K.rq = K.rq.slice(-100); console.log("추방됐던 사람 가입 신청 알림을 보냈어요"); }
        }
      } catch (e) { if (e.status !== 403) console.log(`가입 신청 목록 확인 실패 (${e.status || "?"})`); }
    }
  } catch (e) { if (e.message !== "꺼 둠") console.log("추방 기록: " + (e.status === 403 ? "봇에 감사 로그 보기 권한이 필요해요" : e.message)); }
  if (JSON.stringify(K) !== JSON.stringify(K0 || {})) fs.writeFileSync("kick.json", JSON.stringify(K, null, 1) + "\n");
}

