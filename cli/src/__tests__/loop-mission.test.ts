import { describe,it,expect } from "vitest";
import { parsePlan,newMission } from "../loop/mission.js";
describe("mission graph",()=>{
  const a={id:"a",objective:"Implement API",acceptance:["API tests pass"],dependsOn:[]};
  const b={id:"b",objective:"Consume API",acceptance:["Integration passes"],dependsOn:["a"]};
  it("accepts a bounded ordered dependency graph",()=>expect(parsePlan(JSON.stringify({tasks:[a,b]}))).toEqual([a,b]));
  it("rejects duplicate, cyclic, forward and missing dependencies",()=>{
    for(const tasks of [[a,a],[b,a],[{...a,dependsOn:["a"]}],[{...a,dependsOn:["missing"]}]])expect(parsePlan(JSON.stringify({tasks}))).toBeNull();
  });
  it("does not accept planner shell instructions as executable fields",()=>expect(parsePlan(JSON.stringify({tasks:[{...a,command:"arbitrary"}]}))).toEqual([a]));
  it("starts with no executed work",()=>expect(newMission()).toMatchObject({phase:"plan",tasks:[],planAttempts:0}));
});

import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store,run,type Goal,type Outcome } from "../loop/core.js";
import { advanceMission } from "../loop/mission.js";

describe("durable mission execution",()=>{
  it("executes dependencies, retries malformed review only, resumes delivery and verifies exact revision",async()=>{
    const root=mkdtempSync(join(tmpdir(),"forge-mission-"));const s=new Store(join(root,"state"));const workspace=join(root,"checkout");
    try{
      const init=await run("git",["init","-b","main",workspace],root,10000);expect(init.code).toBe(0);
      const git=async(args:string[])=>{const r=await run("git",args,workspace,10000);expect(r.code,r.output).toBe(0);return r.output.trim();};
      await git(["config","user.email","forge-test@example.invalid"]);await git(["config","user.name","Forge Test"]);
      writeFileSync(join(workspace,"base.txt"),"base");await git(["add","."]);await git(["commit","-m","base"]);
      await git(["remote","add","origin","https://github.com/owner/repo.git"]);await git(["update-ref","refs/remotes/origin/main",await git(["rev-parse","HEAD"])]);
      await git(["switch","-c","forge-loop/abc"]);await git(["config","user.name",""]);await git(["config","user.email",""]);await git(["config","commit.gpgsign","true"]);
      const builder={id:"deepseek/flash",reserveUsd:0.01,roles:["build"] as ("build"|"review")[]};
      const reviewer={id:"google/pro",reserveUsd:0.01,roles:["review"] as ("build"|"review")[]};
      let g:Goal={id:"mission",objective:"Implement two tasks",workspace,config:{isolation:"pilot",models:[builder,reviewer],monthlyUsd:5,objectiveUsd:1,maxAttempts:2,timeoutMs:10000,checks:[["trusted-check"]]},status:"queued",attempts:0,feedback:"",nextAt:0,created:Date.now(),delivery:{repo:"owner/repo",base:"main",branch:"forge-loop/abc"},mission:newMission()};
      s.put(g);let builds=0,reviews=0,checks=0,pushes=0,creates=0,remoteSha="",pr=false,commitFailures=0,receipts=0;const agentsSeen:string[]=[];
      const runner:typeof run=async(cmd,args,cwd,timeout)=>{
        const ok=(output="")=>({code:0,output,timedOut:false});
        if(cmd==="trusted-check"){checks++;return ok();}
        if(cmd==="git"&&args[0]==="-c"&&args.includes("commit")&&commitFailures++===0)return {code:128,output:"Author identity unknown",timedOut:false};
        if(cmd==="git"&&args[0]==="push"){pushes++;remoteSha=args[2].split(":")[0];return ok();}
        if(cmd==="gh"){
          if(args[1]==="view")return pr?ok(JSON.stringify({url:"https://github.com/owner/repo/pull/42",state:"OPEN",headRefOid:remoteSha,baseRefName:"main",isDraft:false})):{code:1,output:"not found",timedOut:false};
          if(args[1]==="create"){creates++;pr=true;return {code:1,output:"response lost",timedOut:false};}
        }
        return run(cmd,args,cwd,timeout);
      };
      const model=async(role:"build"|"review",prompt:string,_exclude?:string|string[],readonly?:boolean):Promise<Outcome>=>{
        const p=JSON.parse(prompt);agentsSeen.push(p.agent);const reply=(result:object)=>JSON.stringify({from:p.agent,to:"Supervisor",requestId:p.handoff.requestId,result});
        if(p.agent==="Atlas")return {kind:"ok",model:builder,text:reply({tasks:[{id:"api",objective:"API",acceptance:["API test"],dependsOn:[]},{id:"client",objective:"Client",acceptance:["Client test"],dependsOn:["api"]}]})};
        if(role==="build"&&readonly){receipts++;return {kind:"ok",model:builder,text:reply({summary:"Recovered implementation receipt"})};}
        if(role==="build"){builds++;writeFileSync(join(workspace,p.task.id+".txt"),p.task.objective+" "+builds);return {kind:"ok",model:builder,text:builds===1?"malformed receipt":reply({summary:"Implemented "+p.task.id})};}
        reviews++;const pass=reviews!==2;const findings=p.handoff.criteria.map((c:{id:string})=>({id:c.id,status:pass?"met":"unmet",evidence:pass?"Read implementation and passing check":"Missing edge case",paths:[c.id.split(":")[0]+".txt"],correction:pass?"":"Correct missing edge case and prove with regression test"}));return {kind:"ok",model:reviewer,text:reviews===1?"malformed verdict":reply({pass,feedback:pass?"verified":"Correct missing edge case",findings})};
      };
      for(let i=0;i<30&&g.status!=="waiting-ci";i++){
        g=s.get(g.id);await advanceMission(s,g,runner,model);
        if(g.status==="blocked"&&g.mission?.phase==="seal"&&commitFailures===1){expect(g.feedback).toContain("missing Git commit identity");expect(builds).toBe(1);expect(g.mission.checkpointTree).toMatch(/^[0-9a-f]{40}$/);g=s.get(g.id);g.status="queued";g.nextAt=0;s.put(g);continue;}
        expect(g.status,g.feedback).not.toBe("blocked");
      }
      expect(g.status).toBe("waiting-ci");expect(builds).toBe(3);expect(receipts).toBe(1);expect(commitFailures).toBe(4);expect(reviews).toBe(5);expect(checks).toBe(4);expect(agentsSeen).toContain("Patch");expect(agentsSeen.filter(a=>a==="Atlas")).toHaveLength(1);expect(s.history(g.id).some(e=>e.kind==="agent-route"&&String(e.detail).includes("Sentinel -> Relay"))).toBe(true);expect(pushes).toBe(1);expect(creates).toBe(1);
      expect(g.mission?.tasks.map(t=>t.status)).toEqual(["verified","verified"]);expect(g.mission?.tasks.every(t=>t.expectation?.state==="verified"&&t.expectation.revision===t.revision&&t.expectation.checks?.length)).toBe(true);expect(s.history(g.id).some(e=>e.kind==="agent-clarification")).toBe(true);
      expect(g.delivery?.sha).toBe(await git(["rev-parse","HEAD"]));expect(g.mission?.finalEvidenceRevision).toBe(g.delivery?.sha);expect(g.mission?.finalFindings?.every(f=>f.status==="met")).toBe(true);expect(g.mission?.tasks[0].decisions?.some(d=>d.findings?.some(f=>f.status==="unmet"))).toBe(true);expect(s.history(g.id).some(e=>e.kind==="expectation-progress"&&String(e.detail).includes("improved"))).toBe(true);
      expect(s.history(g.id).some(e=>e.kind==="review-format-retry")).toBe(true);
    }finally{s.db.close();rmSync(root,{recursive:true,force:true});}
  });
});
