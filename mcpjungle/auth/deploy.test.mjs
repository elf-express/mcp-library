// deploy.sh 煙霧測試:只驗「不用 docker / nginx 也能判斷」的部分 —
//   參數解析(拼錯擋下、--dry-run 任意位置)、值檢查(&、分號、$、Tab)、
//   渲染到暫存檔失敗不動正式檔、lockdown 指令格式(conntrack --ctorigdstport、插入順序)、
//   跨機前置檢查(BIND_IP 必設)、輸出不洩 YOUTRACK_BASE_URL / MCP_BACKEND_TOKEN 的值。
// 真正的 compose / nginx -t 流程由 local-test.sh 與部署時的 --dry-run 驗證。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEPLOY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "deploy.sh");
const REPO_ROOT = path.resolve(path.dirname(DEPLOY), "..", "..");

// nginx 動作的一組合法必填值(檔案路徑指向不存在的憑證也行 — 這裡只驗渲染前的檢查)
const VALID_NGINX_ENV = {
  SERVER_NAME: "m.example.com",
  TLS_CERT: "/etc/nginx/certs/m.crt",
  TLS_CERT_KEY: "/etc/nginx/certs/m.key",
  GATEWAY_UPSTREAM: "127.0.0.1:18800",
  AUTH_UPSTREAM: "127.0.0.1:18810",
};

// 執行 deploy.sh:乾淨環境(不繼承外層變數,避免測試互相污染);PATH 保留。
function runDeploy(args, envOverrides = {}) {
  return spawnSync("bash", [DEPLOY, ...args], {
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, ...envOverrides },
  });
}

// 種一個「既有設定檔」在暫存目錄(驗證「失敗不動正式檔」用:舊版直接渲染導向正式檔會把它清成 0 位元組)。
function seededTarget() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auth-deploy-test-"));
  const target = path.join(dir, "mcp-auth.conf");
  const content = "# 既有設定(模擬接手前的檔案)\nserver { }\n";
  fs.writeFileSync(target, content);
  return { dir, target, content };
}

function tempLitter(dir, target) { // 同目錄裡的 .tmp.* 暫存殘骸
  const prefix = `${path.basename(target)}.tmp.`;
  return fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
}

const hasNginx = () => spawnSync("bash", ["-c", "command -v nginx"], { encoding: "utf8" }).status === 0;

// --- 參數解析 ---------------------------------------------------------------

test("參數:不認得的參數(拼錯的 --dryrun)→ 報錯結束,不會真的安裝並 reload", () => {
  const r = runDeploy(["nginx", "--dryrun"], VALID_NGINX_ENV); // 值都給了:唯一失敗點是參數
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /不認得的參數:--dryrun/);
});

test("參數:兩個動作 → 報錯;沒有動作 → 報錯", () => {
  assert.match(runDeploy(["nginx", "all"], VALID_NGINX_ENV).stderr, /多餘的動作參數/);
  assert.equal(runDeploy([], VALID_NGINX_ENV).status, 2);
});

test("參數:--dry-run 放任何位置都認得(動作前、動作後都一樣)", () => {
  assert.equal(runDeploy(["--dry-run", "nginx"], VALID_NGINX_ENV).status, 0);
  const r = runDeploy(["nginx", "--dry-run"], VALID_NGINX_ENV);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /dry-run/);
});

// --- 渲染安全:失敗絕不動正式檔 ----------------------------------------------

test("渲染安全:缺必填值 → 暫存檔失敗,既有設定檔原封不動、不留暫存殘骸", () => {
  const { dir, target, content } = seededTarget();
  try {
    const env = { ...VALID_NGINX_ENV, NGINX_CONF_TARGET: target };
    delete env.SERVER_NAME; // 少一個必填
    const r = runDeploy(["nginx"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /SERVER_NAME 未設定/);
    assert.equal(fs.readFileSync(target, "utf8"), content); // 正式檔沒被清成 0 位元組
    assert.equal(tempLitter(dir, target).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("值檢查:&、分號、$、Tab 都要擋(bash 5.2+ 的 & 代換風險 / nginx 指令與變數注入)", () => {
  for (const bad of ["a&b", "a;b", "a$b", "a\tb"]) {
    const r = runDeploy(["nginx", "--dry-run"], { ...VALID_NGINX_ENV, SERVER_NAME: bad });
    assert.notEqual(r.status, 0, JSON.stringify(bad));
    assert.match(r.stderr, /錯誤:/);
  }
});

test("安裝安全:值都合法 → 渲染成功但機器上沒有 nginx 指令 → 不安裝、既有設定檔原封不動", { skip: hasNginx() ? "本機裝了 nginx,此路徑測不到(dry-run 與實機驗)" : false }, () => {
  const { dir, target, content } = seededTarget();
  try {
    const r = runDeploy(["nginx"], { ...VALID_NGINX_ENV, NGINX_CONF_TARGET: target });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /沒有 nginx 指令/);
    assert.equal(fs.readFileSync(target, "utf8"), content);
    assert.equal(tempLitter(dir, target).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry-run:後端金鑰遮蔽 — MCP_BACKEND_TOKEN 的值不進輸出", () => {
  const probe = "backend-token-probe-4e9d1f";
  const r = runDeploy(["nginx", "--dry-run"], { ...VALID_NGINX_ENV, MCP_BACKEND_TOKEN: probe });
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(probe) && !r.stderr.includes(probe));
  assert.match(r.stdout, /已遮蔽/);
});

// --- lockdown:指令格式與順序(只印不執行) -----------------------------------

test("lockdown:DOCKER-USER 用 conntrack --ctorigdstport(DNAT 之後比對發佈埠);每 port 先印 DROP 再印放行(-I 後插的在上面 → 最終=放行在前、DROP 在後)", () => {
  const r = runDeploy(["lockdown"], { NGINX_HOST_IP: "192.0.2.99", LOCKDOWN_PORTS: "18800 18810" });
  assert.equal(r.status, 0);
  const out = r.stdout;
  assert.ok(!out.includes(" --dport "), "不再用 --dport(DOCKER-USER 在 DNAT 之後,--dport 比對不到發佈埠)");
  const lines = out.split("\n");
  for (const p of ["18800", "18810"]) {
    assert.ok(out.includes(`--ctorigdstport ${p}`), `port ${p}:要有 --ctorigdstport`);
    const drop = lines.findIndex((l) => l.includes(`--ctorigdstport ${p} !`)); // DROP 那條用 ! -s 排除 nginx
    const accept = lines.findIndex((l) => l.includes(`--ctorigdstport ${p} -s`)); // 放行 nginx 主機
    assert.ok(drop >= 0 && accept >= 0, `port ${p}:兩條規則都要有`);
    assert.ok(drop < accept, `port ${p}:DROP 指令印在放行之前(照印出順序執行,放行才會排最上面)`);
  }
  assert.match(out, /--ctstate ESTABLISHED,RELATED -j ACCEPT/); // 官方範例:既有已建立連線的放行(排在 DROP 前)
  // 官方出處:把該行「明確取出」網址(冒號前綴剥掉、括號說明剥掉),再整串相等比對 —
  // 不用子字串包含、也不用未錨點正則去比 URL(CodeQL js/incomplete-url-substring-sanitization)。
  const docLine = lines.find((l) => l.includes("官方依據:"));
  assert.ok(docLine, "要有一行官方依據");
  assert.equal(docLine.slice(docLine.indexOf("官方依據:") + "官方依據:".length).split("(")[0],
    "https://docs.docker.com/engine/network/firewall-iptables/");
  assert.match(out, /只印作法/); // 只印不執行
});

// --- auth-service:跨機前置檢查、不洩值、缺必填仍擋 -------------------------

test("跨機前置檢查:upstream 非 loopback 而未設對應 BIND_IP → 擋下並說明要設哪個變數(dry-run 也擋)", () => {
  const base = { YOUTRACK_BASE_URL: "https://youtrack.example.com" };
  const gw = runDeploy(["auth-service", "--dry-run"], { ...base, GATEWAY_UPSTREAM: "192.0.2.10:18800" });
  assert.notEqual(gw.status, 0);
  assert.match(gw.stderr, /MCPJUNGLE_BIND_IP/);
  // upstream 值:從擋下訊息第一行「明確取出」(前綴剥掉、空白後剥掉),再整串相等比對 —
  // 不拿位址做子字串包含比對(CodeQL URL 子字串規則的同一類問題)。
  const gwLine = gw.stderr.split("\n").find((l) => l.startsWith("錯誤:GATEWAY_UPSTREAM="));
  assert.ok(gwLine, "要有 GATEWAY_UPSTREAM 的跨機擋下訊息");
  assert.equal(gwLine.slice("錯誤:GATEWAY_UPSTREAM=".length).split(" ")[0], "192.0.2.10:18800");

  const auth = runDeploy(["auth-service", "--dry-run"], { ...base, AUTH_UPSTREAM: "192.0.2.20:18810" });
  assert.notEqual(auth.status, 0);
  assert.match(auth.stderr, /MCP_AUTH_BIND_IP/);

  // 設了 BIND_IP → 過;loopback(同機)不設也過
  assert.equal(runDeploy(["auth-service", "--dry-run"], {
    ...base, GATEWAY_UPSTREAM: "192.0.2.10:18800", MCPJUNGLE_BIND_IP: "192.0.2.5",
  }).status, 0);
  assert.equal(runDeploy(["auth-service", "--dry-run"], { ...base, GATEWAY_UPSTREAM: "127.0.0.1:18800" }).status, 0);
});

test("計畫輸出不洩值:YOUTRACK_BASE_URL 只印「已設定」,值不進輸出", () => {
  const probe = "youtrack-probe-host-8f2b.example";
  const r = runDeploy(["auth-service", "--dry-run"], { YOUTRACK_BASE_URL: `https://${probe}` });
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(probe) && !r.stderr.includes(probe));
  assert.match(r.stdout, /YOUTRACK_BASE_URL:已設定/);
});

test("auth-service:缺 YOUTRACK_BASE_URL 仍擋下(fail closed,重跑不改行為)", () => {
  assert.notEqual(runDeploy(["auth-service", "--dry-run"], {}).status, 0);
});

test("all 動作:docker compose 失敗(非零退出)→ 立即停止,不裝 nginx、不 reload", () => {
  // 假 docker:一律 exit 1(模擬 compose up/build 失敗);假 bin 目錄插到 PATH 最前面。
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auth-fakebin-"));
  fs.writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 1\n");
  fs.chmodSync(path.join(binDir, "docker"), 0o755);
  // 假 nginx:被叫到就在自己旁邊留記號(被 -t 或 -s reload 叫到都算「繼續跑 nginx 動作」的鐵證)
  fs.writeFileSync(path.join(binDir, "nginx"), "#!/bin/sh\ntouch \"$0\".called\nexit 0\n");
  fs.chmodSync(path.join(binDir, "nginx"), 0o755);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auth-all-test-"));
  const target = path.join(dir, "mcp-auth.conf"); // 不先種檔:被裝出來 = deploy_nginx 有跑(壞行為的鐵證)
  try {
    const r = runDeploy(["all"], {
      YOUTRACK_BASE_URL: "https://youtrack.example.com",
      ...VALID_NGINX_ENV,
      NGINX_CONF_TARGET: target,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    });
    assert.notEqual(r.status, 0, "compose 失敗 → 整體非零退出");
    assert.match(r.stderr, /docker compose 失敗/);
    assert.ok(!fs.existsSync(target), "deploy_nginx 不該跑:正式設定檔不應被裝出來");
    assert.ok(!fs.existsSync(path.join(binDir, "nginx.called")), "nginx 不該被叫(-t/reload 都沒發生)");
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
