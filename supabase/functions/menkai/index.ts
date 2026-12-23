// MR schedule（面会ルール帳）用 Edge Function（関数名は menkai のまま）
//
// ログインした本人（ALLOWED_EMAIL）だけが使う action（POST JSON）:
//   load            … 得意先・面会ルール・設定をまとめて返す
//   save_account    … 得意先1件（＋面会ルール）を追加・更新
//   delete_account  … 得意先を消す
//   save_settings   … 設定を保存（営業所の住所を変えたら位置も取り直す）
//   parse           … Excelの行や文章から、得意先と面会ルールをAIで読み取る（取り込み前の確認用）
//   import_apply    … 読み取った内容を反映（追加・変更。消すのは選んだものだけ）
//   geocode         … 住所から位置（緯度経度）を取る（国土地理院の住所検索、無料）
//   week            … その週の予定表（現実用・提出用）と、カレンダー・リマインダー・祝日を返す
//   generate        … その週の予定表を自動で組む（kind: real / report / both）
//   save_plan       … 予定表を保存（手で直したとき）
//   appt_mark       … アポを打診したかを月ごとに記録（アポが必要な先は現実用に自動で入れない）
//   icloud_put      … iCloud（iPhone）のカレンダーに予定を書き込む（アポの日程。同じ uid は上書き）
//   visit_done      … 日報アプリ（Notion Quick）で日報を保存したら、現実用のその訪問を「済」にする（予定になければ足す）
//
// iPhoneショートカット用（x-menkai-token が必要）:
//   POST ?action=reminders … リマインダーを受け取る（毎回まるごと入れ替え）
//
// Secrets: ALLOWED_EMAIL / ANTHROPIC_API_KEY（ほかのアプリと共用）
//          MENKAI_GCAL_ICS_URL（GoogleカレンダーのiCal非公開URL、カンマ区切り）/ MENKAI_SHORTCUT_TOKEN
//          ICLOUD_USERNAME / ICLOUD_APP_PASSWORD（iPhoneのカレンダー＝iCloudをCalDAVで読む。App用パスワード）
//          ICLOUD_CALENDARS（任意：読むiCloudカレンダー名をカンマ区切りで。空ならすべて。ふだんはアプリの設定で選ぶ＝calendars.icloud_off）
// AIモデル: 共通設定 app_settings の menkai/parse_model

import { createClient } from "jsr:@supabase/supabase-js@2";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const sb = createClient(SB_URL, SERVICE);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-menkai-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

async function isAllowedUser(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: ANON } });
  if (!r.ok) return false;
  const u = await r.json();
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return !!u.email && allowed.includes(String(u.email).toLowerCase());
}
function sameToken(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const must = <T>(r: { data: T; error: { message: string } | null }) => { if (r.error) throw new HttpError(500, r.error.message); return r.data; };

// ───────────── 日付・時刻（すべて日本時間で扱う。日本は夏時間なし）─────────────
const JST = 9 * 3600e3;
const pad = (n: number) => String(n).padStart(2, "0");
const ymdOf = (ms: number) => { const d = new Date(ms + JST); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const minOf = (ms: number) => { const d = new Date(ms + JST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const msOf = (ymd: string, min = 0) => Date.parse(`${ymd}T00:00:00+09:00`) + min * 60e3;
const addDays = (ymd: string, n: number) => ymdOf(msOf(ymd) + n * 864e5);
const wdOf = (ymd: string) => new Date(msOf(ymd) + JST).getUTCDay();
const hm = (s: string) => { const m = String(s ?? "").replace(/：/g, ":").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).match(/(\d{1,2}):(\d{2})/); return m ? +m[1] * 60 + +m[2] : 0; };
const hhmm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(Math.round(m % 60))}`;
const daysBetween = (a: string, b: string) => Math.round((msOf(b) - msOf(a)) / 864e5);
const nthOfMonth = (ymd: string) => Math.ceil(+ymd.slice(8, 10) / 7);
const daysInMonth = (ymd: string) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7), 0)).getUTCDate();
const mondayOf = (ymd: string) => addDays(ymd, -((wdOf(ymd) + 6) % 7));

// ───────────── iCal（Googleカレンダー）─────────────
type Ev = { cal: string; title: string; date: string; start: number; end: number; allDay: boolean };
function icsUrls(): string[] {
  return env("MENKAI_GCAL_ICS_URL").match(/https:\/\/[^\s,、]+?basic\.ics/g) ?? [];
}
// deno-lint-ignore no-explicit-any
function parseIcsDate(v: string, params: Record<string, string>): { ms: number; allDay: boolean } | null {
  const s = (v || "").trim();
  let m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m || params.VALUE === "DATE") { m = s.match(/^(\d{4})(\d{2})(\d{2})/); if (!m) return null; return { ms: msOf(`${m[1]}-${m[2]}-${m[3]}`), allDay: true }; }
  m = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  // TZID 付き・時刻だけのものは日本時間とみなす
  return { ms: m[7] ? Date.parse(iso + "Z") : Date.parse(iso + "+09:00"), allDay: false };
}
function parseDuration(s: string) {
  const m = (s || "").match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/);
  if (!m) return 0;
  return (((+m[1] || 0) * 7 + (+m[2] || 0)) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) * 1000;
}
const WD: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
// deno-lint-ignore no-explicit-any
function expandIcs(text: string, cal: string, from: string, to: string): Ev[] {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  // deno-lint-ignore no-explicit-any
  const evs: any[] = []; let cur: any = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { exdate: [] as number[] }; continue; }
    if (line === "END:VEVENT") { if (cur) evs.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(":"); if (i < 0) continue;
    const [nameRaw, ...ps] = line.slice(0, i).split(";");
    const name = nameRaw.toUpperCase();
    const params: Record<string, string> = {};
    for (const p of ps) { const [k, v] = p.split("="); params[(k || "").toUpperCase()] = (v || "").replace(/"/g, ""); }
    const val = line.slice(i + 1);
    if (name === "DTSTART") cur.start = parseIcsDate(val, params);
    else if (name === "DTEND") cur.end = parseIcsDate(val, params);
    else if (name === "DURATION") cur.dur = parseDuration(val);
    else if (name === "RRULE") cur.rrule = Object.fromEntries(val.split(";").map((kv) => kv.split("=")));
    else if (name === "EXDATE") for (const v of val.split(",")) { const d = parseIcsDate(v, params); if (d) cur.exdate.push(d.ms); }
    else if (name === "RECURRENCE-ID") cur.recid = parseIcsDate(val, params)?.ms;
    else if (name === "SUMMARY") cur.title = val.replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\n/gi, " ").replace(/\\\\/g, "\\");
    else if (name === "UID") cur.uid = val;
    else if (name === "STATUS") cur.status = val.toUpperCase();
    else if (name === "TRANSP") cur.transp = val.toUpperCase();
    else if (name === "DESCRIPTION") cur.desc = val;
  }
  const overridden = new Set(evs.filter((e) => e.recid != null).map((e) => `${e.uid}|${e.recid}`));
  const fromMs = msOf(from), toMs = msOf(to) + 864e5;
  const out: Ev[] = [];
  const push = (startMs: number, lenMs: number, allDay: boolean, title: string) => {
    if (startMs + lenMs <= fromMs || startMs >= toMs) return;
    if (allDay) {
      for (let t = startMs; t < startMs + Math.max(lenMs, 864e5); t += 864e5) {
        const d = ymdOf(t); if (d >= from && d <= to) out.push({ cal, title, date: d, start: 0, end: 1440, allDay: true });
      }
      return;
    }
    // 日をまたぐ予定は日ごとに分ける
    let s = startMs; const e = startMs + lenMs;
    while (s < e) {
      const d = ymdOf(s); const dayEnd = msOf(d) + 864e5; const ee = Math.min(e, dayEnd);
      if (d >= from && d <= to) out.push({ cal, title, date: d, start: minOf(s), end: ee === dayEnd ? 1440 : minOf(ee), allDay: false });
      s = ee;
    }
  };
  for (const e of evs) {
    if (!e.start || e.status === "CANCELLED" || e.transp === "TRANSPARENT") continue;
    const allDay = e.start.allDay;
    const len = e.end ? e.end.ms - e.start.ms : e.dur || (allDay ? 864e5 : 0);
    const title = e.title || "(予定)";
    if (!e.rrule || e.recid != null) { push(e.start.ms, len, allDay, title); continue; }
    const r = e.rrule; const freq = r.FREQ; const interval = +r.INTERVAL || 1;
    const count = r.COUNT ? +r.COUNT : Infinity;
    const until = r.UNTIL ? parseIcsDate(r.UNTIL, {})?.ms ?? Infinity : Infinity;
    const sDate = ymdOf(e.start.ms); const sMin = allDay ? 0 : minOf(e.start.ms);
    const byday: string[] = r.BYDAY ? r.BYDAY.split(",") : [];
    const bymd: number[] = r.BYMONTHDAY ? r.BYMONTHDAY.split(",").map(Number) : [];
    const exset = new Set(e.exdate.map((x: number) => `${ymdOf(x)}|${allDay ? 0 : minOf(x)}`));
    let n = 0;
    // 回数指定がなければ、表示する週の少し前から数えれば足りる
    const d0 = count === Infinity && sDate < from ? addDays(from, -7) : sDate;
    for (let d = d0, guard = 0; d <= to && guard < 4000; d = addDays(d, 1), guard++) {
      const wd = wdOf(d);
      let ok = false;
      if (freq === "DAILY") ok = daysBetween(sDate, d) % interval === 0 && (!byday.length || byday.some((b) => WD[b.slice(-2)] === wd));
      else if (freq === "WEEKLY") {
        const wk = Math.floor(daysBetween(mondayOf(sDate), mondayOf(d)) / 7);
        const days = byday.length ? byday.map((b) => WD[b.slice(-2)]) : [wdOf(sDate)];
        ok = wk % interval === 0 && days.includes(wd);
      } else if (freq === "MONTHLY") {
        const months = (+d.slice(0, 4) - +sDate.slice(0, 4)) * 12 + (+d.slice(5, 7) - +sDate.slice(5, 7));
        if (months % interval === 0) {
          if (byday.length) ok = byday.some((b) => {
            const mm = b.match(/^([+-]?\d+)?([A-Z]{2})$/); if (!mm || WD[mm[2]] !== wd) return false;
            if (!mm[1]) return true; const k = +mm[1];
            if (k > 0) return nthOfMonth(d) === k;
            return Math.ceil((daysInMonth(d) - +d.slice(8, 10) + 1) / 7) === -k;
          });
          else if (bymd.length) ok = bymd.some((x) => (x > 0 ? x : daysInMonth(d) + x + 1) === +d.slice(8, 10));
          else ok = d.slice(8, 10) === sDate.slice(8, 10);
        }
      } else if (freq === "YEARLY") ok = (+d.slice(0, 4) - +sDate.slice(0, 4)) % interval === 0 && d.slice(5) === sDate.slice(5);
      if (!ok) continue;
      const occ = msOf(d, sMin);
      if (occ > until) break;
      n++; if (n > count) break;
      const key = `${d}|${sMin}`;
      if (exset.has(key) || overridden.has(`${e.uid}|${occ}`)) continue;
      push(occ, len, allDay, title);
    }
  }
  return out;
}
// ───────────── iCloud（iPhoneのカレンダー）をCalDAVで読む ─────────────
// Apple ID と App用パスワード（https://account.apple.com で作る）を Secrets に入れると使われる
const ICLOUD_ROOT = "https://caldav.icloud.com/";
const icloudUser = () => env("ICLOUD_USERNAME", "ICLOUD_APPLE_ID", "ICLOUD_ID");
// App用パスワードは英小文字16文字（xxxx-xxxx-xxxx-xxxx）。iPhoneでの入力で、大文字・全角・空白・改行・
// 見えない文字・ハイフン以外の区切り（－ や ー など）が混ざっても、英字がちょうど16文字なら正しい形に直して使う
const icloudPassRaw = () => env("ICLOUD_APP_PASSWORD", "ICLOUD_PASSWORD").normalize("NFKC").toLowerCase().replace(/[\s\u200b-\u200d\u2060\ufeff]/g, "");
const icloudPass = () => {
  const raw = icloudPassRaw();
  const letters = raw.replace(/[^a-z]/g, "");
  return letters.length === 16 ? letters.match(/.{4}/g)!.join("-") : raw;
};
// 中身は出さずに形だけ（英字→a、数字→9、ハイフンの仲間→-、ほか→?）
const passShape = (p: string) => p.replace(/[a-z]/g, "a").replace(/[0-9]/g, "9").replace(/[\u002d\u2010-\u2015\u2212\u30fc\uff0d]/g, "-").replace(/[^a9-]/g, "?");
const hasIcloud = () => !!(icloudUser() && icloudPass());
const icloudPick = () => env("ICLOUD_CALENDARS").split(/[,、，]/).map((x) => x.trim()).filter(Boolean);
const xmlDecode = (t: string) => t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&amp;/g, "&");
// 名前空間の接頭辞（d: / D: / なし）に関係なくタグを拾う
const xmlAll = (x: string, tag: string) => [...x.matchAll(new RegExp(`<(?:[\\w-]+:)?${tag}(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>)`, "g"))].map((m) => m[1] ?? "");
const xmlOne = (x: string, tag: string) => xmlAll(x, tag)[0];
let icloudCache: { at: number; user: string; cals: { url: string; name: string }[] } | null = null;

async function dav(url: string, method: string, depth: string, body: string, ctype = "application/xml; charset=utf-8"): Promise<{ status: number; text: string; url: string }> {
  const auth = "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(`${icloudUser()}:${icloudPass()}`)));
  // 転送先でも認証を付け直したいので、リダイレクトは自分でたどる
  for (let i = 0; i < 5; i++) {
    const r = await fetch(url, {
      method, redirect: "manual",
      headers: { Authorization: auth, ...(depth ? { Depth: depth } : {}), "Content-Type": ctype, "User-Agent": "MR-schedule/1.0 (CalDAV)" }, body,
    });
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) { await r.body?.cancel(); url = new URL(loc, url).href; continue; }
    const text = await r.text();
    if (r.status === 401 || r.status === 403) {
      // 値そのものは出さず、形だけ確かめて理由を返す（ログにも形だけ残す）
      const u = icloudUser(), p = icloudPass();
      const shapeOk = /^[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}$/.test(p);
      const shape = passShape(icloudPassRaw());
      console.log(JSON.stringify({ icloud_auth_fail: r.status, host: new URL(url).host, email_like: u.includes("@"), pass_len: p.length, pass_shape_ok: shapeOk, pass_shape: shape, www_auth: r.headers.get("www-authenticate") }));
      const hints: string[] = [];
      if (!u.includes("@")) hints.push("Apple IDはメールアドレスで入れてください");
      if (!shapeOk) hints.push(`App用パスワードの形（英小文字16文字。xxxx-xxxx-xxxx-xxxx）になっていません（今は${p.length}文字で、形は ${shape}。英字=a・数字=9・その他=?）`);
      throw new Error(`iCloudにログインできません（${r.status}）。${hints.length ? hints.join("。") : "Apple IDかApp用パスワードが違います"}`);
    }
    if (r.status >= 400) throw new Error(`iCloudの応答エラー (${r.status})`);
    return { status: r.status, text, url };
  }
  throw new Error("iCloudの転送が多すぎます");
}

async function icloudCalendars() {
  if (icloudCache && icloudCache.user === icloudUser() && Date.now() - icloudCache.at < 30 * 60e3) return icloudCache.cals;
  // 1) ログインした人の principal を探す
  const p1 = await dav(ICLOUD_ROOT, "PROPFIND", "0",
    `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`);
  const principal = xmlOne(xmlOne(p1.text, "current-user-principal") ?? "", "href")?.trim();
  if (!principal) throw new Error("iCloudのアカウント情報が読めません");
  // 2) カレンダーの置き場所（calendar-home-set）
  const p2 = await dav(new URL(principal, p1.url).href, "PROPFIND", "0",
    `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`);
  const home = xmlOne(xmlOne(p2.text, "calendar-home-set") ?? "", "href")?.trim();
  if (!home) throw new Error("iCloudのカレンダーの場所が読めません");
  const homeUrl = new URL(home, p2.url).href;
  // 3) カレンダーの一覧（予定を入れられるものだけ。リマインダー用は除く）
  const p3 = await dav(homeUrl, "PROPFIND", "1",
    `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/></d:prop></d:propfind>`);
  const cals: { url: string; name: string }[] = [];
  for (const resp of xmlAll(p3.text, "response")) {
    const rt = xmlOne(resp, "resourcetype") ?? "";
    if (!/<(?:[\w-]+:)?calendar(?=[\s/>])/.test(rt)) continue;
    const comps = xmlOne(resp, "supported-calendar-component-set");
    if (comps && !/name=["']VEVENT["']/i.test(comps)) continue;
    const href = xmlOne(resp, "href")?.trim(); if (!href) continue;
    const name = xmlDecode(xmlOne(resp, "displayname") ?? "").trim() || "iCloud";
    cals.push({ url: new URL(href, homeUrl).href, name });
  }
  icloudCache = { at: Date.now(), user: icloudUser(), cals };
  return cals;
}

// iCloudのカレンダーへ予定を書き込む（同じ uid なら上書き＝日程を変えても1件のまま）
// deno-lint-ignore no-explicit-any
async function icloudPut(calName: string, ev: any) {
  if (!hasIcloud()) throw new HttpError(400, "iCloudのApple IDとApp用パスワードが設定されていません");
  const cals = await icloudCalendars();
  const cal = cals.find((c) => c.name === calName);
  if (!cal) throw new HttpError(400, `iCloudに「${calName}」というカレンダーが見つかりません`);
  const date = String(ev.date ?? ""); const start = +ev.start; const len = Math.max(5, +ev.len || 15);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(start >= 0)) throw new HttpError(400, "日付と時刻がわかりません");
  const uid = String(ev.uid ?? crypto.randomUUID()).replace(/[^\w.-]/g, "_");
  const t = (min: number) => `${date.replace(/-/g, "")}T${pad(Math.floor(min / 60))}${pad(min % 60)}00`;
  const esc = (v: unknown) => String(v ?? "").replace(/[\\,;]/g, (c) => "\\" + c).replace(/\r?\n/g, "\\n");
  const fold = (l: string) => { const out: string[] = []; let cur = ""; for (const ch of l) { if (new TextEncoder().encode(cur + ch).length > 73) { out.push(cur); cur = " " + ch; } else cur += ch; } out.push(cur); return out.join("\r\n"); };
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//MR schedule//JP", "CALSCALE:GREGORIAN",
    "BEGIN:VTIMEZONE", "TZID:Asia/Tokyo", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0900", "TZOFFSETTO:+0900", "TZNAME:JST", "END:STANDARD", "END:VTIMEZONE",
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
    `DTSTART;TZID=Asia/Tokyo:${t(start)}`, `DTEND;TZID=Asia/Tokyo:${t(start + len)}`,
    `SUMMARY:${esc(ev.title)}`, ev.location ? `LOCATION:${esc(ev.location)}` : "", ev.description ? `DESCRIPTION:${esc(ev.description)}` : "",
    "BEGIN:VALARM", "TRIGGER:-PT30M", "ACTION:DISPLAY", `DESCRIPTION:${esc(ev.title)}`, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR"].filter(Boolean).map(fold).join("\r\n") + "\r\n";
  const url = new URL(`${encodeURIComponent(uid)}.ics`, cal.url.endsWith("/") ? cal.url : cal.url + "/").href;
  await dav(url, "PUT", "", ics, "text/calendar; charset=utf-8");
  return { ok: true, calendar: cal.name };
}

const davTime = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
// off: アプリの設定で「読まない」にしたカレンダー名（calendars.icloud_off）
async function icloudEvents(from: string, to: string, off: string[] = []) {
  const events: Ev[] = []; const errors: string[] = [];
  let cals: { url: string; name: string }[];
  try { cals = await icloudCalendars(); } catch (e) { return { events, errors: [`iCloud: ${e instanceof Error ? e.message : e}`], names: [] as string[] }; }
  const pick = icloudPick();
  const use = (pick.length ? cals.filter((c) => pick.includes(c.name)) : cals).filter((c) => !off.includes(c.name));
  if (pick.length) for (const n of pick) if (!cals.some((c) => c.name === n)) errors.push(`iCloud: 「${n}」というカレンダーが見つかりません`);
  const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${davTime(msOf(from) - 864e5)}" end="${davTime(msOf(to) + 2 * 864e5)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  const counts: Record<string, number> = {};
  await Promise.all(use.map(async (c) => {
    try {
      const r = await dav(c.url, "REPORT", "1", body);
      const ics = xmlAll(r.text, "calendar-data").map(xmlDecode).join("\n");
      const got = expandIcs(ics, c.name, from, to);
      counts[c.name] = got.length;
      events.push(...got);
    } catch (e) { errors.push(`iCloud「${c.name}」: ${e instanceof Error ? e.message : e}`); }
  }));
  // 中身は出さず、カレンダーごとの件数だけ残す（読めているかの確認用）
  console.log(JSON.stringify({ icloud_events: counts, from, to }));
  return { events, errors, names: use.map((c) => c.name) };
}

// Googleカレンダーは設定（calendars.google が false なら読まない）で止められる
// iCloudはカレンダーごとに設定（calendars.icloud_off に入れた名前は読まない）
async function calendarEvents(from: string, to: string, useGoogle = true, icloudOff: string[] = []) {
  const events: Ev[] = []; const errors: string[] = [];
  await Promise.all([
    (async () => {
      if (!hasIcloud()) return;
      const ic = await icloudEvents(from, to, icloudOff);
      events.push(...ic.events); errors.push(...ic.errors);
    })(),
    ...(useGoogle ? icsUrls() : []).map(async (u, i) => {
    try {
      const r = await fetch(u); if (!r.ok) { errors.push(`カレンダー${i + 1}: 読めません (${r.status})`); return; }
      const t = await r.text();
      const cal = (t.match(/X-WR-CALNAME:(.*)/) || [])[1]?.trim() || `カレンダー${i + 1}`;
      events.push(...expandIcs(t, cal, from, to));
    } catch (e) { errors.push(`カレンダー${i + 1}: ${e}`); }
    }),
  ]);
  return { events, errors };
}
const HOLIDAY_ICS = "https://calendar.google.com/calendar/ical/ja.japanese%23holiday%40group.v.calendar.google.com/public/basic.ics";
async function holidays(from: string, to: string): Promise<Record<string, string>> {
  try {
    const r = await fetch(HOLIDAY_ICS); if (!r.ok) return {};
    const t = await r.text();
    // 「祝日」と書かれたものだけ（バレンタインなどの行事は除く）
    const blocks = t.split("BEGIN:VEVENT").slice(1);
    const hasDesc = blocks.some((b) => /DESCRIPTION:[^\r\n]*祝日/.test(b));
    const keep = blocks.filter((b) => !hasDesc || /DESCRIPTION:[^\r\n]*祝日/.test(b)).map((b) => "BEGIN:VEVENT" + b.split("END:VEVENT")[0] + "END:VEVENT").join("\n");
    const out: Record<string, string> = {};
    for (const e of expandIcs(keep, "祝日", from, to)) out[e.date] = e.title;
    return out;
  } catch { return {}; }
}

// ───────────── 設定 ─────────────
// deno-lint-ignore no-explicit-any
async function settings(): Promise<Record<string, any>> {
  const rows = must(await sb.from("mk_settings").select("key,value")) as { key: string; value: unknown }[];
  // deno-lint-ignore no-explicit-any
  const s: Record<string, any> = {}; for (const r of rows) s[r.key] = r.value; return s;
}
let appCache: { at: number; map: Record<string, unknown> } | null = null;
async function appSetting(key: string, fallback: string) {
  if (!appCache || Date.now() - appCache.at > 60_000) {
    const map: Record<string, unknown> = {};
    const { data } = await sb.from("app_settings").select("app,key,value").in("app", ["global", "menkai"]);
    for (const r of data ?? []) map[r.app === "global" ? `global.${r.key}` : r.key] = r.value;
    appCache = { at: Date.now(), map };
  }
  const v = appCache.map[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ───────────── 位置と移動時間 ─────────────
async function geocode(address: string): Promise<{ lat: number; lng: number; title: string } | null> {
  const q = String(address || "").trim(); if (!q) return null;
  try {
    const r = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q)}`);
    if (!r.ok) return null;
    const a = await r.json();
    if (!Array.isArray(a) || !a.length) return null;
    const [lng, lat] = a[0].geometry.coordinates;
    return { lat, lng, title: a[0].properties?.title ?? "" };
  } catch { return null; }
}
// deno-lint-ignore no-explicit-any
function travelMin(a: any, b: any, tr: any) {
  if (!a || !b || a.lat == null || b.lat == null) return 20; // 位置がわからないときは20分
  const R = 6371, toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  const km = 2 * R * Math.asin(Math.sqrt(h)) * (tr.road_factor ?? 1.35);
  if (km < 0.05) return 0;
  return Math.round(km / (tr.speed_kmh ?? 22) * 60 + (tr.park_min ?? 5));
}

// ───────────── 予定表を組む ─────────────
type Block = { start: number; end: number; title: string; cal?: string };
// deno-lint-ignore no-explicit-any
type Item = Record<string, any>;

// deno-lint-ignore no-explicit-any
function windowsFor(acc: any, ymd: string, work: { s: number; e: number }) {
  const wd = wdOf(ymd), nth = String(nthOfMonth(ymd));
  // deno-lint-ignore no-explicit-any
  const rules = (acc.rules ?? []).filter((r: any) => r.weekday === wd && (!r.weeks || String(r.weeks).split(/[,、\s]+/).includes(nth)));
  // deno-lint-ignore no-explicit-any
  const hasOk = (acc.rules ?? []).some((r: any) => r.kind === "ok");
  // deno-lint-ignore no-explicit-any
  // 30分以内の枠は「その時刻ちょうどに受付へ行く」決まった時刻（12:00の先は12:00に名刺を出す。12:15では会えない）
  let wins: { s: number; e: number; fixed: boolean }[] = rules.filter((r: any) => r.kind === "ok").map((r: any) => ({ s: r.start_min, e: r.end_min, fixed: r.end_min - r.start_min <= 30 }));
  if (!hasOk) return []; // 「会える」がなければ面会不可
  // ×（会えない時間）を引く
  // deno-lint-ignore no-explicit-any
  for (const ng of rules.filter((r: any) => r.kind === "ng")) {
    wins = wins.flatMap((w) => {
      if (ng.end_min <= w.s || ng.start_min >= w.e) return [w];
      if (w.fixed) return ng.start_min <= w.s && ng.end_min > w.s ? [] : [w];
      const res = []; if (ng.start_min > w.s) res.push({ ...w, s: w.s, e: ng.start_min }); if (ng.end_min < w.e) res.push({ ...w, s: ng.end_min, e: w.e }); return res;
    });
  }
  return wins.map((w) => w.fixed ? w : ({ ...w, s: Math.max(w.s, work.s), e: Math.min(w.e, work.e) }))
    .filter((w) => w.fixed ? w.s >= work.s && w.s < work.e : w.e > w.s);
}
function firstFree(start: number, len: number, blocks: Block[]) {
  let s = start;
  for (let moved = true; moved;) {
    moved = false;
    for (const b of blocks) if (s < b.end && s + len > b.start) { s = b.end; moved = true; }
  }
  return s;
}
const OFF_WORDS = /休|有給|研修|出張|学会|終日|外出|代休|振休|健診|会議|全体会|キックオフ|入社式|内勤/;
const prioW = (p: number) => (p === 1 ? 3 : p === 3 ? 0.6 : 1);
// 病院かクリニックか（手で決めていなければ施設名から）。クリニックは同じ週に同じ施設へ1回まで
const normFac = (f: string) => String(f ?? "").replace(/\s|　/g, "");
// deno-lint-ignore no-explicit-any
const isClinic = (a: any) => a.facility_type ? a.facility_type === "clinic" : !/病院|医療センター/.test(a.facility ?? "");

async function buildWeek(weekStart: string) {
  const to = addDays(weekStart, 6);
  const s = await settings();
  const [cal, hol, rem] = await Promise.all([
    calendarEvents(weekStart, to, s.calendars?.google !== false, s.calendars?.icloud_off ?? []), holidays(weekStart, to),
    sb.from("mk_reminders").select("title,due_at,all_day,list_name"),
  ]);
  const lists: string[] = s.reminders?.lists ?? [];
  const reminders = (rem.data ?? []).filter((r) => r.due_at && (!lists.length || lists.includes(r.list_name ?? "")))
    .map((r) => ({ title: r.title, list: r.list_name, date: ymdOf(Date.parse(r.due_at)), min: r.all_day ? null : minOf(Date.parse(r.due_at)) }))
    .filter((r) => r.date >= weekStart && r.date <= to);
  return { s, events: cal.events, calErrors: cal.errors, holidays: hol, reminders };
}

// deno-lint-ignore no-explicit-any
async function generate(weekStart: string, kind: "real" | "report", opts: any) {
  const W = await buildWeek(weekStart);
  const s = W.s;
  const work = { s: hm(s.work?.start ?? "09:00"), e: hm(s.work?.end ?? "19:00") };
  const workDays: number[] = s.work?.days ?? [1, 2, 3, 4, 5];
  const pl = s.plan ?? {}; const tr = s.travel ?? {};
  // 訪問できるのは「訪問は何時から」以降（午前は内勤が多いので、ふだんは12:00から）
  const visitWork = { s: Math.max(work.s, hm(pl.visit_start ?? "12:00")), e: work.e };
  const office = s.office ?? {};
  const skipReport: string[] = s.calendars?.skip_report ?? [];
  const allDayBlocks = s.calendars?.all_day_blocks !== false;
  const daysOff: string[] = opts?.days_off ?? [];

  const accs = must(await sb.from("mk_accounts").select("*").eq("active", true)) as Item[];
  const rules = must(await sb.from("mk_rules").select("*")) as Item[];
  for (const a of accs) a.rules = rules.filter((r) => r.account_id === a.id);
  const byId = new Map(accs.map((a) => [a.id, a]));

  // これまでの訪問（現実用の予定表）から、最後に行った日を出す
  const past = must(await sb.from("mk_plans").select("week_start,items").eq("kind", "real").lt("week_start", weekStart).order("week_start", { ascending: false }).limit(12)) as Item[];
  // 「行った」と数えるのは「済」にした訪問だけ。今日以降の予定（まだ済にできない分）は、これから行く分として数える
  const today = ymdOf(Date.now());
  const counts = (it: Item) => !!it.account_id && (it.status === "done" || (it.status !== "skip" && it.date >= today));
  const last: Record<string, string> = {};
  for (const p of past) for (const it of p.items ?? []) if (counts(it) && (!last[it.account_id] || it.date > last[it.account_id])) last[it.account_id] = it.date;
  const pastItems: Item[] = past.flatMap((p) => (p.items ?? []).filter(counts));

  // どれだけ行く必要があるか（数字が大きいほど急ぐ）。「済」にした訪問を「行った」と数える
  // ・月1回以上の先：暦の月ごとに回数を守る。その月にもう回数分組んでいれば入れない。月末が近いほど急ぐ
  // ・月1回未満の先（0.5＝2か月に1回など）：前回の訪問からの日数で決める
  // ・優先度「低」の先は、月に何回が1以上でも2か月に1回として扱う（高は回数を必ず守る＝いちばん先に組む）
  const pmOf = (a: Item) => { const pm = Math.max(0.25, +a.per_month || 1); return +a.priority === 3 ? Math.min(pm, 0.5) : pm; };
  const dueOf = (a: Item, d: string, now: Item[]): { due: number; full: boolean } => {
    const pm = pmOf(a);
    const interval = 30 / pm;
    let lastD = last[a.id] ?? "";
    for (const it of now) if (it.account_id === a.id && counts(it) && it.date < d && it.date > lastD) lastD = it.date;
    const since = lastD ? daysBetween(lastD, d) : interval * 1.5;
    if (pm < 1) return { due: since / interval, full: since / interval < 0.6 };
    const ym = d.slice(0, 7);
    const target = Math.round(pm);
    const cnt = [...pastItems, ...now.filter(counts)].filter((it) => it.account_id === a.id && String(it.date).startsWith(ym)).length;
    const need = target - cnt;
    if (need <= 0) return { due: 0, full: true };
    // 同じ先へ続けて行かないように、間隔の半分はあける
    if (lastD && since < interval * 0.5) return { due: 0, full: true };
    const dim = daysInMonth(d), left = dim - +d.slice(8, 10) + 1;
    return { due: (need / target) * (dim / Math.max(1, left)) * Math.min(1.5, Math.max(0.6, since / interval)), full: false };
  };

  // 提出用だけ：先生の名前がない病院などは「報告用の先生」を順番に入れ替えて使う（いちばん前に使った人から）
  const repLast: Record<string, string> = {};
  if (kind === "report") {
    const pastRep = must(await sb.from("mk_plans").select("items").eq("kind", "report").lt("week_start", weekStart).order("week_start", { ascending: false }).limit(12)) as Item[];
    for (const p of pastRep) for (const it of p.items ?? []) if (it.account_id && it.doctor) {
      const k = `${it.account_id}|${String(it.doctor).replace(/[\s　]+/g, " ").trim()}`;
      if (!repLast[k] || it.date > repLast[k]) repLast[k] = it.date;
    }
  }
  const pickRepDoctor = (a: Item | undefined, d: string) => {
    const list: string[] = (a?.extra?.report_doctors ?? []).map((x: string) => String(x).replace(/[\s　]+/g, " ").trim()).filter((x: string, i: number, arr: string[]) => x && arr.indexOf(x) === i);
    if (!a || !list.length || String(a.doctor ?? "").trim()) return null;
    let best = list[0], bestD = "9999";
    for (const n of list) { const ld = repLast[`${a.id}|${n}`] ?? ""; if (ld < bestD) { best = n; bestD = ld; } }
    repLast[`${a.id}|${best}`] = d;
    return best;
  };

  // その週に今ある予定表（組み直しのとき、残す分）
  const existing = (must(await sb.from("mk_plans").select("items").eq("week_start", weekStart).eq("kind", kind).maybeSingle()) as Item | null)?.items ?? [];
  const realPlan = kind === "report"
    ? ((must(await sb.from("mk_plans").select("items").eq("week_start", weekStart).eq("kind", "real").maybeSingle()) as Item | null)?.items ?? [])
    : [];
  const from = opts?.from as { date: string; min: number } | undefined;
  // only：その1日だけ組む（ほかの日は今のまま残す。その日の「済」も残す）
  const only = /^\d{4}-\d{2}-\d{2}$/.test(String(opts?.only ?? "")) ? String(opts.only) : "";
  const keep = (it: Item) => only ? (it.date !== only || (kind === "real" && it.status === "done")) : from && (it.date < from.date || (it.date === from.date && (it.start < from.min || it.status === "done")));
  const items: Item[] = kind === "real" || only ? existing.filter(keep) : [];

  const weekCount: Record<string, number> = {};
  // 提出用を1日だけ組むときは、ほかの日に足した分（現実用にないもの）も数える
  const extraRep = kind === "report" ? items.filter((it) => it.source !== "real") : [];
  for (const it of kind === "real" ? items : [...realPlan, ...extraRep]) if (it.status !== "skip") weekCount[it.account_id] = (weekCount[it.account_id] ?? 0) + 1;
  const perWeekMax = (a: Item) => Math.max(1, Math.round(pmOf(a) / 4.3));
  // この週にもう行くことになっているクリニック（施設単位）
  const clinicWeek = new Set<string>();
  for (const it of kind === "real" ? items : [...realPlan, ...extraRep]) { const a = byId.get(it.account_id); if (a && it.status !== "skip" && isClinic(a)) clinicWeek.add(normFac(a.facility)); }
  const blockedClinic = (a: Item) => isClinic(a) && clinicWeek.has(normFac(a.facility));
  // 月0回の先（売上がないところ）は現実用には自動で組まない（提出用には入れる）。手で追加するのはできる
  const zero = (a: Item) => a.per_month != null && a.per_month !== "" && +a.per_month === 0;
  const notes: string[] = [];

  for (let i = 0; i < 7; i++) {
    const d = addDays(weekStart, i);
    if (!workDays.includes(wdOf(d)) || W.holidays[d] || daysOff.includes(d)) continue;
    if (from && d < from.date) continue;
    if (only && d !== only) continue;
    const evs = W.events.filter((e) => e.date === d && !(kind === "report" && skipReport.includes(e.cal)));
    // 終日の予定のうち、休み・研修・出張など「一日いない」ものだけ、その日は組まない（締め切りなどの目印は組む）
    const offDay = evs.filter((e) => e.allDay && !skipReport.includes(e.cal) && OFF_WORDS.test(e.title));
    if (allDayBlocks && offDay.length) {
      notes.push(`${d}：終日の予定（${offDay.map((e) => e.title).join("、")}）があるので組みませんでした`);
      continue;
    }
    const blocks: Block[] = evs.filter((e) => !e.allDay).map((e) => ({ start: e.start, end: e.end, title: e.title, cal: e.cal }));
    if (kind === "real") for (const r of W.reminders) if (r.date === d && r.min != null && r.min >= work.s && r.min < work.e) blocks.push({ start: r.min, end: r.min + (s.reminders?.block_min ?? 15), title: r.title, cal: "リマインダー" });
    blocks.sort((a, b) => a.start - b.start);

    if (kind === "real") {
      const dayItems = items.filter((x) => x.date === d).sort((a, b) => a.start - b.start);
      let t = work.s; let loc: Item = office;
      if (from && d === from.date) t = Math.max(t, from.min);
      if (dayItems.length) { const lastIt = dayItems[dayItems.length - 1]; t = Math.max(t, lastIt.end); loc = byId.get(lastIt.account_id) ?? office; }
      const max = +pl.real_max || 5;
      const used = new Set(dayItems.map((x) => x.account_id));
      // 昼（訪問開始〜17:00）と夕方（17:00〜）に分けて組む。夕方の件数を先に取っておき、昼は残りの枠だけ使う
      const eveFrom = hm(pl.evening_from ?? "17:00");
      const eveN = Math.min(max, Math.max(0, Math.round(+(pl.evening_count ?? 2))));
      for (const phase of ["day", "eve"] as const) {
      const cap = phase === "day" ? max - eveN : max;
      while (items.filter((x) => x.date === d).length < cap) {
        let best: Item | null = null;
        for (const a of accs) {
          // アポが必要な先は、アポが取れてから手で入れる（自動では組まない）
          if (a.appt_required || zero(a) || used.has(a.id) || (weekCount[a.id] ?? 0) >= perWeekMax(a) || blockedClinic(a)) continue;
          const { due, full } = dueOf(a, d, items);
          if (full) continue; // 今月はもう回数分組んだ／前回から日が浅い
          const go = travelMin(loc, a, tr);
          const dur = +a.duration_min || 15;
          for (const w of windowsFor(a, d, visitWork)) {
            if (phase === "day" ? w.s >= eveFrom : (w.fixed ? w.s < eveFrom : w.e <= eveFrom)) continue;
            // 出発できる時刻（予定の最中は動けない）
            let dep = firstFree(t, 1, blocks);
            let st = Math.max(dep + go, w.s, phase === "eve" ? eveFrom : 0);
            if (w.fixed) {
              // 決まった時刻ちょうどに着けるときだけ（遅れたら会えない。早く着いたら待つ）
              st = w.s;
              for (const b of blocks) if (b.start < st && b.end > dep) dep = Math.max(dep, b.end);
              if (dep + go > st || firstFree(st, dur, blocks) !== st || st + dur > work.e) continue;
            } else for (let k = 0; k < 6; k++) {
              const st2 = Math.ceil(firstFree(st, dur, blocks) / 5) * 5; // 5分単位にそろえる
              // 移動中に予定が入っていたら、その後に出発し直す
              const clash = blocks.find((b) => b.start < st2 && b.end > dep);
              if (clash) { dep = clash.end; st = Math.max(dep + go, w.s); continue; }
              st = st2; break;
            }
            if (!w.fixed && st + dur > w.e) continue;
            if (phase === "day" && st >= eveFrom) continue;
            // 最後の得意先からは直帰するので、営業所に戻る時間は見ない（面会が勤務の終わりまでに終われば良い）
            // 待ち時間は減点（目安を超えた分は重く）。午前に会える先がなければ午後の先を選ぶ
            // 夕方は17:00までの空き（午後診の時間）を待ちとは数えない
            const idle = Math.max(0, st - Math.max(t + go, phase === "eve" ? eveFrom : 0));
            const wm = +pl.wait_max || 30;
            const score = due * prioW(+a.priority) * 100 - go * 1.2 - Math.min(idle, wm) * 0.4 - Math.max(0, idle - wm) * 1.0;
            if (!best || score > best.score) best = { a, st, go, dur, score };
            break;
          }
        }
        if (!best) break;
        const a = best.a;
        items.push({ date: d, start: best.st, end: best.st + best.dur, account_id: a.id, facility: a.facility, dept: a.dept, doctor: a.doctor, travel_min: best.go, status: "plan", source: "auto", appt: !!a.appt_required });
        used.add(a.id); weekCount[a.id] = (weekCount[a.id] ?? 0) + 1;
        if (isClinic(a)) clinicWeek.add(normFac(a.facility));
        t = best.st + best.dur + (+pl.buffer_min || 5); loc = a;
      }
      }
    } else {
      // 提出用：現実用の訪問をそのまま入れて、1日の件数まで足す
      const target = +pl.report_per_day || 8;
      const day: Item[] = realPlan.filter((x: Item) => x.date === d && x.status !== "skip").map((x: Item) => ({ ...x, source: "real", status: "plan" }));
      const used = new Set(day.map((x) => x.account_id));
      const busy = (): Block[] => [...blocks, ...day.map((x) => ({ start: x.start - 10, end: x.end + 10, title: "" }))];
      const cands = accs.filter((a) => !used.has(a.id))
        .map((a) => {
          // 提出用は1日の件数を埋めるので、回数を満たした先も入れてよい（ただし後回し）
          const { due, full } = dueOf(a, d, realPlan);
          return { a, score: (full ? -1 : due) * prioW(+a.priority) - (weekCount[a.id] ?? 0) };
        }).sort((x, y) => y.score - x.score);
      for (const { a } of cands) {
        if (day.length >= target) break;
        if ((weekCount[a.id] ?? 0) >= perWeekMax(a) + 1 || blockedClinic(a)) continue;
        const dur = +a.duration_min || 15;
        for (const w of windowsFor(a, d, visitWork)) {
          let st = firstFree(Math.max(w.s, work.s), dur, busy());
          st = Math.ceil(st / 5) * 5;
          if (w.fixed ? st === w.s && st + dur <= work.e : st + dur <= w.e && st + dur <= work.e) {
            day.push({ date: d, start: st, end: st + dur, account_id: a.id, facility: a.facility, dept: a.dept, doctor: a.doctor, status: "plan", source: "auto" });
            used.add(a.id); weekCount[a.id] = (weekCount[a.id] ?? 0) + 1;
            if (isClinic(a)) clinicWeek.add(normFac(a.facility));
            break;
          }
        }
      }
      if (day.length < target) notes.push(`${d}：面会できる時間に合う得意先が足りず ${day.length} 件です`);
      for (const x of day) { const nm = pickRepDoctor(byId.get(x.account_id), d); if (nm) x.doctor = nm; }
      items.push(...day);
    }
  }
  items.sort((a, b) => (a.date + hhmm(a.start)).localeCompare(b.date + hhmm(b.start)));
  const meta = { generated_at: new Date().toISOString(), days_off: daysOff, notes };
  must(await sb.from("mk_plans").upsert({ week_start: weekStart, kind, items, meta, updated_at: new Date().toISOString() }));
  return { items, meta };
}

// ───────────── AIで読み取る（Excelの行・文章 → 得意先と面会ルール）─────────────
// deno-lint-ignore no-explicit-any
async function claude(body: any) {
  const key = env("ANTHROPIC_API_KEY", "CLAUDE_API_KEY");
  if (!key) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  let last = "";
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (r.ok) return await r.json();
    last = await r.text();
    if (r.status === 429 || r.status === 529 || r.status >= 500) { await new Promise((res) => setTimeout(res, 2 ** i * 1500)); continue; }
    throw new HttpError(502, `AIのエラー (${r.status}): ${last.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}
const ACCOUNT_SCHEMA = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          row: { type: "integer", description: "元の行番号（文章のときは0）" },
          op: { type: "string", enum: ["upsert", "delete"], description: "文章で「消して」と言われたものだけ delete" },
          facility: { type: "string", description: "施設名（病院・クリニック名）" },
          dept: { type: "string", description: "診療科。なければ空" },
          doctor: { type: "string", description: "先生の名前。なければ空" },
          address: { type: "string", description: "住所。なければ空" },
          facility_type: { type: "string", enum: ["hospital", "clinic", ""], description: "病院かクリニック（診療所・医院）か。施設名や表からはっきりわかるときだけ。わからなければ空" },
          per_month: { type: "number", description: "月に何回訪問したいか。書かれていなければ null" },
          priority: { type: "integer", description: "1=高 2=中 3=低。書かれていなければ null" },
          duration_min: { type: "integer", description: "1回の面会にかかる分。書かれていなければ null" },
          appt_required: { type: "boolean", description: "アポが必要か。書かれていなければ null" },
          note: { type: "string", description: "面会ルールのうち、曜日・時間にできなかった注意点（例：MR面会は2か月に1回まで、受付で名刺）" },
          rules: {
            type: "array",
            items: {
              type: "object",
              properties: {
                weekday: { type: "integer", description: "0=日 1=月 … 6=土" },
                start: { type: "string", description: "HH:MM" },
                end: { type: "string", description: "HH:MM" },
                weeks: { type: "string", description: "第何週だけなら \"1,3\" のように。毎週なら空" },
                kind: { type: "string", enum: ["ok", "ng"], description: "ok=会える時間 ng=会えない時間" },
              },
              required: ["weekday", "start", "end", "kind"],
            },
          },
          code: { type: "string", description: "施設コード（表にあれば）。なければ空" },
          active: { type: "boolean", description: "面会不可なら false。それ以外は null" },
          unclear: { type: "string", description: "読み取れなかった・判断に迷ったこと。なければ空" },
        },
        required: ["row", "op", "facility", "rules"],
      },
    },
  },
  required: ["accounts"],
};
// deno-lint-ignore no-explicit-any
async function parseRows(input: { rows?: any[]; headers?: string[]; text?: string; existing?: string[] }) {
  const model = await appSetting("parse_model", "claude-sonnet-5-5");
  const sys = `あなたは製薬会社のMRの「面会ルール帳」を整理する係です。
得意先（病院・クリニック・診療科・先生）ごとに、面会できる曜日と時間帯を構造化します。

- 「火・木 13:00〜14:00」→ 火(2)と木(4)に ok 13:00-14:00
- 「昼休み」「お昼」は 12:00-13:00、「午前」は 9:00-12:00、「午後」は 13:00-17:00、「夕方」は 16:00-18:00、「診療後」は 17:00-18:30 とみなし、unclear に「○○を□□とみなしました」と書く
- 「水曜NG」「木午後不可」などは ng
- 「第1・3水曜」は weeks に "1,3"
- 「平日」は月〜金、「毎日」も月〜金とする
- 「アポ制」「要アポ」は appt_required=true
- 曜日・時間にできない条件は note に短く残す
- 1行に複数の先生・診療科が並ぶときは、分けて別の得意先にする（row は同じ番号）
- 書かれていないことは作らない（null か空にする）

表が「○をつける形」のとき（見出しに時刻や曜日が並んでいる表）:
- 見出しが時刻（11:30、12:00、13:00 など）の列に○があれば、その時刻から30分を会える時間とする（13:00に○→13:00-13:30）
- 見出しが曜日（月・火・水・木・金）の列に○があれば、その曜日に会える
- 時刻の○と曜日の○を掛け合わせて rules にする（月・火に○、13:00と18:30に○ → 月13:00-13:30、月18:30-19:00、火13:00-13:30、火18:30-19:00）
- 時刻に○があって曜日に○がなければ月〜金、曜日だけ○で時刻に○がなければ、その曜日の 9:00-19:00
- 「面会不可」に○があれば active=false にし、rules は空
- 施設名は書かれているとおりに残す（「医療」「財団」など後ろの文字も消さない。Veevaで探すときに使うため）
- 「コード」は code に入れる
- 「その他」などの自由記述は、特定の先生の面会時間（例「副院長12:00月火水金」）が読み取れればその先生を別の得意先にしてルールを作る。それ以外の人間関係・処方状況などのメモは note に短くまとめる`;
  const userText = input.text
    ? `次の文章から、追加・変更・削除したい得意先を読み取ってください（今ある得意先の名前: ${(input.existing ?? []).slice(0, 300).join("／")}）。\n\n${input.text}`
    : `次はExcelの表です。列の意味を判断して、各行を読み取ってください。\n見出し: ${JSON.stringify(input.headers ?? [])}\n` +
      (input.rows ?? []).map((r: Item) => `行${r.__row}: ${JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== "__row")))}`).join("\n");
  const res = await claude({
    model, max_tokens: 8000, system: sys,
    tools: [{ name: "accounts", description: "読み取った得意先と面会ルール", input_schema: ACCOUNT_SCHEMA }],
    // 新しいモデルは「必ずこのツールを使う」指定（tool/any）ができないので auto にして、文面で頼む
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: userText + "\n\n読み取った結果は、必ず accounts ツールを1回だけ呼んで返してください。" }],
  });
  // deno-lint-ignore no-explicit-any
  let out = res.content?.find((c: any) => c.type === "tool_use")?.input?.accounts;
  if (!out) {
    // ツールを使わず文章で返したときは、中のJSONを拾う
    // deno-lint-ignore no-explicit-any
    const txt = (res.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
    const m = txt.match(/\{[\s\S]*\}/);
    try { out = m ? JSON.parse(m[0]).accounts : null; } catch { out = null; }
    if (!out) throw new HttpError(502, "AIが結果を返しませんでした。もう一度試してください");
  }
  return { accounts: out, usage: res.usage, model };
}
const keyOf = (a: Item) => [a.facility, a.dept, a.doctor].map((x) => String(x ?? "").replace(/\s|　/g, "").toLowerCase()).join("|");
// deno-lint-ignore no-explicit-any
function ruleRows(accountId: string, rules: any[]) {
  return (rules ?? []).map((r) => ({
    account_id: accountId, weekday: +r.weekday, start_min: typeof r.start === "number" ? r.start : hm(r.start ?? r.start_min),
    end_min: typeof r.end === "number" ? r.end : hm(r.end ?? r.end_min), weeks: r.weeks || null, kind: r.kind === "ng" ? "ng" : "ok", note: r.note ?? null,
  })).filter((r) => r.end_min > r.start_min && r.weekday >= 0 && r.weekday <= 6);
}
// deno-lint-ignore no-explicit-any
async function saveAccount(a: any) {
  const row: Item = {
    facility: String(a.facility ?? "").trim(), dept: a.dept || null, doctor: a.doctor || null, address: a.address || null,
    per_month: a.per_month ?? 2, priority: a.priority ?? 2, duration_min: a.duration_min ?? 15, appt_required: !!a.appt_required,
    note: a.note || null, active: a.active !== false, extra: { ...(a.extra ?? {}), ...(a.code ? { code: String(a.code) } : {}), ...(a.notion_id ? { notion_page_id: String(a.notion_id) } : {}) }, updated_at: new Date().toISOString(),
    facility_type: a.facility_type === "hospital" || a.facility_type === "clinic" ? a.facility_type : null,
  };
  if (!row.facility) throw new HttpError(400, "施設名がありません");
  let id = a.id;
  if (id) {
    const old = must(await sb.from("mk_accounts").select("address,lat").eq("id", id).single()) as Item;
    if (old.address !== row.address || old.lat == null) Object.assign(row, await geoFields(row.address));
    must(await sb.from("mk_accounts").update(row).eq("id", id));
  } else {
    Object.assign(row, await geoFields(row.address));
    id = (must(await sb.from("mk_accounts").insert(row).select("id").single()) as Item).id;
  }
  if (Array.isArray(a.rules)) {
    must(await sb.from("mk_rules").delete().eq("account_id", id));
    const rr = ruleRows(id, a.rules); if (rr.length) must(await sb.from("mk_rules").insert(rr));
  }
  return id;
}
async function geoFields(address: string | null) {
  if (!address) return { lat: null, lng: null, geo_note: null };
  const g = await geocode(address);
  return g ? { lat: g.lat, lng: g.lng, geo_note: g.title } : { lat: null, lng: null, geo_note: "住所から位置を取れませんでした" };
}

// ───────────── Notionのデータベースから取り込む（AIは使わない）─────────────
// 列：名前(施設名) コード 種別(病院/クリニック) 診療科 医師名 曜日(複数) 時間(複数・その時刻から30分) 面会不可 月に何回 優先度(高/中/低) アポ必要 住所 その他
async function notionImport(url: string) {
  const key = env("NOTION_API_KEY", "NOTION_KEY", "NOTION_TOKEN");
  if (!key) throw new HttpError(500, "NOTION_API_KEY が設定されていません");
  const id = (String(url).replace(/-/g, "").match(/[0-9a-f]{32}/i) || [])[0];
  if (!id) throw new HttpError(400, "NotionのデータベースのURLを入れてください");
  // deno-lint-ignore no-explicit-any
  const pages: any[] = []; let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`https://api.notion.com/v1/databases/${id}/query`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
      body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
    });
    if (r.status === 404) throw new HttpError(404, "Notionのデータベースが見つかりません。データベースのページ（またはTsumura wikiなどの親ページ）の「…」→「コネクト」から、日記・Notion Quickと同じインテグレーションを追加してください");
    if (!r.ok) throw new HttpError(502, `Notionのエラー (${r.status}): ${(await r.text()).slice(0, 200)}`);
    const j = await r.json(); pages.push(...j.results); if (!j.has_more) break; cursor = j.next_cursor;
  }
  // deno-lint-ignore no-explicit-any
  const txt = (p: any) => !p ? "" : p.type === "title" ? p.title.map((t: any) => t.plain_text).join("") : p.type === "rich_text" ? p.rich_text.map((t: any) => t.plain_text).join("")
    : p.type === "select" ? p.select?.name ?? "" : p.type === "number" ? (p.number ?? "") + "" : "";
  // deno-lint-ignore no-explicit-any
  const multi = (p: any): string[] => p?.type === "multi_select" ? p.multi_select.map((o: any) => o.name) : p?.type === "select" && p.select ? [p.select.name] : txt(p).split(/[,、・\s]+/).filter(Boolean);
  const WDJ: Record<string, number> = { 日: 0, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6 };
  const accounts = pages.map((pg, i) => {
    const P = pg.properties ?? {};
    // deno-lint-ignore no-explicit-any
    const titleProp = Object.values(P).find((x: any) => x.type === "title");
    const facility = txt(titleProp).trim();
    const days = multi(P["曜日"]).map((d) => WDJ[d.trim().slice(0, 1)]).filter((x) => x != null);
    const times = multi(P["時間"]).map((t) => hm(t)).filter((x) => x > 0);
    const ng = P["面会不可"]?.checkbox === true;
    const ds = days.length ? days : [1, 2, 3, 4, 5];
    // deno-lint-ignore no-explicit-any
    const rules: any[] = [];
    if (!ng && (days.length || times.length)) for (const d of ds) {
      if (times.length) for (const t of times) rules.push({ weekday: d, start: hhmm(t), end: hhmm(t + 30), kind: "ok" });
      else rules.push({ weekday: d, start: "09:00", end: "19:00", kind: "ok" });
    }
    const typ = txt(P["種別"]);
    const pr = txt(P["優先度"]);
    const pm = P["月に何回"]?.number;
    return {
      row: i + 1, op: "upsert", facility, dept: txt(P["診療科"]).trim(), doctor: txt(P["医師名"]).trim(), address: txt(P["住所"]).trim(),
      facility_type: typ === "病院" ? "hospital" : typ === "クリニック" ? "clinic" : "",
      per_month: typeof pm === "number" ? pm : null, priority: pr === "高" ? 1 : pr === "中" ? 2 : pr === "低" ? 3 : null,
      appt_required: P["アポ必要"]?.type === "checkbox" ? P["アポ必要"].checkbox : null,
      note: txt(P["その他"]).trim(), code: txt(P["コード"]).trim(), active: ng ? false : true, rules, notion_id: pg.id,
      extra: { ...(txt(P["アポの取り方"]).trim() ? { appt_method: txt(P["アポの取り方"]).trim() } : {}), ...(txt(P["目的"]).trim() ? { purpose: txt(P["目的"]).trim() } : {}), ...(txt(P["報告用の先生"]).trim() ? { report_doctors: txt(P["報告用の先生"]).split(/[\n,、]+/).map((t) => t.replace(/[\s　]+/g, " ").trim()).filter(Boolean) } : {}) },
      unclear: !ng && !rules.length ? "曜日・時間が入っていないので、面会不可として扱います" : "",
    };
  }).filter((a) => a.facility);
  // 次から同じURLを使う
  const cur = (await settings()).notion ?? {};
  must(await sb.from("mk_settings").upsert({ key: "notion", value: { ...cur, db_url: url }, updated_at: new Date().toISOString() }));
  return { accounts };
}

// ───────────── Notionのデータベースへ書き出す（アプリの得意先 → Notion）─────────────
// 同じ得意先は前に書き出したページを上書きする（ページIDを得意先に覚えておく）。×（会えない時間）はNotionに列がないので書き出さない
async function notionExport(offset: number, limit: number) {
  const key = env("NOTION_API_KEY", "NOTION_KEY", "NOTION_TOKEN");
  if (!key) throw new HttpError(500, "NOTION_API_KEY が設定されていません");
  const url = (await settings()).notion?.db_url ?? "";
  const dbId = (String(url).replace(/-/g, "").match(/[0-9a-f]{32}/i) || [])[0];
  if (!dbId) throw new HttpError(400, "先に「Notionから読み込む」を一度押して、データベースのURLを覚えさせてください");
  const accs = must(await sb.from("mk_accounts").select("*").order("facility").order("id")) as Item[];
  const rules = must(await sb.from("mk_rules").select("*")) as Item[];
  const part = accs.slice(offset, offset + limit);
  const H = { Authorization: `Bearer ${key}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
  const rt = (v: unknown) => ({ rich_text: v ? [{ type: "text", text: { content: String(v).slice(0, 1900) } }] : [] });
  const lab = (m: number) => `${Math.floor(m / 60)}:${pad(m % 60)}`;
  const WDN = ["日", "月", "火", "水", "木", "金", "土"];
  let created = 0, updated = 0; const errors: string[] = [];
  for (const a of part) {
    const ok = rules.filter((r) => r.account_id === a.id && r.kind === "ok");
    const days = [...new Set(ok.map((r) => r.weekday as number))].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7));
    const times = new Set<number>();
    for (const r of ok) {
      if (r.start_min <= 9 * 60 && r.end_min >= 19 * 60) continue; // 一日中なら時間は空（曜日だけ）
      for (let t = r.start_min; t < r.end_min; t += 30) times.add(t);
    }
    const props: Item = {
      "名前": { title: [{ type: "text", text: { content: a.facility } }] },
      "コード": rt(a.extra?.code), "診療科": rt(a.dept), "医師名": rt(a.doctor), "住所": rt(a.address), "その他": rt(a.note),
      "種別": { select: a.facility_type === "hospital" ? { name: "病院" } : a.facility_type === "clinic" ? { name: "クリニック" } : null },
      "曜日": { multi_select: days.map((d) => ({ name: WDN[d] })) },
      "時間": { multi_select: [...times].sort((x, y) => x - y).map((t) => ({ name: lab(t) })) },
      "面会不可": { checkbox: a.active === false },
      "月に何回": { number: a.per_month ?? null },
      "優先度": { select: a.priority === 1 ? { name: "高" } : a.priority === 3 ? { name: "低" } : { name: "中" } },
      "アポ必要": { checkbox: !!a.appt_required },
      "アポの取り方": rt(a.extra?.appt_method),
      "目的": rt(a.extra?.purpose),
      "報告用の先生": rt((a.extra?.report_doctors ?? []).join("、")),
    };
    try {
      let pageId = a.extra?.notion_page_id as string | undefined;
      let r: Response | null = null;
      if (pageId) {
        r = await fetch(`https://api.notion.com/v1/pages/${pageId}`, { method: "PATCH", headers: H, body: JSON.stringify({ properties: props, archived: false }) });
        if (r.ok) updated++; else { await r.text(); pageId = undefined; }
      }
      if (!pageId) {
        r = await fetch("https://api.notion.com/v1/pages", { method: "POST", headers: H, body: JSON.stringify({ parent: { database_id: dbId }, properties: props }) });
        if (r.status === 404) throw new HttpError(404, "Notionのデータベースが見つかりません。連携のアクセスに「担当施設」が入っているか確かめてください");
        if (!r.ok) { errors.push(`${a.facility}: ${(await r.text()).slice(0, 120)}`); continue; }
        const j = await r.json(); created++;
        must(await sb.from("mk_accounts").update({ extra: { ...(a.extra ?? {}), notion_page_id: j.id } }).eq("id", a.id));
      }
    } catch (e) { if (e instanceof HttpError) throw e; errors.push(`${a.facility}: ${e}`); }
    await new Promise((res) => setTimeout(res, 350)); // Notionの回数制限（1秒に3回まで）
  }
  return { total: accs.length, next: offset + part.length, created, updated, errors };
}

// ───────────── 入口 ─────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    // iPhoneショートカットからリマインダーを受け取る
    if (req.method === "POST" && url.searchParams.get("action") === "reminders") {
      const expected = env("MENKAI_SHORTCUT_TOKEN");
      if (!expected) return new Response("MENKAI_SHORTCUT_TOKEN がまだ入っていません", { status: 500 });
      if (!sameToken((req.headers.get("x-menkai-token") || "").trim(), expected)) return new Response("合言葉が違います", { status: 401 });
      const body = await req.text();
      const rows = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
        const [title = "", due = "", list = "", notes = ""] = l.split(/\t|\|\|/);
        const t = due.trim(); let at: string | null = null; let allDay = false;
        if (t) { const d = new Date(t); if (!isNaN(d.getTime())) { at = d.toISOString(); allDay = minOf(d.getTime()) === 0; } }
        return { title: title.trim(), due_at: at, all_day: allDay, list_name: list.trim() || null, notes: notes.trim() || null };
      }).filter((r) => r.title);
      must(await sb.from("mk_reminders").delete().gte("id", 0));
      if (rows.length) must(await sb.from("mk_reminders").insert(rows));
      return new Response(`受け取りました：${rows.length}件（期限あり ${rows.filter((r) => r.due_at).length}件）`, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (req.method !== "POST") return json({ error: "not found" }, 404);
    if (!(await isAllowedUser(req))) return json({ error: "ログインしてください" }, 401);
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case "load": {
        const [accs, rules, s] = await Promise.all([
          sb.from("mk_accounts").select("*").order("facility"), sb.from("mk_rules").select("*"), settings(),
        ]);
        const all = must(accs) as Item[]; const rr = must(rules) as Item[];
        for (const a of all) a.rules = rr.filter((r) => r.account_id === a.id);
        let icloud: string[] | null = null; let icloudError = "";
        if (hasIcloud()) {
          try { const pick = icloudPick(); const cs = await icloudCalendars(); icloud = cs.map((c) => c.name).filter((n) => !pick.length || pick.includes(n)); }
          catch (e) { icloud = []; icloudError = e instanceof Error ? e.message : String(e); }
        }
        return json({ accounts: all, settings: s, calendars: icsUrls().length, google_on: s.calendars?.google !== false, icloud, icloud_error: icloudError });
      }
      case "icloud_put": return json(await icloudPut(String(b.calendar ?? ""), b.event ?? {}));
      case "save_account": return json({ id: await saveAccount(b.account) });
      case "delete_account": must(await sb.from("mk_accounts").delete().eq("id", b.id)); return json({ ok: true });
      case "save_settings": {
        // deno-lint-ignore no-explicit-any
        const v: Record<string, any> = b.settings ?? {};
        if (v.office) {
          const old = (await settings()).office ?? {};
          if (v.office.address && (v.office.address !== old.address || old.lat == null)) {
            const g = await geocode(v.office.address);
            v.office = { ...v.office, lat: g?.lat ?? null, lng: g?.lng ?? null, geo_note: g ? g.title : "住所から位置を取れませんでした" };
          }
        }
        for (const [k, val] of Object.entries(v)) must(await sb.from("mk_settings").upsert({ key: k, value: val, updated_at: new Date().toISOString() }));
        return json({ settings: await settings() });
      }
      case "geocode": {
        // after（前回の最後のid）より後を順に処理する。取れなかった所で止まらないように
        let q = sb.from("mk_accounts").select("id,address").is("lat", null).not("address", "is", null).order("id").limit(25);
        if (b.after) q = q.gt("id", b.after);
        const list = must(await q) as Item[];
        let ok = 0;
        const failed: string[] = [];
        for (const a of list) { const f = await geoFields(a.address); if (f.lat != null) ok++; else failed.push(a.id); must(await sb.from("mk_accounts").update(f).eq("id", a.id)); }
        return json({ tried: list.length, ok, last: list.length ? list[list.length - 1].id : null, done: list.length < 25 });
      }
      case "appt_mark": {
        // アポを打診したか（月ごと）。extra.appt_asked = { "2026-12": "2026-12-17" }
        const cur = must(await sb.from("mk_accounts").select("extra").eq("id", b.id).single()) as Item;
        const asked = { ...(cur.extra?.appt_asked ?? {}) };
        const m = String(b.month ?? "").slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, "月がわかりません");
        if (b.on) asked[m] = String(b.date ?? ymdOf(Date.now())); else delete asked[m];
        must(await sb.from("mk_accounts").update({ extra: { ...(cur.extra ?? {}), appt_asked: asked } }).eq("id", b.id));
        return json({ ok: true, appt_asked: asked });
      }
      case "visit_done": {
        const date = String(b.date ?? "").slice(0, 10) || ymdOf(Date.now());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "日付がわかりません");
        // 施設名は「医療」などの法人の種類と空白を外して比べる
        const key = (x: unknown) => String(x ?? "").replace(/[\s　]+(医療|財団|社団|社福)[^\s　]*$/, "").replace(/\s|　/g, "").toLowerCase();
        // 「東部病院　吉田先生」のように先生の名前が付いていたら、施設名と先生に分ける
        const rawFac = String(b.facility ?? "").trim();
        const dm = rawFac.match(/^(.+?)[\s　]+([^\s　]{1,8}?)[\s　]*(?:先生|医師|ドクター|Dr\.?)/)
          ?? rawFac.match(/^(.*(?:病院|クリニック|医院|診療所|センター|ＣＬ|CL|科))([^\s　]{1,8}?)(?:先生|医師|ドクター|Dr\.?)/);
        const facPart = dm && dm[1].trim().length >= 2 ? dm[1].trim() : rawFac;
        const docSaid = dm ? dm[2].replace(/[\s　]/g, "") : "";
        const fk = key(facPart);
        const accs = must(await sb.from("mk_accounts").select("id,facility,dept,doctor,duration_min,active")) as Item[];
        let acc: Item | null = b.account_id ? accs.find((a) => a.id === b.account_id) ?? null : null;
        const ws = mondayOf(date);
        const plan = (must(await sb.from("mk_plans").select("items,meta").eq("week_start", ws).eq("kind", "real").maybeSingle()) as Item | null) ?? { items: [], meta: {} };
        const items: Item[] = plan.items ?? [];
        const S0 = await settings();
        // 「違う」で選び直したとき：さっき済にした分を取り消す（日報から足した分は消し、予定にあった分は予定に戻す）
        if (b.undo) {
          const ui = items.findIndex((x) => x.date === date && x.account_id === b.undo && x.status === "done");
          if (ui >= 0) { if (items[ui].source === "nippo") items.splice(ui, 1); else items[ui].status = "plan"; }
        }
        // 「どれでもない」：取り消しだけして終わる（覚えた言い方も忘れる）
        if (b.cancel) {
          const al = { ...(S0.facility_alias ?? {}) };
          if (fk && al[fk]) { delete al[fk]; must(await sb.from("mk_settings").upsert({ key: "facility_alias", value: al, updated_at: new Date().toISOString() })); }
          must(await sb.from("mk_plans").upsert({ week_start: ws, kind: "real", items, meta: plan.meta ?? {}, updated_at: new Date().toISOString() }));
          return json({ ok: true, cancelled: true });
        }
        let how = acc ? "pick" : "";
        let others: Item[] = [];
        // 選んでもらった施設は「話した名前 → 得意先」として覚える（次からはすぐ決まる）
        if (acc && b.remember && fk) {
          const al = { ...(S0.facility_alias ?? {}), [fk]: acc.id };
          must(await sb.from("mk_settings").upsert({ key: "facility_alias", value: al, updated_at: new Date().toISOString() }));
        }
        let it = items.find((x) => x.date === date && (acc ? x.account_id === acc.id : !!fk && key(x.facility) === fk));
        if (!it && !acc && fk) {
          // 同じ施設に先生が何人かいるときは、その日の予定に入っている先生を選ぶ
          const groups = new Map<string, Item[]>();
          for (const a of accs) { const k = key(a.facility); if (!k) continue; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(a); }
          // 先生の名前が言われていれば、その施設の中でその先生（名字が合う得意先）を選ぶ
          const surname = (d: unknown) => String(d ?? "").trim().split(/[\s　]+/)[0];
          const byDoc = (list: Item[]) => docSaid ? list.find((a) => { const sn = surname(a.doctor); return sn.length >= 1 && (docSaid.includes(sn) || sn.includes(docSaid)); }) : undefined;
          const pickIn = (list: Item[]) => byDoc(list) ?? list.find((a) => items.some((x) => x.date === date && x.account_id === a.id)) ?? list.find((a) => a.active !== false) ?? list[0];
          const aliasId = (S0.facility_alias ?? {})[fk];
          if (aliasId) { const al = accs.find((a) => a.id === aliasId); if (al) { acc = pickIn(groups.get(key(al.facility)) ?? [al]); how = "alias"; } }
          if (!acc && groups.has(fk)) { acc = pickIn(groups.get(fk)!); how = "exact"; }
          let partial: string[] = [];
          if (!acc) {
            partial = [...groups.keys()].filter((k) => k.length >= 3 && fk.length >= 3 && (k.includes(fk) || fk.includes(k)));
            if (partial.length === 1) { acc = pickIn(groups.get(partial[0])!); how = "partial"; }
          }
          if (!acc) {
            // 音声入力で漢字がゆれる（矢原・谷原 → やはら）ので、読みが近い施設をAIに選ばせる
            const keys = [...groups.keys()].filter((k) => groups.get(k)!.some((a) => a.active !== false));
            const names = keys.map((k) => groups.get(k)![0].facility);
            let best: number[] = []; let sure = false;
            try {
              const model = await appSetting("match_model", "claude-sonnet-5-5");
              const res = await claude({
                model, max_tokens: 400,
                system: "医療機関名の照合係です。書かれた施設名は音声入力なので、同じ読みの別の漢字に変換されていることがよくあります（例：やはら→矢原・谷原・八原、たにぐち→谷口・田口）。書かれた漢字をいろいろな読み方（音読み・訓読み・人名の読み）でひらがなにしてみて、一覧の施設名の読みと比べてください。ひらがな・カタカナ・略称（地名や「医療」「財団」の有無）・「クリニック」「医院」「診療所」の言い換えのゆれも同じとみなします。読みの近いものを必ず候補に挙げ、ほとんど同じ読みのものが1つだけなら sure を true にします。答えはJSONだけ。",
                messages: [{ role: "user", content: `書かれた施設名：「${String(b.facility).slice(0, 80)}」\n\n一覧：\n${names.map((n, i) => `${i}: ${n}`).join("\n")}\n\n読みの近い順に最大3つの番号と、1つ目でほぼ間違いないかを {"best":[番号...],"sure":true/false} で答えてください。読みが少しでも近いものがあれば必ず入れてください。まったく見当がつかないときだけ {"best":[],"sure":false}。` }],
              });
              // deno-lint-ignore no-explicit-any
              const txt = (res.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
              const j = JSON.parse((txt.match(/\{[\s\S]*\}/) ?? ["{}"])[0]);
              best = (Array.isArray(j.best) ? j.best : []).map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n < keys.length).slice(0, 3);
              sure = !!j.sure;
              console.log(JSON.stringify({ match_ai: { said: String(b.facility).slice(0, 40), best: best.map((i) => names[i]), sure } }));
            } catch (e) { console.log(JSON.stringify({ match_ai_error: String(e) })); }
            if (best.length && sure) {
              acc = pickIn(groups.get(keys[best[0]])!); how = "ai";
              // 確かなときは言い方を覚える（次からはAIを使わずに決まる。違えば「違う」で選び直すと覚え直す）
              const al = { ...(S0.facility_alias ?? {}), [fk]: acc.id };
              must(await sb.from("mk_settings").upsert({ key: "facility_alias", value: al, updated_at: new Date().toISOString() }));
              others = [...new Set([...best.slice(1).map((i) => keys[i]), ...partial])].filter((k) => k !== key(acc!.facility)).slice(0, 3)
                .map((k) => pickIn(groups.get(k)!));
            } else {
              const ks = [...new Set([...best.map((i) => keys[i]), ...partial])].slice(0, 4);
              if (!ks.length) return json({ ok: false, reason: "施設が見つかりません" });
              const candidates = ks.map((k) => { const a = pickIn(groups.get(k)!); return { account_id: a.id, facility: a.facility, doctor: a.doctor ?? "" }; });
              return json({ ok: false, need_choice: true, candidates });
            }
          }
          if (acc) it = items.find((x) => x.date === date && x.account_id === acc!.id)
            ?? items.find((x) => x.date === date && key(x.facility) === key(acc!.facility));
        }
        if (!it && !acc) return json({ ok: false, reason: "施設が見つかりません" });
        // 日報の「日付」に時刻があれば（録音を始めた時刻＝面談の時刻）、それを訪問した時間にする
        const vmin = b.min != null && b.min !== "" && +b.min >= 0 && +b.min < 1440 ? Math.round(+b.min) : null;
        let changed = false;
        if (it) {
          if (it.status !== "done") { it.status = "done"; changed = true; }
          if (vmin != null && +it.start !== vmin) { const len = Math.max(5, (+it.end || 0) - (+it.start || 0)) || 15; it.start = vmin; it.end = vmin + len; changed = true; }
          if (changed) items.sort((x, y) => (x.date + hhmm(x.start)).localeCompare(y.date + hhmm(y.start)));
        }
        else {
          // 時刻は日報を書いた時刻ではなく、その先の面会できる時間に置く（夜にまとめて日報を書いても正しい時間になる）
          // 面会できる時間が複数あれば、ほかの訪問と重ならない最初の時間。なければその日の最後の訪問の後（なければ訪問開始の時刻）
          const dur = +acc!.duration_min || 15;
          const rr = must(await sb.from("mk_rules").select("*").eq("account_id", acc!.id)) as Item[];
          const wins = windowsFor({ rules: rr }, date, { s: 0, e: 24 * 60 }).sort((x, y) => x.s - y.s);
          const busyDay = items.filter((x) => x.date === date && x.status !== "skip");
          const free = (st: number) => !busyDay.some((x) => x.start < st + dur && x.end > st);
          let st = vmin ?? -1;
          if (st < 0) for (const w of wins) if (free(w.s)) { st = w.s; break; }
          if (st < 0 && wins.length) st = wins[0].s;
          if (st < 0) {
            const vs = hm(S0.plan?.visit_start ?? "12:00") || 720;
            const doneEnds = busyDay.filter((x) => x.status === "done").map((x) => +x.end);
            st = doneEnds.length ? Math.ceil((Math.max(...doneEnds) + 5) / 5) * 5 : vs;
          }
          // 得意先に先生の名前がない（病院としてまとめて登録した）ときは、日報に書いた先生の名前を残す
          const docName = String(acc!.doctor ?? "").trim() || docSaid;
          items.push({ date, start: st, end: st + dur, account_id: acc!.id, facility: acc!.facility, dept: acc!.dept, doctor: docName, status: "done", source: "nippo" });
          items.sort((x, y) => (x.date + hhmm(x.start)).localeCompare(y.date + hhmm(y.start)));
          changed = true;
        }
        if (changed) must(await sb.from("mk_plans").upsert({ week_start: ws, kind: "real", items, meta: plan.meta ?? {}, updated_at: new Date().toISOString() }));
        if (!changed && b.undo) must(await sb.from("mk_plans").upsert({ week_start: ws, kind: "real", items, meta: plan.meta ?? {}, updated_at: new Date().toISOString() }));
        const hit = (it ?? acc)!;
        return json({ ok: true, changed, added: !it, facility: hit.facility, account_id: hit.account_id ?? hit.id, how,
          candidates: others.map((a) => ({ account_id: a.id, facility: a.facility, doctor: a.doctor ?? "" })) });
      }
      case "parse": {
        const existing = (must(await sb.from("mk_accounts").select("facility,dept,doctor")) as Item[]).map((a) => [a.facility, a.dept, a.doctor].filter(Boolean).join(" "));
        const r = await parseRows({ rows: b.rows, headers: b.headers, text: b.text, existing });
        return json(r);
      }
      case "notion_import": return json(await notionImport(b.url));
      case "notion_export": return json(await notionExport(+b.offset || 0, Math.min(30, +b.limit || 20)));
      case "import_apply": {
        const all = must(await sb.from("mk_accounts").select("id,facility,dept,doctor")) as Item[];
        const map = new Map(all.map((a) => [keyOf(a), a.id]));
        let added = 0, updated = 0, removed = 0;
        for (const a of b.accounts ?? []) {
          const id = a.id ?? map.get(keyOf(a));
          if (a.op === "delete") { if (id) { must(await sb.from("mk_accounts").delete().eq("id", id)); removed++; } continue; }
          // 書かれていない項目は今の値を残す
          if (id) {
            const cur = must(await sb.from("mk_accounts").select("*").eq("id", id).single()) as Item;
            for (const k of ["per_month", "priority", "duration_min", "appt_required", "address", "note", "facility_type", "active"]) if (a[k] == null || a[k] === "") a[k] = cur[k];
            a.extra = { ...(cur.extra ?? {}), ...(a.extra ?? {}) };
            if (!a.rules?.length && !b.replace_empty_rules) delete a.rules;
          }
          await saveAccount({ ...a, id }); if (id) updated++; else added++;
        }
        for (const id of b.delete_ids ?? []) { must(await sb.from("mk_accounts").delete().eq("id", id)); removed++; }
        return json({ added, updated, removed });
      }
      case "week": {
        const ws = mondayOf(b.date ?? ymdOf(Date.now()));
        const [W, plans] = await Promise.all([buildWeek(ws), sb.from("mk_plans").select("*").eq("week_start", ws)]);
        const p = must(plans) as Item[];
        return json({
          week_start: ws, events: W.events, cal_errors: W.calErrors, holidays: W.holidays, reminders: W.reminders,
          real: p.find((x) => x.kind === "real") ?? null, report: p.find((x) => x.kind === "report") ?? null,
        });
      }
      case "generate": {
        const ws = mondayOf(b.date ?? ymdOf(Date.now()));
        const opts = { days_off: b.days_off ?? [], from: b.from, only: b.only };
        if (b.kind === "report" || b.kind === "both") {
          if (b.kind === "both") await generate(ws, "real", opts);
          const r = await generate(ws, "report", { days_off: b.days_off ?? [], only: b.only });
          return json({ week_start: ws, ...r });
        }
        return json({ week_start: ws, ...(await generate(ws, "real", opts)) });
      }
      case "save_plan": {
        const ws = mondayOf(b.date);
        const kind = b.kind === "report" ? "report" : "real";
        const cur = (must(await sb.from("mk_plans").select("meta").eq("week_start", ws).eq("kind", kind).maybeSingle()) as Item | null)?.meta ?? {};
        must(await sb.from("mk_plans").upsert({ week_start: ws, kind, items: b.items ?? [], meta: { ...cur, ...(b.meta ?? {}), edited_at: new Date().toISOString() }, updated_at: new Date().toISOString() }));
        return json({ ok: true });
      }
      default: return json({ error: "不明な操作です" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
