/**
 * T-001 骨架自检：入口签名 + 包元数据 + 目录约定。
 * 运行：node --test test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import piSpendscope, { PLUGIN_NAME, PLUGIN_VERSION } from "../index.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf-8")) as {
  name: string;
  version: string;
  type: string;
  keywords: string[];
  pi?: { extensions?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

test("入口默认导出是工厂函数，可被 Pi 用 ExtensionAPI 桩调用", () => {
  assert.equal(typeof piSpendscope, "function");

  const registered: string[] = [];
  const stubPi = {
    on(event: string) {
      registered.push(event);
    },
  };

  assert.equal(piSpendscope(stubPi as never), undefined);
  // T-002 起入口注册采集钩子：message_end（usage）+ session_compact（compaction）；
  // T-005 起增加 before_provider_request（请求捕获 / 前缀指纹）。
  assert.deepEqual(registered, ["before_provider_request", "message_end", "session_compact"]);
});

test("package.json 声明 pi.extensions 与 pi-package 关键字", () => {
  assert.equal(pkg.name, "pi-spendscope");
  assert.equal(pkg.type, "module");
  assert.ok(Array.isArray(pkg.pi?.extensions), "package.json 缺少 pi.extensions 数组");
  assert.ok(pkg.pi.extensions.includes("./index.ts"), "pi.extensions 未指向 ./index.ts");
  assert.ok(pkg.keywords.includes("pi-package"), "keywords 缺少 pi-package");
});

test("零运行时依赖：不声明 dependencies / devDependencies", () => {
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.devDependencies ?? {}, {});
});

test("pi.extensions 指向的入口文件真实存在", () => {
  for (const entry of pkg.pi?.extensions ?? []) {
    const resolved = path.resolve(root, entry);
    assert.ok(existsSync(resolved), `pi.extensions 指向的文件不存在: ${entry}`);
    assert.ok(statSync(resolved).isFile());
  }
});

test("目录约定与 docs/04-设计方案.md §6 一致", () => {
  for (const relative of ["index.ts", "lib", "commands", "test"]) {
    const resolved = path.resolve(root, relative);
    assert.ok(existsSync(resolved), `缺少约定的路径: ${relative}`);
  }
  assert.ok(statSync(path.resolve(root, "lib")).isDirectory());
  assert.ok(statSync(path.resolve(root, "commands")).isDirectory());
});

test("入口导出的插件名与版本与 package.json 一致", () => {
  assert.equal(PLUGIN_NAME, pkg.name);
  assert.equal(PLUGIN_VERSION, pkg.version);
});
