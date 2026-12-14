import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { HOST_PERMISSIONS } from "../lib/sites.js";
import catalog from "../lib/locales/zh-CN.js";
import traditional from "../lib/locales/zh-TW.js";
import english from "../lib/locales/en.js";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(resolve(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

if (manifest.manifest_version !== 3 || manifest.background.type !== "module") {
  throw new Error("Manifest V3 配置无效");
}
assert.equal(manifest.version, pkg.version, "manifest.json 与 package.json 版本号不一致");
assert.equal(manifest.default_locale, "zh_CN", "manifest.json 缺少有效的 default_locale");
assert.deepEqual(manifest.host_permissions, [...HOST_PERMISSIONS], "host_permissions 与站点配置不一致");
assert.equal(manifest.content_scripts, undefined, "手动模式不应注入常驻脚本");
assert.ok(!manifest.permissions.includes("alarms"), "手动模式不需要定时任务权限");

const files = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  "README.md"
];
for (const path of files) {
  if (!existsSync(resolve(root, path))) throw new Error(`缺少文件：${path}`);
}

const localeDirs = readdirSync(resolve(root, "_locales"), { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => entry.name);
assert.deepEqual(localeDirs.sort(), ["en", "zh_CN", "zh_TW"], "扩展语言目录应包含 en、zh_CN 和 zh_TW");
for (const locale of localeDirs) {
  const messages = JSON.parse(readFileSync(resolve(root, `_locales/${locale}/messages.json`), "utf8"));
  for (const [, key] of JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) {
    assert.ok(messages[key]?.message?.trim(), `缺少扩展文案：${locale}.${key}`);
  }
}

function validateCatalog(reference, translated, prefix = "") {
  assert.deepEqual(Object.keys(translated).sort(), Object.keys(reference).sort(), `${prefix} 文案键不一致`);
  for (const [key, value] of Object.entries(reference)) {
    if (typeof value === "object") validateCatalog(value, translated[key], `${prefix}${key}.`);
    else {
      assert.ok(typeof translated[key] === "string" && translated[key].trim(), `${prefix}${key} 文案为空`);
      assert.deepEqual([...translated[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(),
        [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(), `${prefix}${key} 占位符不一致`);
    }
  }
}
validateCatalog(catalog, traditional);
validateCatalog(catalog, english);

const html = readFileSync(resolve(root, "popup/popup.html"), "utf8");
for (const [, key] of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
  assert.ok(key.split(".").reduce((obj, part) => obj?.[part], catalog)?.trim(), `缺少中文文案：${key}`);
}
for (const file of ["lib/page-client.js", "lib/worker.js"]) {
  const source = readFileSync(resolve(root, file), "utf8");
  for (const [, key] of source.matchAll(/"res\.([a-zA-Z0-9_]+)"/g)) {
    assert.ok(catalog.res[key]?.trim(), `${file} 缺少中文文案：res.${key}`);
  }
}
const readme = readFileSync(resolve(root, "README.md"), "utf8");
assert.ok(readme.includes("RayLiang9/public-api-checkin"), "README.md 缺少本项目仓库地址");

function inspect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "artifacts", ".git"].includes(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) inspect(path);
    else if (/\.(?:js|mjs)$/.test(path)) execFileSync(process.execPath, ["--check", path], { stdio: "pipe" });
  }
}
inspect(root);
console.log(`Manifest、多站点权限、三语文案与文档、资源文件和 JavaScript 语法检查通过。`);
