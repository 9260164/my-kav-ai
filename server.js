// TEMPORARY TEST: extension 5 just says a greeting and hangs up.
// The full email secretary is saved in secretary-full.js (switch back by renaming it to server.js).
const http = require("http");
const PORT = Number(process.env.PORT) || 10000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let body = "";
  req.on("data", d => body += d);
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    if (u.pathname === "/yemot" || u.pathname.startsWith("/yemot/")) {
      const q = Object.fromEntries([...u.searchParams, ...new URLSearchParams(body)]);
      log("Yemot request", req.method, u.pathname, JSON.stringify(q));
      if (q.hangup === "yes") return res.end("noop=bye");
      return res.end("id_list_message=t-שלום זו בדיקה של השלוחה החדשה");
    }
    res.end("ok");
  });
}).listen(PORT, "0.0.0.0", () => log("Test server listening on " + PORT));
