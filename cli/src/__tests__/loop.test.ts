import { describe, it, expect } from "vitest";
import { candidates, unavailable, parseEvents, createEventParser, run, parseReview, requestDraftDelivery, Store, advance, type Goal, validateConfig } from "../loop/core.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const models=[{id:"deepseek/flash",reserveUsd:0.02,roles:["build","review"] as ("build"|"review")[]},{id:"google/flash",reserveUsd:0.02,roles:["build","review"] as ("build"|"review")[]},{id:"openai/coding",reserveUsd:0,roles:["build","review"] as ("build"|"review")[]}];
describe("Forge Loop routing",()=>{
  it("skips exhausted providers while preserving other providers",()=>{
    expect(unavailable("API 429 subscription quota exhausted")).toBe(true);
    expect(candidates(models,"build",{deepseek:200},100).map(x=>x.id)).toEqual(["google/flash","openai/coding"]);
    expect(candidates(models,"build",{deepseek:200},300)).toEqual(models);
  });
  it("uses an independent review provider",()=>expect(candidates(models,"review",{},100,"deepseek")).toEqual(models.slice(1)));
  it("does not treat ordinary test failures as provider failures",()=>expect(unavailable("assertion failed")).toBe(false));
  it("does not invent missing cost",()=>expect(parseEvents('{"type":"text","part":{"text":"done"}}').accounted).toBe(false));
  it("accumulates cost across arbitrarily split stream chunks",()=>{
    const parser=createEventParser();
    const first=JSON.stringify({type:"step_finish",part:{cost:0.0125}});
    const second=JSON.stringify({type:"step_finish",part:{cost:0.0075}});
    const combined=first+"\r\n"+second+"\n";
    parser.push(combined.slice(0,17));
    parser.push(combined.slice(17,30));
    parser.push(combined.slice(30));
    const result=parser.finish();
    expect(result.cost).toBeCloseTo(0.02);
    expect(result.accounted).toBe(true);
  });
  it("keeps early streaming cost when retained output is truncated",async()=>{
    const script='process.stdout.write(JSON.stringify({type:"step_finish",part:{cost:0.01}})+"\\n");process.stdout.write(JSON.stringify({type:"text",part:{text:"x".repeat(70000)}})+"\\n");process.stdout.write(JSON.stringify({type:"step_finish",part:{cost:0.02}})+"\\n");';
    const result=await run(process.execPath,["-e",script],process.cwd(),5000);
    expect(result.code).toBe(0);
    expect(result.events?.accounted).toBe(true);
    expect(result.events?.cost).toBeCloseTo(0.03);
    expect(result.output.length).toBeLessThanOrEqual(64000);
    expect(parseEvents(result.output).cost).toBeLessThan(0.03);
  });
  it("persists a reservation and cooldown across reopen",()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-loop-"));
    try{
      const s=new Store(dir);s.cool("deepseek/flash");s.db.close();
      const t=new Store(dir);expect(t.cooldowns().deepseek).toBeGreaterThan(Date.now());t.db.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});

describe("Forge Loop execution failover",()=>{
  it("switches away from an exhausted provider and preserves completed build when review is unavailable",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-loop-"));
    const s=new Store(dir);
    try{
      const g:Goal={id:"objective",objective:"fix bug",workspace:dir,config:{models,monthlyUsd:5,objectiveUsd:1,maxAttempts:1,timeoutMs:1000,checks:[["test-command"]]},status:"queued",attempts:0,feedback:"prior evidence",nextAt:0,created:Date.now()};
      s.put(g);
      const calls:string[]=[];
      const ok=(text:string)=>({code:0,timedOut:false,output:JSON.stringify({type:"text",part:{text}})});
      const quota={code:1,timedOut:false,output:JSON.stringify({type:"error",error:"429 quota exhausted"})};
      await advance(s,g,async(cmd,args)=>{
        if(cmd==="test-command")return ok("pass");
        const model=args[args.indexOf("--model")+1];calls.push(model);
        if(model==="google/flash")return ok("implemented");
        return quota;
      });
      expect(g.status).toBe("waiting-provider");
      expect(g.attempts).toBe(1);
      expect(g.feedback).toBe("prior evidence");
      expect(g.review?.builder).toBe("google");
      expect(calls).toEqual(["deepseek/flash","google/flash","openai/coding"]);
      s.db.prepare("DELETE FROM cooldown").run();
      const saved=s.get(g.id);saved.nextAt=0;
      await advance(s,saved,async(cmd,args)=>{
        expect(cmd).toBe("opencode");
        expect(args[args.indexOf("--agent")+1]).toBe("plan");
        return ok(JSON.stringify({pass:true,feedback:"verified"}));
      });
      expect(saved.status).toBe("verified-local");
      expect(saved.attempts).toBe(1);
    }finally{s.db.close();rmSync(dir,{recursive:true,force:true});}
  });
});

describe("single provider rehearsal",()=>{
  it("requires explicit opt-in and does not label same-provider review as production-ready",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-loop-pilot-"));
    const s=new Store(dir);
    try{
      const config={models:[models[0]],monthlyUsd:5,objectiveUsd:1,maxAttempts:1,timeoutMs:1000,checks:[["test-command"]]};
      expect(()=>validateConfig(config)).toThrow();
      const pilot=validateConfig({...config,singleProviderPilot:true});
      const g:Goal={id:"pilot",objective:"rehearse",workspace:dir,config:pilot,status:"queued",attempts:0,feedback:"",nextAt:0,created:Date.now()};
      s.put(g);
      await advance(s,g,async(cmd,args)=>{
        const text=cmd==="test-command"?"pass":args.includes("plan")?JSON.stringify({pass:true,feedback:"rehearsed"}):"implemented";
        return {code:0,timedOut:false,output:JSON.stringify({type:"text",part:{text}})};
      });
      expect(g.status).toBe("verified-pilot");
      expect(s.usage().goals[0].calls).toBe(2);
      expect(s.usage().goals[0].unknownCalls).toBe(2);
      expect(s.history(g.id).some(e=>e.kind==="verified-pilot")).toBe(true);
    }finally{s.db.close();rmSync(dir,{recursive:true,force:true});}
  });
});

describe("delivery evidence gate",()=>{
  it("rejects empty implementation before tests or reviewer and retains corrective feedback",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-no-change-"));const s=new Store(dir);
    try{
      const g:Goal={id:"empty",objective:"Fix cost accounting",workspace:dir,config:{models,monthlyUsd:5,objectiveUsd:1,maxAttempts:2,timeoutMs:1000,checks:[["test-command"]]},status:"queued",attempts:0,feedback:"",nextAt:0,created:Date.now(),delivery:{repo:"owner/repo",base:"main",branch:"forge-loop/abc"}};
      s.put(g);const calls:string[]=[];
      const fake=async(cmd:string,args:string[])=>{calls.push(cmd);if(cmd==="git")return {code:0,timedOut:false,output:""};expect(args).toContain("--dir");return {code:0,timedOut:false,output:'{"type":"text","part":{"text":"implemented"}}'};};
      await advance(s,g,fake);expect(g.status).toBe("queued");expect(g.feedback).toContain("No deliverable");expect(calls).toEqual(["opencode","git","git"]);
      await advance(s,g,fake);expect(g.status).toBe("blocked");expect(g.attempts).toBe(2);expect(s.history(g.id).filter(e=>e.kind==="no-changes")).toHaveLength(2);
    }finally{s.db.close();rmSync(dir,{recursive:true,force:true});}
  });
});

describe("review phase and recovery",()=>{
  it("accepts one fenced structured verdict but never guesses from prose or conflicting verdicts",()=>{
    const fence="\x60\x60\x60";
    expect(parseReview("Analysis complete.\n"+fence+"json\n"+'{"pass":true,"feedback":"code ready"}'+"\n"+fence)).toEqual({pass:true,feedback:"code ready"});
    expect(parseReview("Looks good")).toBeNull();
    expect(parseReview('{"pass":"true","feedback":"ok"}')).toBeNull();
    expect(parseReview(fence+'{"pass":true,"feedback":"ok"}'+fence+"\n"+fence+'{"pass":false,"feedback":"no"}'+fence)).toBeNull();
  });
  it("recovers an exhausted objective as a draft without model calls or a false verified status",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-draft-"));const s=new Store(dir);
    try{
      const g:Goal={id:"draft",objective:"fix code and deliver PR",workspace:dir,config:{models,monthlyUsd:5,objectiveUsd:0,maxAttempts:2,timeoutMs:1000,checks:[["test-command"]]},status:"blocked",attempts:2,feedback:"Invalid reviewer response",nextAt:0,created:Date.now(),delivery:{repo:"owner/repo",base:"main",branch:"forge-loop/abc"}};
      s.put(g);requestDraftDelivery(s,g);let draft=false;
      await advance(s,g,async(cmd,args)=>{
        expect(cmd).not.toBe("opencode");let output="";
        if(cmd==="git"){if(args[0]==="diff")output="src.ts";if(args[0]==="branch")output="forge-loop/abc";if(args[0]==="remote")output="https://github.com/owner/repo";if(args[0]==="rev-parse")output="sha";if(args[0]==="rev-list")output="1";}
        if(cmd==="gh"&&args[1]==="view")return {code:1,timedOut:false,output:""};
        if(cmd==="gh"&&args[1]==="create"){draft=args.includes("--draft");output="https://github.com/owner/repo/pull/42";}
        return {code:0,timedOut:false,output};
      });
      expect(draft).toBe(true);expect(g.status).toBe("waiting-ci");expect(s.usage().goals).toHaveLength(0);
      g.nextAt=0;await advance(s,g,async()=>({code:0,timedOut:false,output:JSON.stringify({headRefOid:"sha",statusCheckRollup:[{conclusion:"SUCCESS"}]})}));
      expect(g.status).toBe("draft-ci-passed");
    }finally{s.db.close();rmSync(dir,{recursive:true,force:true});}
  });
});

describe("streaming usage reconciliation",()=>{
  it("reconciles streamed events even when output was not retained in full",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-loop-stream-"));
    const s=new Store(dir);
    try{
      const g:Goal={id:"stream",objective:"answer",workspace:dir,config:{models,monthlyUsd:5,objectiveUsd:1,maxAttempts:1,timeoutMs:1000,checks:[["test-command"]]},status:"queued",attempts:0,feedback:"",nextAt:0,created:Date.now(),mode:"answer"};
      s.put(g);
      await advance(s,g,async()=>({code:0,timedOut:false,output:"truncated",events:{text:"done",error:"",cost:0.012,accounted:true,toolCalls:1,toolErrors:0}}));
      const usage=s.usage().goals[0];
      expect(usage.calls).toBe(1);
      expect(usage.unknownCalls).toBe(0);
      expect(Number(usage.reportedUsd)).toBeCloseTo(0.012);
      expect(Number(usage.reservedOrObservedUsd)).toBeCloseTo(0.02);
    }finally{s.db.close();rmSync(dir,{recursive:true,force:true});}
  });
});

describe("stdout event isolation",()=>{
  it("does not mix stderr diagnostics into a partially written stdout event",async()=>{
    const script='process.stdout.write("{\\"type\\":\\"step_finish\\",");setTimeout(()=>{process.stderr.write("diagnostic\\n");setTimeout(()=>process.stdout.write("\\"part\\":{\\"cost\\":0.03}}\\n"),30)},30);';
    const result=await run(process.execPath,["-e",script],process.cwd(),5000);
    expect(result.code).toBe(0);
    expect(result.events?.cost).toBeCloseTo(0.03);
    expect(result.output).toContain("diagnostic");
  });
  it("bounds retained event text without dropping earlier usage",()=>{
    const parser=createEventParser();
    parser.push('{"type":"step_finish","part":{"cost":0.01}}\n');
    parser.push(JSON.stringify({type:"text",part:{text:"x".repeat(100000)}})+"\n");
    const r=parser.finish();
    expect(r.text.length).toBeLessThanOrEqual(64000);
    expect(r.cost).toBeCloseTo(0.01);
  });
});
