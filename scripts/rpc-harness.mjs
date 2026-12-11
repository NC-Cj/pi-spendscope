/**
 * 真机验收脚手架：用 Pi 的 RPC 模式驱动插件的斜杠命令，捕获 extension_ui_request
 * （notify / setStatus / setWidget）与 RPC 响应，用于在真实 Pi 宿主里验收插件。
 *
 * 用法：
 *   node scripts/rpc-harness.mjs <workdir> <step...>
 *
 * step 形式：
 *   cmd:/spend            以斜杠命令方式发一条 prompt（Pi 内部解析成命令调用）
 *   prompt:你好           发一条普通 prompt
 *   env:KEY=VALUE         设置环境变量（对后续 step 生效）
 *   rpc:compact           发一条裸 RPC 请求（compact / get_session_stats / ...）
 *   stats                 打印 get_session_stats
 *   wait:2000             等待 N 毫秒
 *
 * 环境变量：
 *   HARNESS_SESSION=1     保留 Pi 会话（默认 --no-session，只读试跑）
 *   HARNESS_APPROVE=1     追加 --approve（信任当前目录的 .pi/settings.json 等项目资源）
 *   PI_BIN                pi 启动器路径（默认 ~/.pi/agent/bin/pi-launcher.js）
 *   PI_MODEL              使用的模型（默认 minimax-cn/MiniMax-M3.1-Flash）
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const workdir = process.argv[2] ?? process.cwd();
// 默认加载本仓库（脚本位于 <repo>/scripts/ 下）；可用环境变量覆盖
const pluginDir = process.env.PI_SPENDSCOPE_PLUGIN_DIR ?? resolve(scriptDir, "..");
const steps = process.argv.slice(3);

const launcher = process.env.PI_BIN ?? join(homedir(), ".pi", "agent", "bin", "pi-launcher.js");
const model = process.env.PI_MODEL ?? "minimax-cn/MiniMax-M3.1-Flash";
const useSession = process.env.HARNESS_SESSION === "1";

const argv = [launcher, "--mode", "rpc", "-e", pluginDir, "--model", model];
if (process.env.HARNESS_APPROVE === "1") argv.push("--approve");
if (!useSession) argv.splice(3, 0, "--no-session");

const child = spawn(process.execPath, argv, {
  cwd: workdir,
  env: { ...process.env },
  stdio: ["pipe", "pipe", "pipe"],
});

child.stderr.on("data", (d) => {
  const s = String(d);
  if (!/ExperimentalWarning|--trace-warnings/.test(s)) process.stderr.write("[pi-stderr] " + s);
});

const rl = createInterface({ input: child.stdout });
let seq = 0;
const pending = new Map();

function send(obj) {
  const id = `r${++seq}`;
  obj.id = id;
  child.stdin.write(JSON.stringify(obj) + "\n");
  return new Promise((resolve) => {
    pending.set(id, resolve);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ error: "timeout waiting for response", id });
      }
    }, 30000);
  });
}

rl.on("line", (line) => {
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (rec.type === "response" && rec.id && pending.has(rec.id)) {
    pending.get(rec.id)(rec);
    pending.delete(rec.id);
    return;
  }
  if (rec.type === "extension_ui_request") {
    console.log(`\n### UI ${rec.method} ###\n${JSON.stringify(rec, null, 2)}`);
    return;
  }
  if (rec.type === "agent_settled" || rec.type === "agent_end") {
    console.log(`\n--- ${rec.type} ---`);
  }
});

await new Promise((r) => setTimeout(r, 2500)); // 等扩展加载完

for (const step of steps) {
  const [kind, ...rest] = step.split(":");
  const payload = rest.join(":");
  if (kind === "prompt") {
    console.log(`\n=========== PROMPT ${payload} ===========`);
    const r = await send({ type: "prompt", message: payload });
    console.log("response:", JSON.stringify(r.data ?? r));
    await new Promise((r2) => setTimeout(r2, 12000));
  } else if (kind === "cmd") {
    console.log(`\n=========== COMMAND ${payload} ===========`);
    const r = await send({ type: "prompt", message: payload });
    console.log("response:", JSON.stringify(r.data ?? r));
    await new Promise((r2) => setTimeout(r2, 1500));
  } else if (kind === "env") {
    const i = payload.indexOf("=");
    process.env[payload.slice(0, i)] = payload.slice(i + 1);
    console.log(`\n=== ENV ${payload} ===`);
  } else if (kind === "rpc") {
    console.log(`\n=========== RPC ${payload} ===========`);
    const r = await send({ type: payload });
    console.log("response:", JSON.stringify(r.data ?? r));
    await new Promise((r2) => setTimeout(r2, 8000));
  } else if (kind === "stats") {
    const r = await send({ type: "get_session_stats" });
    console.log("\n=== SESSION STATS ===\n" + JSON.stringify(r.data, null, 2));
  } else if (kind === "wait") {
    await new Promise((r2) => setTimeout(r2, Number(payload || 2000)));
  }
}

child.stdin.end();
child.kill();
await new Promise((r) => setTimeout(r, 500));
process.exit(0);
