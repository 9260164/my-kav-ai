// TEMPORARY TEST MENU on extension 5 (Hebrew, in the same form Kav AI used).
// Each key tests one building block of the email secretary. The secretary itself is secretary.js.
const http = require("http");
const S = require("./secretary.js");
const PORT = Number(process.env.PORT) || 10000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const FD = S.FD;
const TAP = ",No,no,no,,,,Ok,None";
const calls = {};
const MENU = "t-תפריט בדיקה 1 ברכה בקול של גמיני 2 צפצוף 3 הקלטה 4 המזכירה המלאה"; // no dots: a dot separates Yemot messages
const menu = (c, pre) => { c.n++; c.p = "T" + c.e + c.n; c.mode = "menu"; return "read=" + (pre ? pre + "." : "") + MENU + "=" + c.p + ",no,1,1,7" + TAP; };

async function handle(q) {
  const id = String(q.ApiCallId || "x");
  if (q.hangup === "yes") { delete calls[id]; return "noop=bye"; }
  let c = calls[id];
  if (!c) { c = calls[id] = { n: 0, e: Math.random().toString(16).slice(2, 8) }; S.ensureAssets(); S.ensureGreeting(); return menu(c); }
  if (c.mode === "full") return S.handleYemot(q);
  const v = String(q[c.p] || "").replace("None", "");
  log("test step", c.mode, "value", JSON.stringify(q[c.p]));
  if (c.mode === "menu") {
    if (v === "1") return S.isGreetReady() ? menu(c, "f-" + FD + "/" + S.GREET_NAME) : menu(c, "t-הברכה עוד לא הוקלטה");
    if (v === "2") return S.isAssetsDone() ? menu(c, "f-" + FD + "/secbeep") : menu(c, "t-הצפצוף עוד לא הועלה");
    if (v === "3") { c.n++; c.p = "T" + c.e + c.n; c.mode = "rec"; c.rec = "t" + c.e + "r" + c.n; return "read=t-דבר אחרי הצליל ובסיום הקש סולמית=" + c.p + ",no,record," + FD + "," + c.rec + ",no,,,1,30"; }
    if (v === "4") { c.mode = "full"; return S.handleYemot(q); }
    return menu(c, v ? "t-מקש לא מוכר" : "");
  }
  if (c.mode === "rec") {
    if (!q[c.p]) return menu(c, "t-לא התקבלה הקלטה");
    try { const { rate, pcm } = S.parseWav(await S.download(c.rec)); return menu(c, "t-ההקלטה התקבלה באורך " + Math.round(pcm.length / 2 / rate) + " שניות"); }
    catch (e) { log("download failed: " + e.message); return menu(c, "t-ההורדה של ההקלטה נכשלה"); }
  }
  return menu(c);
}
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let body = ""; req.on("data", d => body += d);
  req.on("end", async () => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    if (u.pathname === "/yemot" || u.pathname.startsWith("/yemot/")) {
      const q = Object.fromEntries([...u.searchParams, ...new URLSearchParams(body)]);
      log("Yemot request", JSON.stringify(q));
      try { const out = await handle(q); log("reply:", out.slice(0, 200)); return res.end(out); }
      catch (e) { log("failed: " + e.stack); return res.end("id_list_message=t-הייתה תקלה בבדיקה"); }
    }
    res.end("ok");
  });
}).listen(PORT, "0.0.0.0", () => { log("Test menu listening on " + PORT); S.ensureAssets(); S.ensureGreeting(); });
