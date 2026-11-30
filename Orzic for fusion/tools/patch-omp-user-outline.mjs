#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

// Exact Windows Bun bundle from step 1, including the installed localization.
const VERSION = "19.3.0";
const BASE_SHA256 = "bb376a767d482a101697ac3724080685169f70ab82cca7c09cece5d7125989fe";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// The shipped bundle already contains the Markdown and terminal box painters.
// Keep the synthetic renderer on its original path, including its reuse of RKs.
const edits = [
  [
    'paddingX:o,paddingY:o,textStyle:r.synthetic?"dim":"userMessageText"',
    'paddingX:r.paddingX??o,paddingY:o,textStyle:r.synthetic?"dim":"userMessageText"',
  ],
  [
    'function $Nn(e,t,n){let r=e.theme,o=Ko(t),i=EVd(e,o.display??ql(t).text??"",o.keywords??[]);return TLt(r,i,n,{chips:o.chips,synthetic:o.synthetic,padding:1,hyperlinks:e.hyperlinks}).map((a)=>L1(r,kKs,a,n))}',
    `function $Nn(cx,prompt,width,plain=false){
  const theme=cx.theme, term=Ko(prompt);
  const text=EVd(cx,term.display??ql(prompt).text??"",term.keywords??[]);
  const rows=TLt(theme,text,width,{chips:term.chips,synthetic:term.synthetic,padding:1,paddingX:plain?0:1,hyperlinks:cx.hyperlinks});
  return plain?rows:rows.map(row=>L1(theme,kKs,row,width));
}`,
  ],
  [
    'function RKs(e,t){let n=t.theme,r=e.children().find((s)=>s.kind==="md");if(!r)return $t;let o=$Nn(t,r,t.width);if(o.length===0)return $t;if(t.height===1)return{rows:[o[AKs(o)]]};let i=Ko(e);if(i.steered||i.reaction!==void 0){let s=i.steered?n.fg("accent","*"):"",a=i.reaction??"",l=Math.max(0,t.width-2-fe(s)-fe(a));o[0]=L1(n,kKs,` ${s}${" ".repeat(l)}${a}`,t.width)}return i.zones?{rows:o,historyMark:{key:i.zoneKey??e,row:AKs(o),before:AVd,after:kVd}}:{rows:o}}',
    String.raw`function RKs(node,cx,outline=false){
  const theme=cx.theme;
  const prompt=node.children().find(child=>child.kind==="md");
  if(!prompt||cx.width<=0)return $t;
  const framed=outline&&cx.height!==1&&cx.width>=6;
  const width=framed?cx.width-4:cx.width;
  let rows=$Nn(cx,prompt,width,outline);
  if(rows.length===0)return $t;
  if(cx.height===1)return{rows:[outline?re(rows[AKs(rows)],width,""):rows[AKs(rows)]]};

  const term=Ko(node);
  const hasBadge=term.steered||term.reaction!==void 0;
  if(hasBadge){
    const marker=term.steered?theme.fg("accent","*"):"";
    const emoji=term.reaction??"";
    const gap=Math.max(0,width-2-fe(marker)-fe(emoji));
    const badge=" "+marker+" ".repeat(gap)+emoji;
    rows[0]=outline?badge:L1(theme,kKs,badge,width);
  }
  let contentRow=AKs(rows);
  if(framed){
    const white=Iu("#ffffff",theme.depth);
    const border={symbols:theme.symbols,style:(_token,text)=>white+text+"\x1b[39m"};
    // Replace the blank padding rows with frame edges. A badge needs its own row.
    rows=Fkn(border,rows.slice(hasBadge?0:1,-1),cx.width,"","border");
    if(hasBadge)contentRow++;
  }else if(outline){
    rows=rows.map(row=>re(row,width,""));
  }
  return term.zones?{rows,historyMark:{key:term.zoneKey??node,row:contentRow,before:AVd,after:kVd}}:{rows};
}`,
  ],
  [
    'at("card","omp.user",RKs);at("card","omp.user.synthetic",CVd)',
    'at("card","omp.user",(node,cx)=>RKs(node,cx,true));at("card","omp.user.synthetic",CVd)',
  ],
];

function replaceOnce(source, before, after) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) >= 0) {
    throw new Error("渲染锚点必须唯一匹配，未替换 bundle。");
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}

function transform(source, reverse = false) {
  for (const [before, after] of edits) {
    source = reverse ? replaceOnce(source, after, before) : replaceOnce(source, before, after);
  }
  return source;
}

function detect(raw) {
  const sha256 = hash(raw);
  const source = raw.toString("utf8");
  if (sha256 === BASE_SHA256) {
    return { state: "base", sha256, patched: Buffer.from(transform(source)) };
  }
  if (source.includes(edits.at(-1)[1]) && hash(transform(source, true)) === BASE_SHA256) {
    return { state: "patched", sha256 };
  }
  throw new Error(`bundle SHA-256 ${sha256} 与已验证的基线或补丁不符，未替换 bundle。`);
}

function replaceBundle(bundle, before, after, readVersion) {
  const stage = `${bundle}.outline-staging-${process.pid}`;
  const fd = openSync(stage, "wx");
  try {
    try {
      writeFileSync(fd, after);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (hash(readFileSync(stage)) !== hash(after)) throw new Error("暂存文件校验失败。");
    if (readVersion() !== VERSION || hash(readFileSync(bundle)) !== before) {
      throw new Error("提交前目标发生变化，未替换 bundle。");
    }
    renameSync(stage, bundle);
  } finally {
    if (existsSync(stage)) unlinkSync(stage);
  }
}

function run(action, path) {
  const bundle = realpathSync(path);
  const packageFile = join(dirname(bundle), "..", "package.json");
  const readVersion = () => JSON.parse(readFileSync(packageFile, "utf8")).version;
  const backup = `${bundle}.outline-backup`;
  // Share the existing localization writer's lock, while keeping backups separate.
  const lock = `${bundle}.zh-lock`;

  const operation = () => {
    const version = readVersion();
    if (version !== VERSION) throw new Error(`当前版本 ${version}，本补丁只支持 ${VERSION}。`);
    const raw = readFileSync(bundle);
    const { state, sha256: before, patched } = detect(raw);
    const result = { ok: true, action, state, version, bundle, before, after: before };
    if (action === "--check" || (action === "--apply" && state === "patched") ||
        (action === "--restore" && state === "base")) return result;

    if (action === "--apply" && !existsSync(backup)) writeFileSync(backup, raw, { flag: "wx", flush: true });
    const saved = readFileSync(backup);
    if (hash(saved) !== BASE_SHA256) throw new Error("备份不匹配已验证的基线，未替换 bundle。");
    const target = action === "--apply" ? patched : saved;
    replaceBundle(bundle, before, target, readVersion);
    return { ...result, state: action === "--apply" ? "patched" : "base", after: hash(target) };
  };

  if (action === "--check") return operation();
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
    throw new Error("用法：bun patch-omp-user-outline.mjs (--check|--apply|--restore) --bundle <dist/cli.js>");
  }
  console.log(JSON.stringify(run(action, bundle)));
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: error.message }));
  process.exitCode = 1;
}
