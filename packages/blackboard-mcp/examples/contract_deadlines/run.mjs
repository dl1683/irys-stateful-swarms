// Four made-up contracts, as Word files. A deadline is worked out from each one, the file is replaced,
// and a new session reads the blackboard. Nothing tells it that anything changed.
//   npm run build && node examples/contract_deadlines/run.mjs
import {spawn} from "child_process"; import {join,dirname} from "path"; import {fileURLToPath} from "url"; import {tmpdir} from "os";
import {mkdirSync,mkdtempSync,copyFileSync,rmSync} from "fs";
const T=dirname(fileURLToPath(import.meta.url)),PKG=join(T,"../.."),P=mkdtempSync(join(tmpdir(),"deadlines-"));
const start=()=>{const proc=spawn(process.execPath,[join(PKG,"dist/index.js")],{stdio:["pipe","pipe","inherit"],env:{...process.env,BLACKBOARD_MCP_OUTPUT:"json",CLAUDE_PROJECT_DIR:P}});
 let b="",s=1;const m=new Map();proc.stdout.on("data",d=>{b+=d;let i;while((i=b.indexOf("\n"))>=0){const l=b.slice(0,i);b=b.slice(i+1);try{const j=JSON.parse(l);m.get(j.id)?.(j)}catch{}}});
 const req=(method,params)=>new Promise(r=>{const n=s++;m.set(n,r);proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:n,method,params})+"\n")});
 return {proc,init:async()=>{await req("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"t",version:"1"}});proc.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n")},
 call:async(n,a)=>{const r=await req("tools/call",{name:n,arguments:a});const t=r.result?.content?.[0]?.text??JSON.stringify(r.error);try{return JSON.parse(t)}catch{return {error:t}}}}};
const K="Kestrel-Morrow Supply Agreement.docx",L="Harbour Street Lease.docx",S="Share Purchase Agreement.docx",M="Managed Services Agreement.docx";
const f=(label,content,name,is,expect)=>({label,content,name,is,expect});
const cases=[
 {k:"supply",file:K,want:["1 May 2027","1 April 2027"],
  facts:[f("Term end","The Initial Term ends on 30 June 2027.","term_end","30 June 2027","30 June 2027"),f("Notice","Notice of non-renewal is due at least 60 days before the end of the Initial Term.","notice","60","at least 60 days before the end of the Initial Term")],
  expr:"term_end - notice",says:"The last day Kestrel can give notice of non-renewal is {result}.",advice:"Remind Kestrel in the last week of April."},
 {k:"lease",file:L,want:["30 June 2027","30 March 2027"],
  facts:[f("Term end","The Term ends on 30 September 2027.","term_end","30 September 2027","The Term ends on 30 September 2027"),f("Notice","The Tenant must give notice at least three months before the end of the Term.","notice",3,"at least three months before the end of the Term")],
  expr:"add_months(term_end, -notice)",says:"The last day Tidewater can give notice is {result}.",advice:"Remind Tidewater in mid June."},
 {k:"claims",file:S,want:["May 30, 2027","March 31, 2027"],
  facts:[f("Closing","Closing took place on December 1, 2026.","closing","December 1, 2026","Closing took place on December 1, 2026"),f("Claims window","Warranty claims need written notice within 180 days after Closing.","window",180,"within one hundred and eighty (180) days after Closing")],
  expr:"closing + window",says:"The last day Orrin can bring a warranty claim is {result}.",advice:"Finish the warranty review by mid May."},
 {k:"services",file:M,want:["1 May 2027","16 March 2027"],
  facts:[f("Term end","The Term ends on 31 May 2027.","term_end","31 May 2027","The Term ends on 31 May 2027"),f("Notice","Either party can stop renewal with 30 days' written notice.","notice",30,"gives 30 days' written notice")],
  expr:"term_end - notice",says:"The last day Calder can give notice is {result}.",advice:"Remind Calder in mid April."}];
for(const c of cases)c.facts.forEach(x=>{if(x.is==="60")x.is=60});
const out=[];
const run=async(c,after,tag)=>{ const s=start();await s.init();const at=join(P,c.k+"-"+tag.split(" ")[0]);mkdirSync(at);copyFileSync(join(T,c.k,"signed",c.file),join(at,c.file));const target=`${c.k}-${tag.split(" ")[0]}/${c.file}`;
 const {blackboard_id:id}=await s.call("bb_create",{task:c.k});
 const a=await s.call("bb_add_entries",{blackboard_id:id,entries:c.facts.map(x=>({type:"observation",label:x.label,content:x.content,confidence:.95,value:{name:x.name,is:x.is},witness:{kind:"file",target,expect:x.expect}}))});
 const r=await s.call("bb_add_entries",{blackboard_id:id,entries:[{type:"calculation",label:"Last day",content:"",confidence:.9,rule:{name:"last_day",expr:c.expr,says:c.says}}]});
 if(!r.created_entries){console.log(JSON.stringify(a).slice(0,900),JSON.stringify(r).slice(0,900));process.exit(1)}
 const d=r.created_entries[0];
 const n=(await s.call("bb_add_entries",{blackboard_id:id,entries:[{type:"strategy",label:"Reminder",content:c.advice,confidence:.8,derived_from:[d.id]}]})).created_entries[0];
 s.proc.kill();
 after(join(at,c.file));
 const z=start();await z.init();const st=await z.call("bb_get_state",{blackboard_id:id});z.proc.kill(); // a new session, no question asked about the change
 const e=i=>st.entries.find(x=>x.id===i);
 return {case:c.k,test:tag,before:d.content,after:e(d.id)?.content,deadline_status:e(d.id)?.status,reminder:c.advice,reminder_status:e(n.id)?.status,facts:a.created_entries.map(x=>[e(x.id)?.content,e(x.id)?.status])};};
for(const c of cases){
 const x=await run(c,p=>copyFileSync(join(T,c.k,"amended",c.file),p),"deadline clause");x.ok=x.before.includes(c.want[0])&&x.after?.includes(c.want[1])&&x.reminder_status==="at_risk";out.push(x);
 const y=await run(c,p=>copyFileSync(join(T,c.k,"unrelated",c.file),p),"unrelated clause");y.ok=y.after===y.before&&y.deadline_status==="active"&&y.reminder_status==="active";out.push(y);}
for(const o of out)console.log(o.ok?"OK  ":"FAIL",o.case,o.test,"|",o.before,"->",o.after,"| reminder:",o.reminder_status,o.ok?"":JSON.stringify(o.facts));
rmSync(P,{recursive:true,force:true});
process.exit(out.every(o=>o.ok)?0:1);
