// stub gateway:任何方法/路徑都回 200(含 /health),代替真的 MCPJungle,讓 local-test 只驗「邊緣這一層」。
import http from "node:http";

const PORT = Number(process.argv[2] ?? 18173);

http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ stub: "gateway", method: req.method, url: req.url, authorization: req.headers.authorization ?? null }));
  });
}).listen(PORT, "0.0.0.0", () => {  // 容器內綁 0.0.0.0,其他容器才連得到(只存在於測試 network 內)
  console.log(`stub-gateway listening on http://127.0.0.1:${PORT}`);
});
