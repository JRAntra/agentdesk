// Deterministic test validity checks. No model-supplied replacements, test IDs or
// ticket-specific fixtures. Never run a project's JavaScript on the host.
import { check, clip, digest } from "./util.mjs";

const fingerprint = value => digest(JSON.stringify(value));
export function frozenSuite(v) {
  check(v.suiteHistory.every(s=>s.hash===fingerprint(s.cases)), "冻结测试内容已变化");
  const cases=v.suiteHistory.flatMap(s=>s.cases).filter(c=>c.part<=v.part);
  return {cases,hash:fingerprint(cases)};
}

// Only a test helper's lookup expression can be substituted. The call site,
// input, expected UI behavior, assertions and all control flow remain intact.
// Each alternative must prove the original lookup missed the intended control
// on THIS execution. Nothing is accepted on the strength of a passing rerun alone.
const prefixLookup = /(?:const|let)\s+\w*(?:group|disclosure|accordion)\w*\s*=\s*\((\w+),\s*(\w+)\)\s*=>\s*(controls\(side\(\1\)\)\.find\((\w+)\s*=>\s*label\(\4\)\.startsWith\(\2\)\s*\|\|\s*norm\(\4\.textContent\)\.startsWith\(\2\)\))/gi;
const rowLookup = /(?:async\s+)?function\s+\w*model\w*\((\w+)\)\s*\{\s*const\s+\w+\s*=\s*\(\)\s*=>\s*(controls\(main\(\1\)\)\.filter\((\w+)\s*=>\s*\/[\p{L}| ]+\/[iu]*\.test\(label\(\3\)\)\))/giu;
const nameRule = /(?:名称|标签|文案|文字|控件名|按钮名|可访问名|无障碍|aria-label|accessible name|label text|button text|literal text)/i;
export function locatorRisk(c) {
  const found=[];
  for(const [kind,re,slot] of [["disclosure",prefixLookup,3],["modelRows",rowLookup,2]]) {
    for (const match of c.code.matchAll(re)) {
      const old=match[slot];
      const start=match.index+match[0].lastIndexOf(old);
      // Ignore helpers which are merely present in a common prelude.
      const name=match[0].match(/(?:const|let|function)\s+(\w+)/)?.[1];
      if (!name || !new RegExp("\\b"+name+"\\s*\\(").test(c.code.slice(start+old.length))) continue;
      found.push({kind,old,start,h:match[1],caption:match[2]});
    }
  }
  return found;
}

function adapted(c,plan,kind) {
  const rule=plan.must[c.must-1];
  // Disclosure filtering retains the original caption predicate. A model-row
  // binding replaces a text predicate, so explicit test text is protected too.
  check(rule && !nameRule.test([rule,...(kind==="modelRows"?[c.expected,c.input]:[]),...(plan.edges??[]).filter(e=>e.must===c.must).map(e=>e.behavior)].join(" ")),
    "原始要求包含文字或可访问性约束，不能自动更换定位方式");
  const sites=locatorRisk(c).filter(x=>x.kind===kind);
  check(sites.length===1, "没有唯一可核对的测试定位表达式");
  const {old,start,h,caption}=sites[0];
  // Measurements are emitted as numbers only. No DOM, path or user text in the ledger.
  const trace='console.log("DESK-PROBE '+kind+'",before.length,after.length)';
  const replacement=kind==="disclosure" ?
    '(()=>{const before=controls(side('+h+')).filter('+old.slice(old.indexOf(".find(")+6,-1)+');'+
    'const after=before.filter(el=>el.matches("button[aria-expanded],summary,[role=button][aria-expanded]")&&'+
    '[label(el),norm(el.textContent)].some(txt=>txt.startsWith('+caption+')&&!/^\\p{Letter}/u.test(txt.slice('+caption+'.length))));'+
    'if(after.length!==1)return undefined;if(before[0]!==after[0])'+trace+';return after[0]})()' :
    '(()=>{const before='+old+';if(before.length)return before;const after=controls(main('+h+')).filter(el=>el.matches("button.model-row")&&!el.disabled);'+
    'if(after.length)'+trace+';return after})()';
  return {...c,code:c.code.slice(0,start)+replacement+c.code.slice(start+old.length)};
}

export function classifyFailure(result,suite,plan,agentDesk=false) {
  if(result.environment) return {kind:"environment",reason:result.environment};
  if(!result.runs?.length) return {kind:"product",changes:[]}; // existing project test command
  const changes=[],uncertain=[],product=[];
  for(const row of result.runs.filter(x=>!x.pass)) {
    const c=suite.cases.find(x=>x.id===row.id);
    check(c,"未知失败用例");
    const symptom=row.error;
    if(/Cannot find (?:package|module)|ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError|TypeError: .* is not a function/i.test(symptom))
      return {kind:"unverified",reason:"测试加载或调用失败，无法核实产品行为"};
    const risk=locatorRisk(c);
    const lookup=/timed? ?out|timeout|missing (?:or disabled )?control|找不到|没有找到|未找到|locator|匹配失败|无法定位|超时/i.test(symptom);
    if(!lookup) {
      if(!/ERR_ASSERTION|assert|expected|actual|预期|实际|should|must|应当|应该|不符|错误值/i.test(symptom)) uncertain.push(c.id);
      else product.push(c.id);
      continue;
    }
    const available=risk.filter(x=>x.kind==="disclosure" ? /分组|折叠|展开|菜单|group|disclosure|accordion/i.test(plan.must[c.must-1]) :
      agentDesk && /模型|model/i.test(plan.must[c.must-1]));
    if(available.length===1) {
      const kind=available[0].kind;
      try {
        const alternate=adapted(c,plan,kind);
        changes.push({id:c.id,kind,before:digest(c.code),after:digest(alternate.code)});
        continue;
      } catch { /* never auto-repair ambiguous or contract-bound locators */ }
    }
    uncertain.push(c.id);
  }
  if(uncertain.length || (product.length && changes.length))
    return {kind:"uncertain",reason:"定位失败或多种失败并存，需要独立核查",ids:[...uncertain,...product,...changes.map(c=>c.id)]};
  if(changes.length) return {kind:"contrast",changes};
  return {kind:"product",ids:product};
}

export function applyAdapters(suite,plan,changes) {
  const byID=new Map(changes.map(x=>[x.id,x]));
  check(changes.length>0 && byID.size===changes.length && changes.every(x=>suite.cases.some(c=>c.id===x.id)),
    "补证用例范围无效");
  const cases=suite.cases.map(c=>{
    const x=byID.get(c.id);
    if(!x)return c;
    const next=adapted(c,plan,x.kind);
    check(x.before===digest(c.code) && x.after===digest(next.code),"补证表达式摘要失效");
    return next;
  });
  return {cases,hash:fingerprint(cases)};
}

export function witness(result,changes) {
  check(result.ok===true,"同版对照未通过，停止自动核查");
  return changes.map(x=>{
    const row=result.runs?.find(r=>r.id===x.id);
    const probes=row?.probes?.filter(p=>p.kind===x.kind);
    check(row?.pass && probes?.length && probes.every(p=> x.kind==="disclosure" ?
      p.before>1 && p.after===1 : p.before===0 && p.after>0),"缺少错误定位的运行证据，停止自动核查");
    return {id:x.id,kind:x.kind,before:probes[0].before,after:probes[0].after,observations:probes.length};
  });
}

// Bound to an immutable tree. A repair ticket cannot inherit a bypass for a different candidate.
export function effectiveSuite(v,tree) {
  const original=frozenSuite(v), a=v.validity;
  if(!a?.effectiveHash || a.tree!==tree) return original;
  check(a.originalHash===original.hash && a.planHash===v.planHash && a.outcome==="confirmed","补证绑定失效");
  const effective=applyAdapters(original,v.plan,a.changes);
  check(effective.hash===a.effectiveHash,"补证内容已变化");
  return effective;
}

export function parseRuns(stdout,ids) {
  const segments=stdout.split(/^DESK-CASE (?:\.\/\.desk-)?([A-Z0-9-]+)\.mjs\s*$/gm);
  if(segments.length===1)return [];
  const runs=[];
  for(let i=1;i<segments.length;i+=2) {
    const id=segments[i],tap=segments[i+1];
    check(ids.includes(id) && !runs.some(r=>r.id===id),"冻结测试编号无效或重复");
    const errors=tap.split("\n").filter(s=>/error:|\w+Error:|ERR_MODULE_NOT_FOUND|ERR_ASSERTION|not ok /.test(s));
    const pass=/^# pass [1-9]\d*$/m.test(tap) && /^# fail 0$/m.test(tap) &&
      !/^\s*not ok |^# (fail|cancelled|skipped|todo) [1-9]/m.test(tap);
    const probes=[...tap.matchAll(/^\s*# DESK-PROBE (disclosure|modelRows) (\d+) (\d+)\s*$/gm)]
      .map(m=>({kind:m[1],before:+m[2],after:+m[3]})).slice(0,16);
    runs.push({id,pass,probes,...(!pass&&{error:clip(errors.join("\n"),1100)})});
  }
  check(runs.length===ids.length,"冻结测试执行不完整");
  return runs;
}
