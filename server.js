// TEMPORARY DIAGNOSTIC: extension 5 says, in Hebrew, which parts of the email secretary work.
// The full email secretary is in secretary-full.js (switch back by making server.js load it).
const http = require("http");
const { WebSocket } = require("ws");
const S = require("./secretary-full.js");
const PORT = Number(process.env.PORT) || 10000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sp = t => String(t).replace(/[.\-"'&|,=]/g, " ").replace(/\s+/g, " ").trim();
const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

async function checkGemini() {
  const models = [S.cfg.liveModel || "gemini-3.8-live", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025"];
  let last = "";
  for (const m of models) {
    const r = await new Promise(res => {
      const ws = new WebSocket((S.cfg.geminiWsUrl || "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent") + "?key=" + encodeURIComponent(S.cfg.geminiKey || ""));
      const t = setTimeout(() => { try { ws.close(); } catch (e) {} res({ ok: false, why: "timeout" }); }, 4000);
      ws.on("open", () => ws.send(JSON.stringify({ setup: { model: "models/" + m, generationConfig: { responseModalities: ["AUDIO"] } } })));
      ws.on("message", raw => { try { if (JSON.parse(raw.toString()).setupComplete) { clearTimeout(t); ws.close(); res({ ok: true }); } } catch (e) {} });
      ws.on("close", (c, why) => { clearTimeout(t); res({ ok: false, why: c + " " + String(why || "") }); });
      ws.on("error", e => { clearTimeout(t); res({ ok: false, why: e.message }); });
    });
    if (r.ok) return { ok: true, model: m };
    last = r.why; log("Gemini " + m + " refused: " + r.why);
  }
  return { ok: false, why: last };
}
async function report(q) {
  const parts = [];
  const digits = String(q.ApiPhone || "").replace(/\D/g, "");
  parts.push(digits ? "השיחה התקבלה מהמספר " + digits.split("").join(" ") : "לא התקבל מספר מזהה");
  const [gm, ym, ge] = await Promise.all([
    !S.cfg.scriptUrl ? Promise.resolve("הקישור לג׳ימייל לא נפתח") :
      within(S.gmail("version"), 5000).then(v => "ג׳ימייל מחובר", e => (/Unauthor/i.test(e.message) ? "ג׳ימייל דחה את הסיסמה" : "ג׳ימייל לא עונה") + (log("Gmail: " + e.message), "")),
    !S.TOKEN ? Promise.resolve("חסרה סיסמת ימות") :
      within(S.ymFetch(S.YM + "GetIVR2Dir?token=" + encodeURIComponent(S.TOKEN) + "&path=" + encodeURIComponent("ivr2:" + S.FD), {}, 5000).then(r => r.json()), 5500)
        .then(j => j.responseStatus === "OK" ? "ימות מחובר" : (log("Yemot: " + JSON.stringify(j).slice(0, 150)), "ימות דחה את הסיסמה או שהשלוחה " + S.FD + " לא קיימת"), e => (log("Yemot: " + e.message), "ימות לא עונה")),
    !S.cfg.geminiKey ? Promise.resolve({ ok: false, why: "no key" }) : checkGemini()
  ]);
  parts.push(gm, ym);
  parts.push(ge.ok ? "ג׳מיני מחובר" + (ge.model !== (S.cfg.liveModel || "gemini-3.8-live") ? " עם מודל גיבוי" : "") :
    "ג׳מיני לא מחובר" + (/key|API_KEY|permission|403/i.test(ge.why) ? " בעיה במפתח" : /not found|model/i.test(ge.why) ? " המודל לא נמצא" : /quota|429|exhaust/i.test(ge.why) ? " נגמרה המכסה" : ""));
  log("Diagnostic for " + (q.ApiPhone || "?") + ": " + parts.join(" | ") + (ge.why ? " | gemini: " + ge.why : ""));
  return "id_list_message=" + parts.map(x => "t-" + sp(x)).join(".");
}

http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let body = ""; req.on("data", d => body += d);
  req.on("end", async () => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    if (u.pathname === "/yemot" || u.pathname.startsWith("/yemot/")) {
      const q = Object.fromEntries([...u.searchParams, ...new URLSearchParams(body)]);
      log("Yemot request", JSON.stringify(q));
      if (q.hangup === "yes") return res.end("noop=bye");
      try { return res.end(await within(report(q), 8000)); }
      catch (e) { log("diagnostic failed: " + e.message); return res.end("id_list_message=t-" + sp("הבדיקה לא הסתיימה בזמן")); }
    }
    res.end("ok");
  });
}).listen(PORT, "0.0.0.0", () => log("Diagnostic server listening on " + PORT + " | Gmail link unlocked: " + S.sealedOk));
