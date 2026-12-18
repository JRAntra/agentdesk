// Local source selection. Persist byte ranges and hashes, never prompts or complete file bodies.
import { open, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { check, digest, sensitive, within } from "./util.mjs";
import { focusTerms, deliveredRanges, requestedSources } from "./context.mjs";
import { kind } from "./workspace.mjs";

const tests = /(^|\/)(__tests__|tests?|specs?|fixtures?)(\/|$)|\.(spec|test)\./i;
const style = /\.(css|scss|less)$/;
const expose = /^\s*(export\s+|(?:async )?function |class |def |interface )/;
const harness = /jsdom|\.desk\s*=|\.eval\(|render\(|\.mount\(|showModal|from ["']\.|\.prototype|beforeEach|function (mount|render|project|setup)|(?:const|let) (?:button|find|wait|click)\b/i;
const nav = /\bnav\b|aside|sidebar|sideTitle|\.projects?\b|\bprojects\b|\bpages\b|左侧|导航|工作区|function App\(/i;
const operations = /(?:SELECT|INSERT|UPDATE).*projects|case ["'](?:save|update|add|submit|remove)|function (?:go|run|execute|addProject|apply)\(|\b(?:setPage|saveRow)\(|\.prepare\(.*CREATE TABLE/;
const maxBytes = 1200000;
const budgets = { PLAN: 14000, FREEZE: 20500, DEVELOP: 42000 };
const interaction = /\b(?:keydown|setInterval|setPage|window\.desk|agentDeskWeb|resetBatch|setModal)\b|case ["'](?:updateProject|submitRequirement|addTask|saveAgent)|^export (?:async )?function applyClient|function execute\(|SELECT .* FROM projects|^  if \(action !== "snapshot"\)/;
const istest = p => tests.test(p);

// Build a stage-neutral file index once per Git blob. Stored ranges are 1-based;
// byte offsets are safe across CJK and emoji.
function describe(text, oid, terms, navigation) {
  const rows = text.split("\n"), offsets = [0], hits = [];
  if (rows.at(-1) === "") rows.pop();
  for (let i=0; i<rows.length; i++) {
    const line = rows[i], lower = line.toLowerCase();
    offsets.push(offsets[i] + Buffer.byteLength(line + "\n"));
    const matches = terms.filter(x => lower.includes(x)).length;
    const rank = Math.min(8, matches * 2) + (navigation && nav.test(line) ?
      (/^\s*(?:<aside|\.nav|aside\{|\.projects)|\bnav\b|projects\.map|const pages|function App\(|\.map\(nav\)/.test(line) ? 25 : 12) : 0);
    const boundary = navigation && interaction.test(line);
    if (rank || boundary || harness.test(line) || expose.test(line) || operations.test(line) || i === 0)
      hits.push([i, rank, +harness.test(line), +expose.test(line), +operations.test(line), +boundary]);
  }
  offsets[rows.length] = Buffer.byteLength(text);
  return { oid, hits: hits.slice(0,2000), offsets };
}

function choose(descriptors, stage, budget) {
  const queue = [], byFile = new Map();
  for (const [path,d] of descriptors) {
    const size = d.offsets.length - 1, isTest = istest(path);
    if (isTest && stage !== "FREEZE") continue;
    if (style.test(path) && stage !== "DEVELOP") continue;
    if (stage==="FREEZE" && isTest && d.hits.some(h=>h[2]))
      queue.push({path,i:0,score:/(^|\/)(setup|helper|fixture)\./i.test(path)?40:23,size,radius:Math.min(size,90)});
    for (const [i,rank,h,api,op,boundary] of d.hits) {
      const score = stage === "FREEZE" ? isTest ? (h ? 18 : 0) : (rank>=12 ? rank : 0) + op * 5 + (boundary ? 24 : 0) :
        rank + api + (stage === "DEVELOP" ? op * 20 + (boundary ? 20 : 0) : op * 2);
      if (score || !i) queue.push({ path, i, score, size, radius: isTest ? 5 : stage === "DEVELOP" ? 9 : 2 });
    }
    if (size <= 100 && !style.test(path)) queue.push({path,i:0,score:isTest?16:3,size,radius:size});
  }
  queue.sort((a,b) => b.score-a.score);
  // Keep related lines together, before spending space on weaker matches.
  let left = budget;
  for (const { path, i, size, radius } of queue) {
    if (left < 10) break;
    const d = descriptors.get(path), lines = byFile.get(path) ?? new Set();
    const r = radius;
    for (let j=Math.max(0,i-r); j<=Math.min(size-1,i+r); j++) {
      const cost = d.offsets[j+1]-d.offsets[j]+4;
      if (!lines.has(j) && cost <= left) { lines.add(j);left-=cost; }
    }
    if (lines.size) byFile.set(path,lines);
  }
  return byFile;
}
function ranges(lines) { return deliveredRanges(lines); }
function addLines(target, path, additions) {
  const lines=target.get(path) ?? new Set();
  let n=0;
  for(const i of additions) if (!lines.has(i)) { lines.add(i);n++; }
  if(lines.size) target.set(path,lines);
  return n;
}

export function sourceBank({ cwd, index, paths, question, prior = {}, guard, persist }) {
  const cache = new Map(), descriptors = new Map(), terms = focusTerms(question).map(t=>t.toLowerCase());
  const navigation = nav.test(question);
  const topic = digest("v2\n"+question);
  for (const [path, d] of Object.entries(prior)) {
    if (d.oid && d.oid === index.get(path) && d.topic === topic && within(path, paths)) descriptors.set(path,d);
  }

  async function load(path, entire = false) {
    guard();
    check(index.has(path) && within(path,paths) && await kind(cwd,path)==="file","补料文件不在授权索引或已变更");
    let d = descriptors.get(path);
    if (d && d.oid !== index.get(path)) { cache.delete(path); descriptors.delete(path); d = undefined; }
    if (!d || entire && !cache.has(path)) {
      const file=join(cwd,path);
      check((await lstat(file)).size <= maxBytes,"源码文件超出限制");
      const bytes=await readFile(file), text=bytes.toString("utf8");
      check(text.length<=300000 && !text.includes("\0") && !text.includes("\ufffd") && !sensitive.test(text),"源码过大、二进制或疑似包含敏感信息");
      if (cache.size>=24) cache.delete(cache.keys().next().value);
      cache.set(path,bytes);
      if (!d) {
        d = { ...describe(text,index.get(path),terms,navigation),topic };
        descriptors.set(path,d);
      }
    }
    return d;
  }
  async function render(byFile) {
    const shown=[], files=[];
    for (const [path,lines] of byFile) {
      const d=await load(path), bytes=cache.get(path), chunks=[], spans=ranges(lines);
      const full=lines.size===d.offsets.length-1, handle=bytes?null:await open(join(cwd,path),"r");
      try {
        for (const [a,b] of spans) {
          const start=d.offsets[a-1],end=d.offsets[b],size=end-start;
          check(Number.isSafeInteger(size) && start>=0 && size>0 && end<=maxBytes,"源码索引无效");
          const buffer=bytes?bytes.subarray(start,end):Buffer.alloc(size);
          if(handle) check((await handle.read(buffer,0,size,start)).bytesRead===size,"源码索引已过期");
          const text=buffer.toString("utf8");
          chunks.push(full ? text : "--- L"+a+"-"+b+" ---\n"+text.replace(/\n$/,""));
        }
      } finally { await handle?.close(); }
      const content=chunks.join("\n");
      check(!sensitive.test(content),"源码疑似包含敏感信息");
      shown.push({path,content,...(!full && {excerpt:true})});
      files.push({path,oid:d.oid,ranges:spans,characters:content.length});
    }
    const characters=files.reduce((n,f)=>n+f.characters,0);
    return {shown,receipt:{files,characters,hash:digest(JSON.stringify(files))}};
  }

  return {
    invalidate(path,oid) { index.set(path,oid);cache.delete(path);descriptors.delete(path); },
    async stage(stage, seed, limit, extra=[]) {
      const relevant=[...new Set([...seed, ...[...index.keys()].filter(path=>
        (navigation && /(^|\/)(store|projects?|app|nav(?:igation)?|sidebar)\.[^.]+$/i.test(path)) ||
        (stage==="FREEZE" && istest(path) && /(?:setup|helper|fixture)\./i.test(path))).slice(0,8)])];
      const subset=new Map();
      for(const path of relevant) {
        if(istest(path) && stage!=="FREEZE" || style.test(path) && stage!=="DEVELOP") continue;
        subset.set(path,await load(path));
      }
      const byFile = choose(subset, stage, Math.min(budgets[stage],limit));
      if (!byFile.size) for (const path of seed.slice(0,1)) {
        const d=await load(path);
        addLines(byFile,path,d.hits.slice(0,15).map(h=>h[0]));
      }
      const previous = new Set();
      let partial=false;
      const snapshot = async () => {
        const packet = await render(byFile);
        if(partial) packet.receipt.partial=true;
        check(packet.receipt.characters <= limit, "源码片段超出本轮预算，请缩小补料范围");
        const compact=Object.fromEntries([...descriptors].filter(([,d])=>d.offsets.length<=6000).slice(-16));
        if (JSON.stringify(compact).length<=240000) persist(compact);
        return packet;
      };
      const supplement = async (need,hint="") => {
        check(Array.isArray(need) && need.length && need.length<=64 && need.every(x=>typeof x==="string" && x.length<=280),
          "请将补料限制在 64 个行段内");
        let count=0;
        for (const item of need) {
          const [,path,locations]=/^([^:]+)(?::(.+))?$/.exec(item) ?? [];
          check(index.has(path), "请求了授权索引以外的文件");
          for (const range of (locations || "1").split(",")) {
            const [,a,b]=/^L?(\d{1,7})(?:[-–]L?(\d{1,7}))?$/.exec(range) ?? [];
            check(++count<=64 && +a>=1 && (b===undefined || +b>=+a),"无效行号或超出 64 个行段");
          }
        }
        const requested=requestedSources(need,[...index.keys()].map(path=>({path})));
        check(requested.files.length && requested.files.length<=10,"一次最多补充 10 个授权文件");
        const symbols=focusTerms(hint).map(x=>x.toLowerCase());
        const requestKey = digest(JSON.stringify([need.slice().sort(),symbols.slice().sort()]));
        check(!previous.has(requestKey),"重复索取相同源码，没有新信息");
        previous.add(requestKey);
        // Coalesce requests for the same lines. When the requested union is too
        // large, prioritize precise ranges and interface boundaries across files.
        const candidates=[];
        let left=limit;
        for (const [path,lines] of byFile) {
          const d=await load(path);
          for(const i of lines) left-=d.offsets[i+1]-d.offsets[i];
          left-=ranges(lines).length*30;
        }
        for (const path of requested.files) {
          const d=await load(path,true), n=d.offsets.length-1, spans=requested.lines.get(path) ?? [];
          const indices=new Set(), rows=cache.get(path).toString("utf8").split("\n");
          if (!spans.length && symbols.length) for (let i=0;i<n && spans.length<12;i++) {
            if (symbols.some(s=>rows[i].toLowerCase().includes(s))) spans.push([Math.max(1,i-6),Math.min(n,i+12)]);
          }
          if (!spans.length && d.offsets.at(-1)<=20000) spans.push([1,n]);
          if (!spans.length) for (const [i] of d.hits.slice(0,80)) spans.push([i+1,Math.min(n,i+3)]);
          const precise=new Set();
          for (const [from,to] of spans) for (let i=from-1;i<Math.min(to,n);i++) {
            if(byFile.get(path)?.has(i)) continue;
            indices.add(i);
            if(to-from<50) precise.add(i);
          }
          const scores=new Map();
          for(const [i,rank,h,api,op,boundary] of d.hits) {
            const score=rank+api*3+op*4+(boundary?12:0)+(istest(path)?h*5:0);
            for(let j=i-2;j<=i+3;j++) scores.set(j,Math.max(scores.get(j)??0,score-Math.abs(i-j)));
          }
          for(const i of indices) candidates.push({path,i,score:(precise.has(i)?50:0)+(scores.get(i)??0),
            bytes:d.offsets[i+1]-d.offsets[i]});
        }
        const total=candidates.reduce((n,c)=>n+c.bytes,0);
        if(total>left) candidates.sort((a,b)=>b.score-a.score);
        let added=0;
        for(const {path,i,bytes} of candidates) {
          const lines=byFile.get(path);
          const cost=bytes+30*(1-Number(!!lines?.has(i-1))-Number(!!lines?.has(i+1)));
          if(cost>left) { partial=true; continue; }
          left-=cost;
          added+=addLines(byFile,path,[i]);
        }
        check(added || !candidates.length,"源码片段超出本轮预算，请缩小补料范围");
        check(added>0,"重复索取相同源码，没有新信息");
        return added;
      };
      if(extra.length) await supplement(extra);
      return { snapshot, supplement };
    }
  };
}
