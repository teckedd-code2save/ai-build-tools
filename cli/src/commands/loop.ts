import { Command } from "commander";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { ALL_SKILLS } from "../constants.js";
import { installSkills } from "../setup/skill-writer.js";
import { isolationProbe, modelRuntimeProbe, runtimeSmoke } from "../loop/isolation.js";
import { launchTui } from "../loop/tui.js";
import { Store, submit, advance, run, runtimeId } from "../loop/core.js";

export function registerLoopCommand(program:Command){
  const loop=program.command("loop").description("Persistent personal engineering loop (experimental)");
  loop.action(()=>launchTui());
  loop.command("tui").option("--workspace <path>","Authorized checkout").option("--config <path>","Trusted policy").action((o:{workspace?:string;config?:string})=>launchTui(o));
  loop.command("init").requiredOption("--workspace <path>","Authorized checkout").action(async(o:{workspace:string})=>{
    const workspace=realpathSync(o.workspace);
    const target=join(workspace,".opencode","skills");
    const installed=await installSkills([...ALL_SKILLS],target);
    console.log("Installed "+installed.length+" Forge skills in "+target);
    console.log("Configure OpenCode permissions and provider authentication separately; no live connection verified.");
  });
  loop.command("doctor").requiredOption("--workspace <path>").option("--strict","Require live namespace isolation probe").action(async(o:{workspace:string;strict?:boolean})=>{
    const workspace=realpathSync(o.workspace);
    const version=await run("opencode",["--version"],workspace,15000);
    if(version.code!==0||version.timedOut)throw new Error("OpenCode version check failed.");
    console.log("OpenCode CLI detected: "+version.output.trim().slice(0,120));
    if(o.strict){await isolationProbe(run,workspace);console.log("Strict worker isolation probe passed.");console.log(await modelRuntimeProbe(run,workspace));}
    else console.log("Strict isolation not checked; use --strict.");
    console.log("Provider authentication and MCP access require separate live checks.");
  });
  loop.command("runtime-smoke",{hidden:true}).requiredOption("--workspace <path>").requiredOption("--fixture-url <url>").action(async(o:{workspace:string;fixtureUrl:string})=>{console.log(await runtimeSmoke(run,realpathSync(o.workspace),o.fixtureUrl));});
  loop.command("run <objective>").requiredOption("--workspace <path>","Authorized isolated checkout").requiredOption("--config <path>","Trusted JSON policy outside checkout").action((objective:string,o:{workspace:string;config:string})=>{
    const s=new Store();try{console.log(JSON.stringify(submit(s,objective,o.workspace,o.config),null,2));}finally{s.db.close();}
  });
  loop.command("status").action(()=>{const s=new Store();try{console.log(JSON.stringify(s.list(),null,2));}finally{s.db.close();}});
  loop.command("usage").action(()=>{const s=new Store();try{console.log(JSON.stringify(s.usage(),null,2));}finally{s.db.close();}});
  loop.command("history <id>").action((id:string)=>{const s=new Store();try{console.log(JSON.stringify(s.history(id),null,2));}finally{s.db.close();}});
  loop.command("retry <id>").action((id:string)=>{
    const s=new Store();
    try{
      s.update(id,g=>{
        if(!["blocked","waiting-budget","waiting-provider"].includes(g.status)||g.mission?.inflight==="model"||g.interrupted===true)throw new Error("Already verified.");
        g.status="queued";g.nextAt=0;g.waitingSince=undefined;
      });
    }finally{s.db.close();}
  });
  loop.command("unlock").description("Clear a stale worker lock after confirming no worker is running").action(()=>{
    const s=new Store();try{s.unlock();console.log("Worker lock cleared.");}finally{s.db.close();}
  });
  loop.command("start").option("--once","Process one eligible objective").action(async(o:{once?:boolean})=>{
    const s=new Store();s.claim();let stopping=false;console.log("Worker runtime "+runtimeId().slice(0,12));
    const stop=()=>{if(stopping)return;stopping=true;const force=setTimeout(()=>process.exit(130),10000);force.unref();};
    process.on("SIGINT",stop);process.on("SIGTERM",stop);
    const heartbeat=setInterval(()=>{try{s.beat();}catch{/* state may be closing */}},15000);heartbeat.unref();
    try{do{
      const g=s.list().find(g=>g.status==="running"||(["queued","waiting-provider","waiting-ci","delivering"].includes(g.status)&&g.nextAt<=Date.now()));
      if(g){try{await advance(s,g);}catch(e){g.status="blocked";g.feedback=String(e);s.put(g);s.event(g,"worker-error",g.feedback);}console.log(g.id,g.status);}
      if(!o.once&&!stopping&&!g)await new Promise(r=>setTimeout(r,5000));
    }while(!o.once&&!stopping);}finally{clearInterval(heartbeat);process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);s.release();s.db.close();}
  });
}
