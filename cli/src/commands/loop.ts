import { Command } from "commander";
import { Store, submit, advance } from "../loop/core.js";

export function registerLoopCommand(program:Command){
  const loop=program.command("loop").description("Persistent personal engineering loop (experimental)");
  loop.command("run <objective>").requiredOption("--workspace <path>","Authorized isolated checkout").requiredOption("--config <path>","Trusted JSON policy outside checkout").action((objective:string,o:{workspace:string;config:string})=>{
    const s=new Store();console.log(JSON.stringify(submit(s,objective,o.workspace,o.config),null,2));
  });
  loop.command("status").action(()=>{console.log(JSON.stringify(new Store().list(),null,2));});
  loop.command("retry <id>").action((id:string)=>{
    const s=new Store();s.claim();try{const g=s.get(id);if(g.status==="verified-local")throw new Error("Already verified.");g.status="queued";g.nextAt=0;s.put(g);}finally{s.release();}
  });
  loop.command("start").option("--once","Process one eligible objective").action(async(o:{once?:boolean})=>{
    const s=new Store();s.claim();let stopping=false;
    const stop=()=>{stopping=true;};process.on("SIGINT",stop);process.on("SIGTERM",stop);
    try{do{
      const g=s.list().find(g=>g.status==="running"||(["queued","waiting-provider"].includes(g.status)&&g.nextAt<=Date.now()));
      if(g){try{await advance(s,g);}catch(e){g.status="blocked";g.feedback=String(e);s.put(g);}console.log(g.id,g.status);}
      if(!o.once&&!stopping&&!g)await new Promise(r=>setTimeout(r,5000));
    }while(!o.once&&!stopping);}finally{process.removeListener("SIGINT",stop);process.removeListener("SIGTERM",stop);s.release();}
  });
}
