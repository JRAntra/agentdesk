import { test } from "node:test";
import assert from "node:assert/strict";
import { digest } from "../src/util.mjs";
import { freeze } from "../src/contracts.mjs";
import { classifyFailure, frozenSuite, effectiveSuite, applyAdapters, parseRuns, witness } from "../src/validity.mjs";

const group='const disclosure=(panel,title)=>controls(side(panel)).find(node=>label(node).startsWith(title)||norm(node.textContent).startsWith(title));';
const editor='async function modelEditor(doc){const buttons=()=>controls(main(doc)).filter(item=>/编辑|配置/.test(label(item)));return buttons();}';
const suite={cases:[
  {id:"C39",must:1,code:group+'\nassert.equal(disclosure(x,"修改").hidden,false);'},
  {id:"C48",must:2,code:editor+'\nassert.ok(await modelEditor(x));'},
  {id:"C22",must:3,code:"assert.equal(value,2);"}
]};
const plan={must:["展开分组","可以修改模型设置","返回 2"]};
const result={runs:[{id:"C39",pass:false,error:"Timed out"},{id:"C48",pass:false,error:"没有找到编辑入口"},{id:"C22",pass:true}]};
test("runtime contrasts are keyed by symptoms and helper semantics, not case IDs",()=>{
  const d=classifyFailure(result,suite,plan,true);
  assert.equal(d.kind,"contrast");
  assert.deepEqual(d.changes.map(c=>c.kind),["disclosure","modelRows"]);
  const next=applyAdapters(suite,plan,d.changes);
  assert.equal(next.cases[2].code,suite.cases[2].code);
  assert.equal(next.cases[0].code.split("\n").at(-1),suite.cases[0].code.split("\n").at(-1));
  assert.equal(classifyFailure(result,suite,plan,false).kind,"uncertain");
  assert.equal(classifyFailure(result,suite,{must:["分组名称必须精确匹配","模型按钮文案必须为编辑"]},true).kind,"uncertain");
  assert.equal(classifyFailure({runs:[...result.runs.slice(0,1),{id:"C22",pass:false,error:"ERR_ASSERTION"}]},suite,plan,true).kind,"uncertain");
  assert.equal(classifyFailure({runs:[{id:"C39",pass:false,error:"ERR_ASSERTION"}]},suite,plan,true).kind,"product");
  assert.equal(classifyFailure({environment:"ENOSPC"},suite,plan).kind,"environment");
  assert.equal(classifyFailure({runs:[{id:"C39",pass:false,error:"ERR_MODULE_NOT_FOUND"}]},suite,plan).kind,"unverified");
});
test("same tree, original suite, plan, transformed hash and measured mismatch are necessary",()=>{
  const changes=classifyFailure(result,suite,plan,true).changes;
  const raw=suite.cases.map(c=>({...c,part:1}));
  const v={part:1,plan,planHash:"locked",suiteHistory:[{cases:raw,hash:digest(JSON.stringify(raw))}]};
  const frozen=frozenSuite(v);
  const next=applyAdapters(frozen,plan,changes);
  v.validity={changes,tree:"immutable",outcome:"confirmed",originalHash:frozen.hash,effectiveHash:next.hash,planHash:"locked"};
  assert.equal(effectiveSuite(v,"immutable").hash,next.hash);
  assert.equal(effectiveSuite(v,"other").hash,frozen.hash);
  assert.throws(()=>effectiveSuite({...v,planHash:"new"},"immutable"));
  assert.throws(()=>applyAdapters(frozen,plan,[...changes,changes[0]]));
  changes[1].after="tampered";
  assert.throws(()=>effectiveSuite(v,"immutable"));
  raw[1].code+="\n";
  assert.throws(()=>frozenSuite(v));
  assert.throws(()=>witness({ok:true,runs:[{id:"C39",pass:true,probes:[{kind:"disclosure",before:1,after:1}]}]},[changes[0]]));
});
test("TAP evidence is split per case including nested failures and missing or duplicate markers",()=>{
  const one="DESK-CASE ./.desk-C39.mjs\n# DESK-PROBE disclosure 3 1\nok 1 - group\n# pass 1\n# fail 0\n";
  const two="DESK-CASE ./.desk-C48.mjs\n    not ok 2 - web\n     error: 'Timed out'\n# pass 0\n# fail 1\n";
  const rows=parseRuns(one+two,["C39","C48"]);
  assert.equal(rows[0].pass,true);assert.equal(rows[0].probes[0].before,3);
  assert.equal(rows[1].pass,false);assert.match(rows[1].error,/Timed out/);
  assert.throws(()=>parseRuns(one+one,["C39","C48"]));
  assert.throws(()=>parseRuns(one,["C39","C48"]));
});
test("confirmed boundaries are required and speculative cases cannot enlarge the suite",()=>{
  const plan={must:["修改"],edges:[{must:1,behavior:"边界值"}],parts:[{}],platforms:["web"]};
  const c={must:1,input:"数据",expected:"修改",platform:"web",edges:[1],
    code:'import test from "node:test"; import assert from "node:assert/strict"; test("case",()=>assert.ok(1));'};
  assert.equal(freeze({cases:[c]},plan).cases.length,1);
  assert.throws(()=>freeze({cases:[c,c]},plan),/超出/);
  assert.throws(()=>freeze({cases:[{...c,edges:[]}]},plan),/边界/);
  assert.throws(()=>freeze({cases:[{...c,edges:[2]}]},plan),/边界/);
});
