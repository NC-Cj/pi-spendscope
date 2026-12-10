/**
 * 测试入口 —— 让 `node --test test/` 跑完整套用例。
 *
 * 背景：Node 的 `--test <目录>` 参数按 CommonJS 的目录解析规则找入口，只会命中
 * `index.js`（不会找 `index.ts`）。所以这里放一个零依赖的 ESM 入口，把 test/ 下所有
 * `*.test.ts` 用例动态导入进来；后续任务新增用例文件无需修改本文件。
 *
 * 已知副作用：裸跑 `node --test` 时，Node 会既发现本入口、又逐个发现 `*.test.ts`，
 * 于是同一批用例会跑两遍（结果一致）。项目约定用 `node --test test/`。
 */
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const testDir = fileURLToPath(new URL(".", import.meta.url));

const caseFiles = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort();

for (const name of caseFiles) {
  await import(new URL(name, new URL(".", import.meta.url)));
}
