#!/usr/bin/env node
/**
 * verify:stack 的小包装：`node app-runner.mjs <logPath> <shell command>`
 *
 * 为什么需要它：Windows 上 detached 的子进程拿不到 shell 重定向（日志恒为 0 字节），
 * 非 detached 的子进程又会随父进程退出被收掉。让 detached 的是这个 Node 进程，
 * 它自己用 pipe 读子进程输出并写文件，两个问题都绕开了。
 */
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";

const [logPath, ...rest] = process.argv.slice(2);
const command = rest.join(" ");
if (!logPath || !command) {
  console.error("usage: app-runner.mjs <logPath> <command>");
  process.exit(64);
}
mkdirSync(path.dirname(logPath), { recursive: true });
const out = createWriteStream(logPath, { flags: "a" });
const stamp = () => new Date().toISOString().slice(11, 19);
out.write(`\n[app-runner ${stamp()}] $ ${command}\n`);

const child = spawn(command, { shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.on("data", (chunk) => out.write(chunk));
child.stderr.on("data", (chunk) => out.write(chunk));
child.on("exit", (code, signal) => {
  out.write(`\n[app-runner ${stamp()}] exited code=${code} signal=${signal ?? ""}\n`);
  out.end(() => process.exit(code ?? 0));
});