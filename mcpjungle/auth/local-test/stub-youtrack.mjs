// stub YouTrack:只實作 mcp-auth 用到的兩個官方端點,權杖→帳號/群組寫死在本檔,僅供 local-test.sh 用。
//   GET /api/users/me?fields=…   → 權杖對到人:{"id","login"};否則 401
//   GET /api/groups?fields=name,users(login) → 全部群組 + 成員名冊(含「沒有對到任何群組」的雜項群組)
import http from "node:http";
import { readFileSync } from "node:fs";

const PORT = Number(process.argv[2] ?? 18171);

const USERS = JSON.parse(readFileSync(new URL("./stub-users.json", import.meta.url), "utf8"));
// { token, login, groups: [...] }
const GROUP_NAMES = [
  "AI-Dispatchers", "AI-Designers", "AI-Planners", "AI-Auditors", "AI-Frontend-Implementers",
  "AI-Testers", "AI-Reviewers", "AI-Release-Managers", "AI-Ops", "AI-Backend-Implementers",
  "AI-Database-Gatekeepers", "AI-Docs-Upkeep", "ELF Workflow Sandbox Team", "CORE Team",
  "注冊用戶", "所有用户",
];

function bearer(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
  return m ? m[1].trim() : null;
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const token = bearer(req);
  const user = USERS.find((u) => u.token === token) ?? null;

  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === "/api/users/me") {
    if (!user) return send(401, { error: "unauthorized" });
    return send(200, { id: "1-1", login: user.login });
  }
  if (url.pathname === "/api/groups") {
    if (!user) return send(401, { error: "unauthorized" });
    const groups = GROUP_NAMES.map((name) => ({
      name,
      users: USERS.filter((u) => u.groups.includes(name)).map((u) => ({ login: u.login })),
    }));
    return send(200, groups);
  }
  return send(404, { error: `stub-youtrack:不認得 ${url.pathname}` });
}).listen(PORT, "0.0.0.0", () => {   // 容器內綁 0.0.0.0,其他容器才連得到(只存在於測試 network 內)
  console.log(`stub-youtrack listening on http://127.0.0.1:${PORT}`);
});
