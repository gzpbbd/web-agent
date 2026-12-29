#!/usr/bin/env node
/**
 * web-agent 自动验收流水线（见 docs/testing/verification.md）。
 *
 *   node scripts/verify/verify.mjs fast    # 硬编码层：typecheck + docs:check + 单测 + web build
 *   node scripts/verify/verify.mjs stack   # 确保本地栈在跑（postgres + engine + admin + web）
 *   node scripts/verify/verify.mjs qa      # AI 场景验收：codex exec 起 QA 子智能体，按场景清单点浏览器
 *   node scripts/verify/verify.mjs all     # fast → qa
 *
 * 产出：.local-artifacts/verify/<stamp>/{fast,qa}/
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IS_WIN = process.platform === "win32";
const ADMIN_URL = (process.env.VERIFY_ADMIN_URL ?? "http://127.0.0.1:4300").replace(/\/+$/, "");
const WEB_URL = (process.env.VERIFY_WEB_URL ?? "http://127.0.0.1:5173").replace(/\/+$/, "");

const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith("-")) ?? "all";
const flagValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const STAMP = flagValue("--stamp") ?? process.env.VERIFY_STAMP ?? formatStamp(new Date());
const OUT = path.join(ROOT, ".local-artifacts", "verify", STAMP);

function formatStamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function log(msg) {
  console.log(msg);
}
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}
function quote(s) {
  return `"${String(s).replace(/"/g, '\\"')}"`;
}

/* ----------------------------- fast ----------------------------- */

function runStep(dir, name, commandLine) {
  const started = Date.now();
  const result = spawnSync(commandLine, {
    cwd: ROOT,
    shell: true,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  const ms = Date.now() - started;
  const ok = result.status === 0;
  const logFile = path.join(dir, "fast.log");
  const text = `\n===== ${name} =====\n$ ${commandLine}\n[exit ${result.status} · ${ms}ms]\n${result.stdout ?? ""}${result.stderr ?? ""}`;
  writeFileSync(logFile, text, { flag: "a" });
  log(`  ${ok ? "PASS" : "FAIL"} ${name} (${(ms / 1000).toFixed(1)}s)`);
  if (!ok) {
    const tail = `${result.stdout ?? ""}${result.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-25).join("\n");
    log(tail);
  }
  return { name, ok, ms };
}

function cmdFast() {
  const dir = ensureDir(path.join(OUT, "fast"));
  writeFileSync(path.join(dir, "fast.log"), `# verify:fast · ${STAMP}\n`);
  log(`\n[verify:fast] ${dir}`);
  const steps = [
    runStep(dir, "typecheck", "pnpm typecheck"),
    runStep(dir, "docs:check", "pnpm docs:check"),
    runStep(dir, "unit-tests", "pnpm -r --if-present test"),
    runStep(dir, "web-build", "pnpm --filter @web-agent/web build"),
  ];
  const ok = steps.every((s) => s.ok);
  writeFileSync(path.join(dir, "fast.json"), JSON.stringify({ ok, stamp: STAMP, steps }, null, 2));
  log(`[verify:fast] ${ok ? "PASS" : "FAIL"} → ${path.join(dir, "fast.json")}`);
  return ok;
}

/* ----------------------------- stack ---------------------------- */

async function probe(url, ms = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return { ok: r.ok, status: r.status, text: await r.text().catch(() => "") };
  } catch {
    return { ok: false, status: 0, text: "" };
  }
}

async function stackHealth() {
  const [admin, web] = await Promise.all([probe(`${ADMIN_URL}/api/health`), probe(`${WEB_URL}/`)]);
  let engine = "unknown";
  try {
    engine = JSON.parse(admin.text).engine ?? "unknown";
  } catch {
    /* ignore */
  }
  return { ok: admin.ok && admin.status === 200 && engine === "up" && web.ok, admin: admin.ok, web: web.ok, engine };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pgReady() {
  const r = spawnSync("docker exec webagent-postgres pg_isready -U webagent -d webagent", { shell: true, encoding: "utf8" });
  return r.status === 0;
}

async function ensureDatabases() {
  // 本机 dev 用固定的容器名（webagent-postgres / webagent-redis）。
  // 先尝试直接 docker start 已有容器：多个 worktree 共用同一份数据时，compose project 名不同
  // 但 container_name 固定，docker compose up 会报 name conflict。
  let started = spawnSync("docker start webagent-postgres webagent-redis", { shell: true, encoding: "utf8" });
  if (started.status !== 0) {
    started = spawnSync("docker compose up -d --wait postgres redis", { cwd: ROOT, shell: true, encoding: "utf8", timeout: 180_000 });
  }
  if (started.status !== 0) {
    log(`[verify:stack] 数据库容器起不来: ${(started.stderr ?? "").split(/\r?\n/).slice(-2).join(" | ")}`);
    return false;
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (pgReady()) return true;
    await sleep(1000);
  }
  log("[verify:stack] postgres 未就绪（pg_isready 超时）");
  return false;
}
async function ensureStack() {
  let h = await stackHealth();
  if (h.ok) {
    log(`[verify:stack] 已在运行：admin=${h.admin} engine=${h.engine} web=${h.web}`);
    return true;
  }
  log(`[verify:stack] 未就绪（admin=${h.admin} engine=${h.engine} web=${h.web}），尝试拉起…`);
  const dir = ensureDir(path.join(OUT, "stack"));
  if (!(await ensureDatabases())) return false;

  // 不用 `pnpm dev`：它带 `--parallel --stream`，Windows 下 tsx watch 在这种管道里起不来（engine 一直不监听）。
  // 逐个 app 异步起 `start`（= 不带 watch 的 tsx），各自写自己的日志，至少能看见谁报错。
  const apps = [
    ["engine", "pnpm --filter @web-agent/engine start"],
    ["gateway", "pnpm --filter @web-agent/gateway start"],
    ["admin", "pnpm --filter @web-agent/admin start"],
    ["web", "pnpm --filter @web-agent/web dev"],
  ];
  // detached 的是 app-runner.mjs（不是 pnpm 本身）：Windows 上 detached + 重定向拿不到输出，
  // 不 detached 又会在本脚本退出时被收掉，所以让包装器读 pipe 写日志。
  const runner = path.join(ROOT, "scripts", "verify", "app-runner.mjs");
  for (const [name, commandLine] of apps) {
    const logPath = path.join(dir, `${name}.log`);
    const child = spawn(process.execPath, [runner, logPath, commandLine], { cwd: ROOT, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  }

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await sleep(2000);
    h = await stackHealth();
    if (h.ok) {
      log(`[verify:stack] 就绪（日志目录 ${dir}）`);
      writeFileSync(path.join(dir, "stack.json"), JSON.stringify({ ok: true, stamp: STAMP, dir }, null, 2));
      return true;
    }
    process.stdout.write(".");
  }
  log(`\n[verify:stack] 超时未就绪（admin=${h.admin} engine=${h.engine} web=${h.web}）。看 ${dir} 下的 *.log`);
  return false;
}

/* ------------------------------ qa ------------------------------ */

function readDoc(relPath) {
  return readFileSync(path.join(ROOT, relPath), "utf8");
}

function gitLines(argsList) {
  const r = spawnSync(`git ${argsList}`, { cwd: ROOT, shell: true, encoding: "utf8" });
  return (r.stdout ?? "").trim();
}

function buildQaPrompt(dir) {
  const runbook = readDoc("docs/testing/qa-runbook.md");
  const scenarios = readDoc("docs/testing/scenarios.md");
  const lastCommit = gitLines("log -1 --format=%h%x20%s");
  const lastFiles = gitLines("diff --name-only HEAD~1 HEAD");
  const dirty = gitLines("status --short");
  const shots = ensureDir(path.join(dir, "shots"));

  return `# 自动验收任务（verify:qa）

你是本次独立的 QA 子智能体。**严格按下面的「QA 说明书」执行**：只验证、只写报告，不改产品代码。

## 本次验收信息

- 仓库根目录：${ROOT}
- 前端地址：${WEB_URL}
- 后端健康检查：${ADMIN_URL}/api/health
- 场景清单：${path.join(ROOT, "docs/testing/scenarios.md")}
- **输出目录（你唯一可以写的地方）**：${dir}
  - 报告：${path.join(dir, "qa-report.md")}
  - 截图目录：${shots}
- 时间戳（测试数据请用它做前缀）：${STAMP}
- 最近一次提交：${lastCommit || "（无）"}
- 最近一次提交改动的文件：
${lastFiles || "（无）"}
- 工作区未提交改动：
${dirty || "（无）"}

## 开始之前

1. 读一遍 ${path.join(ROOT, "docs/testing/scenarios.md")}。
2. 健康检查：${ADMIN_URL}/api/health 应为 {"status":"ok","engine":"up"}；${WEB_URL} 应返回 200。
3. 可用 python 的 playwright（chromium headless），参考写法在 ${path.join(ROOT, "scripts/ui-check-v9-polish.py")}。

## 现在开始

按「QA 说明书」的步骤和报告格式执行；**最后一条回复只放那个 JSON 代码块**（verdict / counts / scenarios / issues）。

---

# 以下为 QA 说明书（docs/testing/qa-runbook.md）

${runbook}

---

# 以下为产品场景清单（docs/testing/scenarios.md）

${scenarios}
`;
}

function extractJsonBlock(text) {
  const fences = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fences[i][1]);
    } catch {
      /* try earlier fence */
    }
  }
  // fallback: last {...} that parses
  const start = text.lastIndexOf('{"verdict"');
  if (start >= 0) {
    try {
      return JSON.parse(text.slice(start));
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function cmdQa() {
  const dir = ensureDir(path.join(OUT, "qa"));
  ensureDir(path.join(dir, "shots"));

  if (process.env.VERIFY_SKIP_STACK !== "1") {
    const ok = await ensureStack();
    if (!ok) {
      writeFileSync(path.join(dir, "qa-report.json"), JSON.stringify({ verdict: "fail", reason: "stack-not-ready" }, null, 2));
      return false;
    }
  }

  const prompt = buildQaPrompt(dir);
  const promptPath = path.join(dir, "qa-prompt.md");
  writeFileSync(promptPath, prompt);
  log(`[verify:qa] prompt → ${promptPath}`);

  const lastMsgPath = path.join(dir, "qa-last-message.md");
  const jsonlPath = path.join(dir, "qa-agent.jsonl");
  const stderrPath = path.join(dir, "qa-agent.stderr.log");

  const parts = ["codex exec", "-C", quote(ROOT), "-s", "danger-full-access", "--json", "-o", quote(lastMsgPath), "-"];
  if (process.env.QA_MODEL) parts.splice(2, 0, "-m", quote(process.env.QA_MODEL));
  if (process.env.QA_EFFORT) parts.splice(2, 0, "--effort", quote(process.env.QA_EFFORT));
  const commandLine = parts.join(" ");

  log(`[verify:qa] ${commandLine}`);
  const started = Date.now();
  const child = spawn(commandLine, { cwd: ROOT, shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const outStream = createWriteStream(jsonlPath);
  const errStream = createWriteStream(stderrPath);
  child.stdout.pipe(outStream);
  child.stderr.pipe(errStream);
  child.stdin.write(prompt);
  child.stdin.end();

  const timeoutMin = Number(process.env.QA_TIMEOUT_MIN ?? 25);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log(`\n[verify:qa] 超时 ${timeoutMin} 分钟，终止 QA 子智能体`);
    if (IS_WIN) spawnSync(`taskkill /pid ${child.pid} /T /F`, { shell: true });
    else child.kill("SIGKILL");
  }, timeoutMin * 60_000);

  const exitCode = await new Promise((resolve) => child.on("close", (code) => resolve(code)));
  clearTimeout(timer);
  outStream.end();
  errStream.end();
  log(`[verify:qa] QA 子智能体退出 code=${exitCode} · ${((Date.now() - started) / 1000).toFixed(0)}s${timedOut ? " (timeout)" : ""}`);

  // 报告：优先 JSON 概览（最后一条消息），其次 qa-report.md 是否存在
  const lastMessage = existsSync(lastMsgPath) ? readFileSync(lastMsgPath, "utf8") : "";
  const parsed = extractJsonBlock(lastMessage);
  const reportMd = path.join(dir, "qa-report.md");
  if (parsed) writeFileSync(path.join(dir, "qa-report.json"), JSON.stringify(parsed, null, 2));

  const verdict = parsed?.verdict === "pass" && !timedOut ? "pass" : "fail";
  if (parsed) {
    log(`\n[verify:qa] verdict = ${verdict.toUpperCase()} · P0=${parsed.counts?.P0 ?? "?"} P1=${parsed.counts?.P1 ?? "?"} P2=${parsed.counts?.P2 ?? "?"}`);
    for (const issue of parsed.issues ?? []) log(`  - [${issue.severity}] ${issue.id} ${issue.title}${issue.area ? `（${issue.area}）` : ""}`);
    const bad = (parsed.scenarios ?? []).filter((s) => s.status !== "PASS" && s.status !== "SKIP");
    for (const s of bad) log(`  - 场景 ${s.id}: ${s.status}${s.note ? " — " + s.note : ""}`);
  } else {
    log(`[verify:qa] 未能从最后一条消息解析出 JSON 概览（看 ${lastMsgPath}）；按 fail 处理`);
  }
  log(`[verify:qa] 报告：${reportMd}${existsSync(reportMd) ? "" : "（缺失）"}`);
  log(`[verify:qa] 截图：${path.join(dir, "shots")}`);
  return verdict === "pass";
}

/* ------------------------------ main ----------------------------- */

const commands = command === "all" ? ["fast", "qa"] : [command];
let ok = true;
for (const c of commands) {
  if (c === "fast") ok = cmdFast() && ok;
  else if (c === "stack") ok = (await ensureStack()) && ok;
  else if (c === "qa") ok = (await cmdQa()) && ok;
  else {
    console.error(`unknown command: ${c}`);
    process.exit(64);
  }
}
// 不要用 process.exit()：Windows 上带着 detached 子进程 / undici 连接强退会触发 libuv 断言崩溃。
process.exitCode = ok ? 0 : command === "qa" || command === "all" ? 2 : 1;