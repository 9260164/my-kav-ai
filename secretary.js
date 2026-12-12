// =====================================================================
//  Email Secretary on a Yemot HaMashiach line
//  Yemot (API extension)  <->  this server  <->  Gemini Live (voice + brain)  <->  Gmail (Apps Script bridge)
//  Keys on the phone:  *  = I want to talk (also stops the secretary mid-sentence)
//                      #  = I've finished talking
//  Yemot commands follow the ones that already worked in Kav AI (Kav AI itself is kept on the branch kav-ai-backup).
// =====================================================================
const http = require("http");
const crypto = require("crypto");
const { WebSocket } = require("ws");

// ---------------------------------------------------------------------
//  Settings come from Render's environment (the same ones Kav AI used):
//  GEMINI_API_KEYS, GEMINI_TTS_KEYS, YEMOT_TOKEN, EXT_PATH
//  The Gmail link (Apps Script address + password) is stored ENCRYPTED below and is
//  unlocked with the Gemini key that is already saved in Render, so it is never
//  readable in this public repository. GMAIL_SCRIPT_URL / GMAIL_SCRIPT_SECRET override it.
// ---------------------------------------------------------------------
const env = process.env;
const keyList = v => String(v || "").split(",").map(x => x.trim()).filter(Boolean);
const SEALED_GMAIL_LINK = "rbQj6Xxahpcf/p/rDKTLKfmEKu5o1cHyGYQMJt/qAq32nQs1sn/HU44+T7w/YcQdn4mJPPVc37uVOiUuc9YnCLJ1BozBVk4c3as5nG8i+AL4eaAG/biJIKsBNYG1cr8doen+POTOSprGp1xSDaehtN3RB2mm/OiIGivY60BSoVfGGoTPZYeylAGc6O2AWGjg9a0DmoMGgVbuhmbS1SRnbFPc+b3wQTI=";
// only these callers may use the line (SHA-256 of the last 9 digits, so the number itself isn't published)
const ALLOWED_CALLER_HASHES = keyList(env.ALLOWED_CALLER_HASHES).length ? keyList(env.ALLOWED_CALLER_HASHES) : ["87dd855b5962348a52361fb29212361082cd1e14d56032a5038748495be1fe7a"];
function unseal() {
  const candidates = [...keyList(env.GEMINI_API_KEYS), ...keyList(env.GEMINI_TTS_KEYS), env.GEMINI_LIVE_KEY, env.YEMOT_TOKEN].filter(Boolean);
  const raw = Buffer.from(SEALED_GMAIL_LINK, "base64");
  for (const k of candidates) {
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", crypto.createHash("sha256").update("email-secretary:" + k).digest(), raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      const j = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
      return { url: j.u, secret: j.s, key: k };
    } catch (e) {}
  }
  return null;
}
const sealed = unseal();
const cfg = {
  geminiKey: env.GEMINI_LIVE_KEY || (sealed && sealed.key && sealed.key.startsWith("AIza") ? sealed.key : keyList(env.GEMINI_API_KEYS)[0]),
  liveModel: env.LIVE_MODEL || "gemini-3.8-live",
  voice: env.SECRETARY_VOICE || "Charon",
  yemotToken: env.YEMOT_TOKEN,
  yemotBase: env.YEMOT_BASE,
  geminiWsUrl: env.GEMINI_WS_URL,
  filesFolder: env.EXT_PATH || "1",
  scriptUrl: env.GMAIL_SCRIPT_URL || (sealed && sealed.url),
  scriptSecret: env.GMAIL_SCRIPT_SECRET || (sealed && sealed.secret),
  holdMs: Number(env.HOLD_MS) || 0,
};
const PORT = Number(env.PORT) || 10000;
const YM = cfg.yemotBase || "https://www.call2all.co.il/ym/api/";
const TOKEN = cfg.yemotToken;                       // "<system number>:<password>"
const FD = String(cfg.filesFolder || "8").replace(/^\/+|\/+$/g, ""); // a regular Yemot extension that holds temporary audio files
const REC_MAX = String(cfg.recordMaxSeconds || 90);
const WAIT_SEC = String(cfg.waitForStarSeconds || 12);
const HOLD_MS = cfg.holdMs || 3500;                 // how long a Yemot request may wait for the next piece of the answer
const log = (...a) => console.log(new Date().toLocaleTimeString("en-GB"), ...a);
process.on("unhandledRejection", e => log("unhandled: " + (e && e.stack || e)));
process.on("uncaughtException", e => log("uncaught: " + (e && e.stack || e)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------
//  Audio helpers
// ---------------------------------------------------------------------
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF"); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
function mulawDecode(u) { u = ~u & 0xff; const sign = u & 0x80, exp = (u >> 4) & 7, mant = u & 0x0f; let s = ((mant << 3) + 0x84) << exp; s -= 0x84; return sign ? -s : s; }
function alawDecode(a) { a ^= 0x55; let t = (a & 0x0f) << 4; const seg = (a & 0x70) >> 4; if (seg === 0) t += 8; else if (seg === 1) t += 0x108; else { t += 0x108; t <<= seg - 1; } return (a & 0x80) ? t : -t; }
// any WAV Yemot gives us -> { rate, pcm16 mono }
function parseWav(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") throw new Error("recording is not a WAV file");
  let p = 12, fmt = 1, ch = 1, rate = 8000, bits = 16, data = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString("ascii", p, p + 4), sz = buf.readUInt32LE(p + 4);
    if (id === "fmt ") { fmt = buf.readUInt16LE(p + 8); ch = buf.readUInt16LE(p + 10); rate = buf.readUInt32LE(p + 12); bits = buf.readUInt16LE(p + 22); if (fmt === 0xfffe) fmt = buf.readUInt16LE(p + 32); }
    if (id === "data") { data = buf.subarray(p + 8, Math.min(buf.length, p + 8 + sz)); break; }
    p += 8 + sz + (sz & 1);
  }
  if (!data) throw new Error("WAV without data");
  const frames = Math.floor(data.length / ((bits / 8) * ch)), out = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    let v;
    const o = i * (bits / 8) * ch;
    if (fmt === 1 && bits === 16) v = data.readInt16LE(o);
    else if (fmt === 1 && bits === 8) v = (data[o] - 128) << 8;
    else if (fmt === 7) v = mulawDecode(data[o]);
    else if (fmt === 6) v = alawDecode(data[o]);
    else throw new Error("unsupported WAV format " + fmt + "/" + bits);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  return { rate, pcm: out };
}
// linear resample of PCM16 mono
function resample(pcm, from, to) {
  if (from === to) return pcm;
  const n = Math.floor(pcm.length / 2), m = Math.floor(n * to / from), out = Buffer.alloc(m * 2);
  for (let j = 0; j < m; j++) {
    const x = j * from / to, i = Math.floor(x), f = x - i;
    const a = pcm.readInt16LE(Math.min(i, n - 1) * 2), b = pcm.readInt16LE(Math.min(i + 1, n - 1) * 2);
    out.writeInt16LE(Math.round(a + (b - a) * f), j * 2);
  }
  return out;
}
// Gemini 24 kHz -> 8 kHz phone audio (average of 3, like Kav AI's to8k)
function to8k(pcm24) {
  const n = Math.floor(pcm24.length / 6), out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round((pcm24.readInt16LE(i * 6) + pcm24.readInt16LE(i * 6 + 2) + pcm24.readInt16LE(i * 6 + 4)) / 3), i * 2);
  return out;
}
function tone(sec, f1, f2, amp, tailSilence = 0) {
  const rate = 8000, n = Math.round(rate * sec), pcm = Buffer.alloc((n + Math.round(rate * tailSilence)) * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate, f = f1 + (f2 - f1) * (i / n), env = Math.min(1, i / 80, (n - i) / 80);
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * t) * amp * env), i * 2);
  }
  return wav(pcm, rate);
}

// ---------------------------------------------------------------------
//  Yemot file API (same calls as Kav AI)
// ---------------------------------------------------------------------
const yp = name => "ivr2:" + FD + "/" + name + (/\.[a-z0-9]+$/.test(name) ? "" : ".wav");
async function ymFetch(url, opt, ms) { return fetch(url, { ...opt, signal: AbortSignal.timeout(ms) }); }
async function upload(name, buf) {
  const attempts = [{ q: true, field: "file" }, { q: true, field: "upload" }, { q: false, field: "upload" }, { q: false, field: "file" }];
  let last = "";
  for (const a of attempts) {
    try {
      const f = new FormData();
      let url = YM + "UploadFile";
      if (a.q) url += "?token=" + encodeURIComponent(TOKEN) + "&path=" + encodeURIComponent(yp(name)) + "&convertAudio=1";
      else { f.append("token", TOKEN); f.append("path", yp(name)); f.append("convertAudio", "1"); }
      f.append(a.field, new Blob([buf], { type: "audio/wav" }), name + ".wav");
      const r = await ymFetch(url, { method: "POST", body: f }, 20000);
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.responseStatus === "OK") return;
      last = JSON.stringify(j).slice(0, 200);
    } catch (e) { last = e.message; }
  }
  throw new Error("Yemot upload failed: " + last);
}
async function download(name) {
  let last = "";
  for (let i = 0; i < 4; i++) {
    try {
      const r = await ymFetch(YM + "DownloadFile?token=" + encodeURIComponent(TOKEN) + "&path=" + encodeURIComponent(yp(name)), {}, 10000);
      const b = Buffer.from(await r.arrayBuffer());
      if (r.ok && b.length > 100 && b.subarray(0, 4).toString() === "RIFF") return b;
      last = r.status + " " + b.subarray(0, 80).toString("utf8").replace(/\s+/g, " ");
    } catch (e) { last = e.message; }
    await sleep(500);
  }
  throw new Error("Yemot download failed: " + last);
}
function del(name) {
  fetch(YM + "FileAction?token=" + encodeURIComponent(TOKEN) + "&action=delete&what=" + encodeURIComponent(yp(name)), { signal: AbortSignal.timeout(8000) }).catch(() => {});
}
// the greeting: recorded once in the Gemini voice and kept in the Yemot folder, so every call starts instantly
const GREETING_TEXT = env.SECRETARY_GREETING || "Hi, it's your secretary. What can I do for you?";
const GREET_NAME = "sechello" + crypto.createHash("sha256").update(GREETING_TEXT + "|" + (env.SECRETARY_VOICE || "Charon")).digest("hex").slice(0, 6);
let greetReady = false, greetP = null;
async function ymHas(name) {
  const r = await ymFetch(YM + "GetIVR2Dir?token=" + encodeURIComponent(TOKEN) + "&path=" + encodeURIComponent("ivr2:" + FD), {}, 8000);
  const j = await r.json().catch(() => ({}));
  if (j.responseStatus !== "OK") throw new Error("Yemot dir " + JSON.stringify(j).slice(0, 100));
  return JSON.stringify(j).includes(name + ".wav");
}
// one-off: Gemini Live says a fixed sentence, returns 24 kHz PCM
function liveSay(text) {
  return new Promise((res, rej) => {
    const models = [cfg.liveModel || "gemini-3.8-live", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025"];
    const tryModel = i => {
      if (i >= models.length) return rej(new Error("GEMINI could not record the greeting"));
      const ws = new WebSocket((cfg.geminiWsUrl || "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent") + "?key=" + encodeURIComponent(cfg.geminiKey));
      const bufs = []; let done = false;
      const fin = ok => { if (done) return; done = true; clearTimeout(to); try { ws.close(); } catch (e) {} ok ? res(Buffer.concat(bufs)) : tryModel(i + 1); };
      const to = setTimeout(() => fin(bufs.length > 0), 20000);
      ws.on("open", () => ws.send(JSON.stringify({ setup: { model: "models/" + models[i],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice || "Charon" } } } },
        systemInstruction: { parts: [{ text: "You are a friendly, calm personal secretary answering the phone. When asked to say a sentence, say exactly that sentence and nothing else." }] } } })));
      ws.on("message", raw => { let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
        if (m.setupComplete) ws.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text: "Say exactly: " + text }] }], turnComplete: true } }));
        for (const p of m.serverContent?.modelTurn?.parts || []) if (p.inlineData?.data) bufs.push(Buffer.from(p.inlineData.data, "base64"));
        if (m.serverContent?.turnComplete) fin(bufs.length > 0);
      });
      ws.on("close", () => fin(bufs.length > 0));
      ws.on("error", () => fin(false));
    };
    tryModel(0);
  });
}
const PHRASES = {
  bye: "Okay, goodbye.",
  wait: "One moment.",
  errGemini: "Sorry, I can't reach the assistant right now. Please try again in a minute.",
  errYemot: "Sorry, there's a problem with the phone system's audio. Please try again.",
  errDownload: "Sorry, I didn't catch that recording. Press star and try again.",
  errGmail: "Sorry, I can't reach your Gmail right now.",
  errGeneral: "Sorry, something went wrong. Please try again.",
  notAllowed: "Sorry, this number isn't authorised for this line.",
  notSetUp: "Sorry, this line isn't set up yet.",
};
const phraseName = k => "secp" + k.toLowerCase() + crypto.createHash("sha256").update(PHRASES[k] + "|" + (env.SECRETARY_VOICE || "Charon")).digest("hex").slice(0, 6);
const phraseReady = {};
let phrasesP = null;
function ensurePhrases() {
  if (!phrasesP) phrasesP = (async () => {
    let have = "";
    try { const r = await ymFetch(YM + "GetIVR2Dir?token=" + encodeURIComponent(TOKEN) + "&path=" + encodeURIComponent("ivr2:" + FD), {}, 8000); have = JSON.stringify(await r.json()); } catch (e) {}
    for (const k of Object.keys(PHRASES)) {
      if (have.includes(phraseName(k) + ".wav")) { phraseReady[k] = true; continue; }
      try { await upload(phraseName(k), wav(to8k(await liveSay(PHRASES[k])), 8000)); phraseReady[k] = true; }
      catch (e) { log("WARNING phrase " + k + ": " + e.message); }
    }
    log("Fixed phrases ready: " + Object.keys(phraseReady).join(", "));
  })().finally(() => { phrasesP = null; });
  return phrasesP;
}
// a fixed message: the Gemini-voice file if recorded, otherwise Yemot reads the English text
const phrase = k => phraseReady[k] ? "f-" + FD + "/" + phraseName(k) : "t-" + PHRASES[k].replace(/[.\-"'&|,=]/g, " ").replace(/\s+/g, " ").trim();
function ensureGreeting() {
  if (greetReady) return Promise.resolve(true);
  if (!greetP) greetP = (async () => {
    try {
      if (await ymHas(GREET_NAME)) { greetReady = true; return true; }
      const pcm = await liveSay(GREETING_TEXT);
      await upload(GREET_NAME, wav(to8k(pcm), 8000));
      greetReady = true; log("Greeting recorded in the Gemini voice (" + GREET_NAME + ")");
      return true;
    } catch (e) { log("WARNING greeting: " + e.message); return false; }
    finally { greetP = null; }
  })();
  return greetP;
}
// fixed sound files: a beep before recording and a soft "thinking" blip while waiting
let assetsReady = null, assetsDone = false;
function ensureAssets() {
  if (!assetsReady) assetsReady = (async () => {
    await upload("secbeep", tone(0.3, 1000, 1000, 11000));
    await upload("secblip", tone(0.22, 660, 880, 3500, 1.0));
    log("Yemot sound files uploaded to extension " + FD);
    assetsDone = true;
    return true;
  })().catch(e => { assetsReady = null; log("WARNING " + e.message); return false; });
  return assetsReady;
}

// ---------------------------------------------------------------------
//  Gmail via the Google Apps Script bridge (same as the app)
// ---------------------------------------------------------------------
async function gmail(action, args = {}) {
  const r = await fetch(cfg.scriptUrl, { method: "POST", body: JSON.stringify({ secret: cfg.scriptSecret, action, args }), redirect: "follow", signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("Gmail bridge error " + r.status);
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
function whenText(iso) {
  const d = new Date(iso), now = new Date(), h = (now - d) / 3600e3;
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (h < 24 && d.getDate() === now.getDate()) return "today " + t;
  if (h < 48) return "yesterday " + t;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
const summarise = m => ({ ...m, received: whenText(m.received) });
function cleanBody(t) {
  const cuts = [/\n\s*On .{0,250}wrote:\s*\n/s, /\n-{2,}\s*Original Message\s*-{2,}/i, /\n\s*From: .+\n\s*Sent: /i, /\n\s*בתאריך .{0,250}(כתב|נכתב)/s, /\n_{10,}/];
  for (const re of cuts) { const m = t.match(re); if (m && m.index > 40) t = t.slice(0, m.index); }
  t = t.split("\n").filter(l => !/^\s*>/.test(l)).join("\n");
  return t.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
async function askGeminiAboutFile(b64, mime, prompt) {
  let lastErr = "";
  for (const model of ["gemini-3.8-flash", "gemini-3-flash-preview", "gemini-2.5-flash"]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cfg.geminiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime.toLowerCase().replace("image/jpg", "image/jpeg"), data: b64 } }, { text: prompt }] }] })
    });
    if (r.ok) { const j = await r.json(); return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim() || "(No readable text found.)"; }
    lastErr = r.status + " " + (await r.text()).slice(0, 150);
    if (r.status !== 404 && r.status !== 400) break;
  }
  throw new Error("Couldn't read the attachment: " + lastErr);
}
function makeTools(call) {
  const DRAFTS = []; let seq = 1;
  return {
    async inbox_overview({ count = 5 } = {}) { const r = await gmail("inbox_overview", { count }); return { unread_in_inbox: r.unread_in_inbox, latest: r.latest.map(summarise) }; },
    async search_emails({ query, count = 8 }) { const r = await gmail("search_emails", { query, count }); return { query, found: r.emails.length, emails: r.emails.map(summarise) }; },
    async read_email({ id, mark_read = true }) {
      const r = summarise(await gmail("read_email", { id, mark_read }));
      let body = cleanBody(r.body || ""); if (body.length > 4000) body = body.slice(0, 4000) + " …[truncated]";
      return { ...r, body };
    },
    async read_attachment({ email_id, name = "", index = 1, question = "" }) {
      const a = await gmail("get_attachment", { email_id, name, index });
      if (a.text !== undefined) { const t = a.text.replace(/[ \t]+/g, " ").trim(); return { name: a.name, type: a.type, text: t.length > 8000 ? t.slice(0, 8000) + " …[document continues]" : t }; }
      if (!/^(application\/pdf|image\/(png|jpeg|jpg|webp|heic|heif)|text\/)/i.test(a.type)) return { name: a.name, type: a.type, error: "Can't read this file type by phone." };
      const prompt = (question ? `The user asks: "${question}". Answer that first, precisely, using the document.\n\n` : "") +
        "Read this attachment for someone who will hear it over the phone. If it is short (under ~600 words), give its full text cleanly. If longer, give a thorough summary: what it is, who it's from/to, and every key figure, amount, date, name, address and deadline. Plain text, no markdown. If it's a scan or photo, read what is written.";
      return { name: a.name, type: a.type, content: await askGeminiAboutFile(a.base64, a.type, prompt) };
    },
    async find_contact({ name }) { return gmail("find_contact", { name }); },
    async draft_email({ to = "", subject = "", body, cc = "", reply_to_id = "", attach_from_email_ids = "", attachment_names = "" }) {
      if (reply_to_id) {
        const m = await gmail("email_meta", { id: reply_to_id });
        if (!to) to = m.from; if (!subject) subject = m.subject;
        if (subject && !/^re:/i.test(subject)) subject = "Re: " + subject;
      }
      const attachList = [];
      if (attach_from_email_ids) {
        const want = attachment_names.split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
        for (const id of attach_from_email_ids.split(",").map(x => x.trim()).filter(Boolean)) {
          const r = await gmail("read_email", { id, mark_read: false });
          (r.attachments || []).forEach(a => { const n = a.name || a; if (!want.length || want.some(w => n.toLowerCase().includes(w))) attachList.push(n); });
        }
        if (!attachList.length) return { error: "No matching attachments found in those emails." };
      }
      const d = { id: "d" + seq++, to, cc, subject, body, reply_to_id, attach_from_email_ids, attachment_names };
      DRAFTS.push(d);
      return { draft_id: d.id, to, cc, subject, body, attachments: attachList, status: "Draft ready (not sent). Read it back, including any attachments, and get a clear yes before calling send_email." };
    },
    async draft_forward({ forward_id, to, note = "", cc = "" }) {
      const r = await gmail("read_email", { id: forward_id, mark_read: false });
      const subject = /^(fwd?|fw):/i.test(r.subject) ? r.subject : "Fwd: " + r.subject;
      const atts = (r.attachments || []).map(x => x.name || x);
      const d = { id: "d" + seq++, to, cc, subject, note, forward_id };
      DRAFTS.push(d);
      return { draft_id: d.id, to, cc, subject, note, attachments: atts, status: "Forward ready (not sent). Read back who it's going to, the note and the attachments, and get a clear yes before calling send_email." };
    },
    async send_email({ draft_id }) {
      const d = DRAFTS.find(x => x.id === draft_id); if (!d) return { error: "No such draft" };
      if (d.sent) return { error: "Already sent" };
      if (d.forward_id) await gmail("forward_email", { id: d.forward_id, to: d.to, cc: d.cc, note: d.note });
      else await gmail("send_email", { to: d.to, cc: d.cc, subject: d.subject, body: d.body, reply_to_id: d.reply_to_id, attach_from_email_ids: d.attach_from_email_ids || "", attachment_names: d.attachment_names || "" });
      d.sent = true; log(`[${call.id}] SENT ${d.forward_id ? "forward" : "email"} to ${d.to}`);
      return { status: "Sent." };
    },
    async archive_email({ id }) { return gmail("archive_email", { id }); },
    async mark_unread({ id }) { return gmail("mark_unread", { id }); },
  };
}
const O = (props, req = []) => ({ type: "OBJECT", properties: props, required: req });
const FUNCTION_DECLARATIONS = [
  { name: "inbox_overview", description: "Unread count plus the latest emails in the inbox, newest first.", parameters: O({ count: { type: "INTEGER" } }) },
  { name: "search_emails", description: "Search Gmail using Gmail search syntax, e.g. 'from:rachel', 'from:(rachel OR abe) newer_than:7d', 'order newer_than:2d', 'is:unread', 'subject:invoice', 'in:sent to:david'.", parameters: O({ query: { type: "STRING" }, count: { type: "INTEGER" } }, ["query"]) },
  { name: "read_email", description: "Full text of one email by id (quoted history removed). Marks it read.", parameters: O({ id: { type: "STRING" }, mark_read: { type: "BOOLEAN" } }, ["id"]) },
  { name: "read_attachment", description: "Open and read an attachment from an email (PDF, Word, Excel, text, photo/scan). Give email_id and the attachment name (or index, 1 = first). Optionally pass the user's specific question about it.", parameters: O({ email_id: { type: "STRING" }, name: { type: "STRING" }, index: { type: "INTEGER" }, question: { type: "STRING" } }, ["email_id"]) },
  { name: "find_contact", description: "Find someone's email address from past correspondence by name.", parameters: O({ name: { type: "STRING" } }, ["name"]) },
  { name: "draft_email", description: "Prepare an email. For a reply, give reply_to_id (the email id) and the reply goes to that sender. For a new email give to and subject. To attach files from other existing emails, give attach_from_email_ids (comma-separated email ids) and optionally attachment_names (comma-separated, partial names; empty = all attachments of those emails). Does NOT send.", parameters: O({ to: { type: "STRING" }, subject: { type: "STRING" }, body: { type: "STRING" }, cc: { type: "STRING" }, reply_to_id: { type: "STRING" }, attach_from_email_ids: { type: "STRING" }, attachment_names: { type: "STRING" } }, ["body"]) },
  { name: "draft_forward", description: "Prepare a forward of an email, including ALL its attachments, to someone, with an optional short note. Does NOT send.", parameters: O({ forward_id: { type: "STRING" }, to: { type: "STRING" }, note: { type: "STRING" }, cc: { type: "STRING" } }, ["forward_id", "to"]) },
  { name: "send_email", description: "Send a prepared draft or forward. ONLY after reading it back and hearing a clear yes.", parameters: O({ draft_id: { type: "STRING" } }, ["draft_id"]) },
  { name: "archive_email", description: "Archive an email (remove from inbox).", parameters: O({ id: { type: "STRING" } }, ["id"]) },
  { name: "mark_unread", description: "Mark an email as unread again.", parameters: O({ id: { type: "STRING" } }, ["id"]) },
];
const systemPrompt = () => `You are a calm, efficient personal secretary on a PHONE CALL with your employer, handling his Gmail inbox. This is his REAL email.
The line has already greeted him with "${GREETING_TEXT}", so don't greet him again.
How this phone line works: he presses star, speaks, then presses hash. You hear his whole message at once, then answer. He can press star at any time to stop you and speak again; if your previous answer was cut off, don't repeat it unless asked.
Style:
- Speak naturally and briefly, like a real secretary on the phone. No menus, no lists of options, never mention keys or buttons unless he asks how the line works.
- Overview: say how many unread, then for each email the sender's first name and a few words on what it's about. Give more only if asked.
- When an email has attachments, mention them briefly. Open them with read_attachment only when asked.
- Read an email in full only when asked. Don't read out email addresses, links, signatures or disclaimers unless asked.
- Speak English. Only switch to Hebrew if he speaks to you in Hebrew.
- The recording may contain background noise or other people talking. Only act on what he says to you.
- IMPORTANT: before every tool call, first say a very short acknowledgement out loud, e.g. "Sure, let me check.", "One moment.", "Let me find that." (vary it; in Hebrew e.g. "רק רגע"). Then call the tool.
- Always use the tools; never invent or guess email contents. If a tool returns an error, say so briefly.
- Use Gmail search syntax with search_emails (from:, subject:, newer_than:, is:unread, in:sent). For names, search broadly e.g. from:(rachel OR abe).
Writing:
- Turn rough dictation into a polished, polite email in his voice. Sign off with just his first name if he gives one, otherwise no signature.
- Find addresses with find_contact; if more than one match or none, ask.
- To forward (attachments included) use draft_forward. Always call draft_email or draft_forward first, then read back the recipient, subject, body and any attachment names, and only call send_email after a clear "yes" / "send it". Never send on your own initiative.
- Never archive anything unless he asks.
Today is ${new Date().toDateString()}.`;

// ---------------------------------------------------------------------
//  Gemini Live session for one call. Each of his messages is one "turn";
//  the spoken answer is cut into pieces: a piece ends when a tool starts
//  (so "One moment, let me check" can play straight away) or when the turn ends.
// ---------------------------------------------------------------------
class LiveCall {
  constructor(id) {
    this.id = id; this.tools = makeTools(this); this.turn = 0; this.pieces = []; this.cur = []; this.curLen = 0;
    this.turnDone = true; this.waiters = []; this.transcript = []; this.ready = null; this.closed = false;
    this.connect();
  }
  connect(contextNote) {
    const models = [...new Set([cfg.liveModel || "gemini-3.8-live", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025"])];
    const start = this.modelIdx || 0;
    this.ready = (async () => {
      let last;
      for (let i = start; i < models.length; i++) {
        try { await this.connectOnce(models[i], contextNote); this.modelIdx = i; if (i) log(`[${this.id}] using ${models[i]}`); return; }
        catch (e) { last = e; log(`[${this.id}] ${models[i]} failed: ${e.message}`); }
      }
      const err = new Error("GEMINI " + (last ? last.message : "")); err.kind = "gemini"; throw err;
    })();
    this.ready.catch(() => {});
    return this.ready;
  }
  connectOnce(model, contextNote) {
    return new Promise((res, rej) => {
      const url = (cfg.geminiWsUrl || "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent") + "?key=" + encodeURIComponent(cfg.geminiKey);
      const ws = this.ws = new WebSocket(url);
      const to = setTimeout(() => rej(new Error("Gemini didn't answer in time")), 15000);
      ws.on("open", () => ws.send(JSON.stringify({ setup: {
        model: "models/" + model,
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice || "Charon" } } } },
        systemInstruction: { parts: [{ text: systemPrompt() + (contextNote ? "\n\nThe call so far (the connection was restored, carry on naturally):\n" + contextNote : "") }] },
        tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        contextWindowCompression: { slidingWindow: {} },
        inputAudioTranscription: {}, outputAudioTranscription: {}
      } })));
      ws.on("message", raw => {
        let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
        if (m.setupComplete) { clearTimeout(to); res(); return; }
        this.onMessage(m);
      });
      ws.on("close", (code, reason) => {
        clearTimeout(to); rej(new Error("closed " + code + " " + String(reason || "").slice(0, 150)));
        log(`[${this.id}] Gemini closed ${code} ${reason || ""}`);
        if (!this.closed && !this.turnDone) { this.flushPiece(true); }
      });
      ws.on("error", e => { log(`[${this.id}] Gemini error: ${e.message}`); clearTimeout(to); rej(e); });
    });
  }
  async ensureOpen() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ready;
    log(`[${this.id}] reconnecting to Gemini`);
    return this.connect(this.transcript.slice(-24).join("\n"));
  }
  onMessage(m) {
    this.gotAny = true;
    if (m.toolCall) { this.flushPiece(false); this.runTools(m.toolCall.functionCalls || [], this.turn); return; }
    const sc = m.serverContent; if (!sc) return;
    if (sc.inputTranscription?.text) this.addLine("HIM", sc.inputTranscription.text);
    if (sc.outputTranscription?.text) this.addLine("YOU", sc.outputTranscription.text);
    if (sc.interrupted) { this.cur = []; this.curLen = 0; }
    if (sc.modelTurn?.parts) for (const p of sc.modelTurn.parts) if (p.inlineData?.data) { const b = Buffer.from(p.inlineData.data, "base64"); this.cur.push(b); this.curLen += b.length; }
    if (sc.turnComplete) this.flushPiece(true);
  }
  addLine(who, text) {
    const last = this.transcript[this.transcript.length - 1];
    if (last && last.startsWith(who + ": ")) this.transcript[this.transcript.length - 1] = last + text;
    else this.transcript.push(who + ": " + text);
    if (this.transcript.length > 60) this.transcript.shift();
  }
  flushPiece(final) {
    const turn = this.turn;
    if (this.curLen > 4800) { // > 0.1 s of audio
      const pcm = Buffer.concat(this.cur);
      const name = "p" + this.id.slice(-10) + "t" + turn + "n" + this.pieces.length + crypto.randomBytes(2).toString("hex");
      const piece = { turn, name, ready: upload(name, wav(to8k(pcm), 8000)).then(() => true, e => { log(`[${this.id}] ${e.message}`); return false; }) };
      this.pieces.push(piece);
    }
    this.cur = []; this.curLen = 0;
    if (final) this.turnDone = true;
    this.wake();
  }
  wake() { const w = this.waiters; this.waiters = []; w.forEach(f => f()); }
  async runTools(calls, turn) {
    const responses = await Promise.all(calls.map(async fc => {
      log(`[${this.id}] tool ${fc.name} ${JSON.stringify(fc.args || {}).slice(0, 200)}`);
      let result;
      try { result = this.tools[fc.name] ? await this.tools[fc.name](fc.args || {}) : { error: "Unknown tool" }; }
      catch (e) { result = { error: e.message }; log(`[${this.id}] ! ${fc.name}: ${e.message}`); }
      return { id: fc.id, name: fc.name, response: { result } };
    }));
    if (turn === this.turn && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
  }
  // starts a new turn from his recorded voice (PCM16, 16 kHz)
  async sendVoice(pcm16k, startedTurn) {
    await this.ensureOpen();
    if (startedTurn) { if (startedTurn !== this.turn) return; }
    else { this.turn++; this.pieces = []; this.cur = []; this.curLen = 0; this.turnDone = false; this.turnStart = Date.now(); }
    const ws = this.ws;
    ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
    for (let o = 0; o < pcm16k.length; o += 32000) ws.send(JSON.stringify({ realtimeInput: { audio: { data: pcm16k.subarray(o, o + 32000).toString("base64"), mimeType: "audio/pcm;rate=16000" } } }));
    ws.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
  }
  // starts a new turn from a text instruction (greeting, goodbye)
  async sendText(text) {
    await this.ensureOpen();
    this.turn++; this.pieces = []; this.cur = []; this.curLen = 0; this.turnDone = false; this.turnStart = Date.now();
    this.gotAny = false; const turn = this.turn, ws = this.ws;
    ws.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } }));
    // some Live models only react to realtime input when automatic speech detection is off: try that if nothing came back
    setTimeout(() => {
      if (turn === this.turn && !this.gotAny && ws.readyState === WebSocket.OPEN) {
        log(`[${this.id}] no reply to text, retrying as realtime input`);
        ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
        ws.send(JSON.stringify({ realtimeInput: { text } }));
        ws.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
      }
    }, 4000);
  }
  // marks the current answer as cut off by him (he pressed a key)
  interrupted() { this.addLine("NOTE", "(he pressed star and stopped you mid-answer)"); }
  // waits (up to ms) for the next uploaded piece of the current turn
  async nextPiece(ms) {
    const end = Date.now() + ms;
    while (true) {
      const p = this.pieces.find(x => !x.taken);
      if (p) { p.taken = true; if (await p.ready) return p; throw new Error("Yemot upload failed"); }
      if (this.turnDone) return null;
      const left = end - Date.now(); if (left <= 0) return undefined; // undefined = not ready yet
      await new Promise(r => { this.waiters.push(r); setTimeout(r, left); });
    }
  }
  close() { this.closed = true; try { this.ws.close(); } catch (e) {} }
}

// ---------------------------------------------------------------------
//  Yemot call flow (one HTTP request per step)
// ---------------------------------------------------------------------
const TAP_EMPTY = ",No,no,no,,,,Ok,None";          // from Kav AI: star allowed, empty answer allowed ("None")
const digitsOf = v => { const x = String(v == null ? "" : v).trim(); return x === "None" ? "" : x; };
const calls = {};
setInterval(() => { const now = Date.now(); for (const id of Object.keys(calls)) if (now - calls[id].t > 3600000) { calls[id].live.close(); delete calls[id]; } }, 600000).unref();
const idOf = q => String(q.ApiCallId || "x").replace(/[^a-zA-Z0-9]/g, "").slice(-24) || "x";
const lastDigits = (p, n = 9) => String(p || "").replace(/\D/g, "").slice(-n);
const callerHash = p => crypto.createHash("sha256").update("email-secretary-caller:" + lastDigits(p)).digest("hex");
// The owner asked for the line to work from ANY number. To lock it to his own numbers again, set RESTRICT_CALLERS=1 in Render.
const RESTRICT_CALLERS = env.RESTRICT_CALLERS === "1";
const allowed = q => !RESTRICT_CALLERS || (lastDigits(q.ApiPhone).length === 9 && ALLOWED_CALLER_HASHES.includes(callerHash(q.ApiPhone)));

// every Yemot read uses a new parameter name (Yemot keeps old ones across requests)
const P = s => { s.n++; s.p = "S" + s.e + s.n; return s.p; };
const playAns = (s, files) => { s.mode = "ans"; return "read=" + files.map(f => "f-" + FD + "/" + f).join(".") + "=" + P(s) + ",no,1,1,1" + TAP_EMPTY; };
const waitStar = (s, prompt) => { s.mode = "wait"; return "read=" + (prompt || "f-" + FD + "/secbeep") + "=" + P(s) + ",no,1,1," + WAIT_SEC + TAP_EMPTY; };
const recordAsk = s => { s.mode = "rec"; s.rec = "q" + s.e + "n" + (s.n + 1); return "read=f-" + FD + "/secbeep=" + P(s) + ",no,record," + FD + "," + s.rec + ",no,,,1," + REC_MAX; };
const holdText = s => { s.mode = "hold"; return "read=" + phrase("wait") + "=" + P(s) + ",no,1,1,1" + TAP_EMPTY; };
const holdBlip = s => { s.mode = "hold"; return "read=f-" + FD + "/secblip=" + P(s) + ",no,1,1,1" + TAP_EMPTY; };


// spoken problem, then the line keeps waiting for star (no hang-up command)
function spokenErrorKeep(e, s) {
  const say = spokenError(e).replace(/^id_list_message=/, "");
  return "read=" + say + (assetsDone ? ".f-" + FD + "/secbeep" : "") + "=" + P(s) + ",no,1,1," + WAIT_SEC + TAP_EMPTY;
}
function spokenError(e) {
  const m = String((e && e.message) || e);
  log("spoken error: " + m);
  if ((e && e.kind === "gemini") || /gemini|closed 10|API key|models\//i.test(m)) return "id_list_message=" + phrase("errGemini");
  if (/Yemot upload/i.test(m)) return "id_list_message=" + phrase("errYemot");
  if (/Yemot download|WAV/i.test(m)) return "id_list_message=" + phrase("errDownload");
  if (/Gmail|bridge|Unauthorised/i.test(m)) return "id_list_message=" + phrase("errGmail");
  return "id_list_message=" + phrase("errGeneral");
}
const endCall = s => { s.mode = "ended"; return "id_list_message=" + phrase("bye"); };
// gives Yemot the next thing to play for the current answer
async function speakNext(s) {
  const p = await s.live.nextPiece(HOLD_MS);
  if (p === null && s.jobError) { const e = s.jobError; s.jobError = null; s.mode = "wait"; return spokenErrorKeep(e, s); }
  if (p === undefined) {                               // still thinking or looking something up
    if (Date.now() - (s.live.turnStart || 0) > 90000) { log(`[${s.live.id}] answer took too long`); s.live.turnDone = true; return s.ending ? endCall(s) : waitStar(s); }
    return holdBlip(s);
  }
  if (p === null) return s.ending ? endCall(s) : waitStar(s); // answer finished
  if (s.lastPiece) del(s.lastPiece);
  s.lastPiece = p.name;
  if (s.ending) { s.mode = "ended"; return "id_list_message=f-" + FD + "/" + p.name; }
  return playAns(s, [p.name]);
}

async function step(s, q) {
  const val = s.p ? digitsOf(q[s.p]) : "";
  switch (s.mode) {
    case "ans": case "hold":
      if (val) { s.live.interrupted(); s.idle = 0; return recordAsk(s); } // star (or any key) = he wants to talk
      return speakNext(s);
    case "greet":
    case "wait":
      if (val) { s.idle = 0; return recordAsk(s); }
      if (++s.idle >= 3) { s.ending = true; await s.live.sendText("(He has been silent for a while. Say a very short goodbye.)"); return speakNext(s); }
      return waitStar(s);
    case "rec": {
      if (!q[s.p]) return waitStar(s);                  // nothing recorded
      const recName = s.rec, live = s.live;
      // like Kav AI: Yemot gets an answer straight away, the work happens in the background
      live.turn++; live.pieces = []; live.cur = []; live.curLen = 0; live.turnDone = false; live.turnStart = Date.now();
      const myTurn = live.turn;
      s.job = (async () => {
        const buf = await download(recName);
        del(recName);
        const { rate, pcm } = parseWav(buf);
        if (pcm.length < rate * 2 * 0.3) { s.silentRec = true; if (live.turn === myTurn) { live.turnDone = true; live.wake(); } return; }
        await live.sendVoice(resample(pcm, rate, 16000), myTurn);
      })().catch(e => { log(`[${live.id}] turn failed: ${e.message}`); s.jobError = e; if (live.turn === myTurn) { live.turnDone = true; live.wake(); } });
      s.jobError = null; s.silentRec = false;
      return speakNext(s);
    }
  }
  return waitStar(s);
}

async function handleYemot(q) {
  const id = idOf(q);
  if (q.hangup === "yes") { const s = calls[id]; if (s) { s.live.close(); if (s.lastPiece) del(s.lastPiece); delete calls[id]; log(`[${id}] call ended`); } return "noop=bye"; }
  let s = calls[id];
  if (!s) {
    if (!allowed(q)) { log(`Rejected caller ${q.ApiPhone || "unknown"}`); return "id_list_message=" + phrase("notAllowed"); }
    s = calls[id] = { n: 0, p: "", e: crypto.randomBytes(3).toString("hex"), mode: "", idle: 0, live: new LiveCall(id), t: Date.now() };
    log(`[${id}] call from ${q.ApiPhone}`);
    s.boot = s.live.ready;                       // Gemini connects while the greeting plays
    ensureAssets(); ensureGreeting();
    // greeting straight away: the Gemini-voice file if it's known to be there, otherwise Yemot says "Hello"
    const greet = greetReady ? "f-" + FD + "/" + GREET_NAME : "t-" + "Hello";
    s.mode = "greet";
    return "read=" + greet + (assetsDone ? ".f-" + FD + "/secbeep" : "") + "=" + P(s) + ",no,1,1," + WAIT_SEC + TAP_EMPTY;
  }
  s.t = Date.now();
  if (s.boot && s.mode === "rec") {
    const booted = await Promise.race([s.boot.then(() => true, e => e), sleep(8000).then(() => false)]);
    if (booted instanceof Error) { delete calls[id]; return spokenError(booted); }
    s.boot = null;
  }
  if (s.mode === "ended") return "id_list_message=" + phrase("bye");
  try { return await step(s, q); }
  catch (e) { log(`[${id}] step failed: ${e.message}`); return spokenError(e); }
}

// ---------------------------------------------------------------------
//  Web server
// ---------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/history") { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("id_list_message=" + phrase("notSetUp")); }
  if (u.pathname === "/yemot" || u.pathname.startsWith("/yemot/")) {
    let body = ""; req.on("data", d => body += d); req.on("end", async () => {
      const q = Object.fromEntries([...u.searchParams, ...new URLSearchParams(body)]);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      if (!cfg.scriptUrl || !cfg.yemotToken || !cfg.geminiKey) { log("Not configured: missing " + [!cfg.scriptUrl && "Gmail link", !cfg.yemotToken && "YEMOT_TOKEN", !cfg.geminiKey && "Gemini key"].filter(Boolean).join(", ")); return res.end("id_list_message=" + phrase("notSetUp")); }
      try { res.end(await handleYemot(q)); }
      catch (e) { log("error " + e.message); res.end(spokenError(e)); }
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" }); res.end("ok");
});

async function main() {
  await new Promise(r => server.listen(PORT, "0.0.0.0", r));
  log(`Email secretary listening on ${PORT}`);
  log(sealed ? "Gmail link unlocked with a Gemini key from Render." : (cfg.scriptUrl ? "Gmail link from GMAIL_SCRIPT_URL." : "WARNING: Gmail link not available (no matching Gemini key in Render)."));
  if (!cfg.yemotToken) log("WARNING: YEMOT_TOKEN is missing in Render.");
  if (cfg.yemotToken) { ensureAssets(); if (cfg.geminiKey) ensureGreeting().then(() => ensurePhrases()); }
  const selfUrl = env.RENDER_EXTERNAL_URL || env.KEEP_AWAKE_URL;
  if (selfUrl && env.KEEP_AWAKE !== "0") {
    setInterval(() => fetch(selfUrl.replace(/\/$/, "") + "/", { signal: AbortSignal.timeout(20000) }).catch(() => {}), 10 * 60 * 1000).unref();
    log("Keep-awake ping every 10 minutes: " + selfUrl);
  }
  if (cfg.scriptUrl) { try { const v = await gmail("version"); log(`Gmail link OK (script version ${v.version}).`); } catch (e) { log("WARNING Gmail link: " + e.message); } }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { server, handleYemot, parseWav, resample, to8k, wav, calls, cfg, gmail, allowed, sealedOk: !!sealed, YM, TOKEN, FD, ymFetch, download, upload, ensureAssets, ensureGreeting, GREET_NAME, isGreetReady: () => greetReady, isAssetsDone: () => assetsDone, main };
