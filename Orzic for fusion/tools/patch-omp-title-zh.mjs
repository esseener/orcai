#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION = "19.3.0";
// Windows Bun bundle with the verified localization and user-message outline.
const BASE_SHA256 = "5af0f88a68cf5dc1dea4f31d512305277eb1ae7b5368e943d7de24753474ac76";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// Reuse the bundled title-card parser so its icon and Latin short code do not
// count as title prose. Allow a leading acronym such as OMP or API in a title.
const titlePolicy = String.raw`function orzicChineseSessionTitle(title,fallback="当前会话"){
  if(!title)return fallback;
  aUt();
  const text=NV(title)?.title??title;
  return /^[^\p{L}\p{N}]*(?:[A-Z][A-Z0-9._+-]*\s+)?\p{Script=Han}/u.test(text)
    && /\p{Script=Han}{2}/u.test(text)
    && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
    ? title : fallback;
}`;

const edits = [
  [
    'You name coding-agent sessions. Write a 3-6 word title for the task in the next message.',
    'You name coding-agent sessions. Write a short Simplified Chinese (简体中文) title, regardless of the request language. Start with a Chinese action phrase. Keep technical identifiers where needed.',
  ],
  ['<title>Fix retry queue dropping jobs</title>', '<title>修复重试队列丢任务</title>'],
  ['<title>Remove peer dependency build warning</title>', '<title>移除构建依赖警告</title>'],
  ['<title>Add retry backoff with jitter</title>', '<title>添加带抖动的重试退避</title>'],
  [
    "- Title: imperative phrase built from the user's own key words: the feature, component, or error they name.",
    "- Title: start with a short action phrase in Simplified Chinese (简体中文) regardless of the request language. Keep technical identifiers where needed. The card's icon and code still follow their own format.",
  ],
  [
    String.raw`code="PARK">Fix flaky park tests</title>\``,
    String.raw`code="PARK">修复不稳定的停车测试</title>\``,
    2,
  ],
  ['<title>Fix flaky park tests</title>', '<title>修复不稳定的停车测试</title>'],
  [
    'function Kdo(e,t){let n=e?NV(e):void 0;',
    `${titlePolicy}\nfunction Kdo(e,t){let n=e?NV(e):void 0;`,
  ],
  [
    'let r=jn.#rt(e);if(!r)return!1;let o=this.#c,i=J0();',
    'let r=jn.#rt(e);if(!r)return!1;if(t==="auto"){r=orzicChineseSessionTitle(r,orzicChineseSessionTitle(this.#c));if(r===this.#c)return!1}let o=this.#c,i=J0();',
  ],
  [
    'l=n===void 0?e:await this.#ga(n,t);if(a())return;if(!l)return null;let c=await this.#Ri(l,t);',
    'l=n===void 0?e:await this.#ga(n,t);if(a())return;if(!l)return null;if(!e)l=orzicChineseSessionTitle(l,orzicChineseSessionTitle(r.getSessionName()));let c=await this.#Ri(l,t);',
  ],
  [
    'case"session_name":{let i=t.sessionName?Cs(t.sessionName):"";',
    'case"session_name":{let i=t.sessionName?Cs(orzicChineseSessionTitle(t.sessionName)):"";',
  ],
  [
    'r=`\\x1B[2;3m${Cs(e)}\\x1B[23;22m`;return n?',
    'r=`\\x1B[2;3m${Cs(orzicChineseSessionTitle(e))}\\x1B[23;22m`;return n?',
  ],
];

function transform(source, reverse = false) {
  for (const [before, after, count = 1] of reverse ? edits.toReversed() : edits) {
    const [from, to] = reverse ? [after, before] : [before, after];
    const parts = source.split(from);
    if (parts.length !== count + 1) throw new Error(`标题锚点匹配失败：${from.slice(0, 70)}`);
    source = parts.join(to);
  }
  return Buffer.from(source);
}

function run(action, path) {
  const bundle = realpathSync(path);
  const manifest = join(dirname(bundle), "..", "package.json");
  function checkVersion() {
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name !== "@oh-my-pi/pi-coding-agent" || version !== VERSION) {
      throw new Error(`只支持 @oh-my-pi/pi-coding-agent ${VERSION}，当前为 ${name} ${version}。`);
    }
  }

  function operation() {
    checkVersion();
    const raw = readFileSync(bundle);
    const before = sha256(raw);
    const source = raw.toString("utf8");
    const base = before === BASE_SHA256;
    if (!base && (!source.includes(titlePolicy) || sha256(transform(source, true)) !== BASE_SHA256)) {
      throw new Error(`文件哈希 ${before} 与已验收的安装版本不符。`);
    }
    const state = base ? "base" : "patched";
    const result = { ok: true, action, bundle, version: VERSION, state, before, after: before };
    if (action === "--check" || (action === "--apply" && !base) || (action === "--restore" && base)) return result;

    const backup = `${bundle}.title-zh-backup`;
    const stage = `${bundle}.title-zh-staging-${process.pid}`;
    const patched = base ? transform(source) : undefined;
    if (base && !existsSync(backup)) writeFileSync(backup, raw, { flag: "wx", flush: true });
    const original = readFileSync(backup);
    if (sha256(original) !== BASE_SHA256) throw new Error("标题补丁备份与验收基线不符。");
    const target = patched ?? original;
    const after = sha256(target);
    const fd = openSync(stage, "wx");
    try {
      try {
        writeFileSync(fd, target);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      checkVersion();
      if (sha256(readFileSync(stage)) !== after || sha256(readFileSync(bundle)) !== before) {
        throw new Error("文件在写入前发生变化，已取消替换。");
      }
      renameSync(stage, bundle);
    } finally {
      if (existsSync(stage)) unlinkSync(stage);
    }
    return { ...result, state: base ? "patched" : "base", after, backup };
  }

  if (action === "--check") return operation();
  // Coordinate with the localization and outline patches on the same file.
  const lock = `${bundle}.zh-lock`;
  const fd = openSync(lock, "wx");
  try {
    try {
      writeFileSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
    return operation();
  } finally {
    unlinkSync(lock);
  }
}

try {
  const [action, flag, bundle, ...extra] = process.argv.slice(2);
  if (!["--check", "--apply", "--restore"].includes(action) || flag !== "--bundle" || !bundle || extra.length) {
    throw new Error("用法：bun patch-omp-title-zh.mjs (--check|--apply|--restore) --bundle <dist/cli.js>");
  }
  console.log(JSON.stringify(run(action, bundle)));
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: error.message }));
  process.exitCode = 1;
}
