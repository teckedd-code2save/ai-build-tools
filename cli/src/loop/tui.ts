import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, clearLine, cursorTo } from "node:readline";
import { Store, submit, submitAnswer, validateConfig, run, requestDraftDelivery, runtimeId, type Model } from "./core.js";
import { isolationProbe, isolatedRun } from "./isolation.js";
import { newMission } from "./mission.js";
import { connectGitHub } from "./github-auth.js";
import { prepareRepository, validRepository } from "./delivery.js";
import { ALL_SKILLS } from "../constants.js";
import { installSkills } from "../setup/skill-writer.js";

const clean=(v:unknown)=>String(v??"").replace(/[\x00-\x1f\x7f-\x9f]/g," ");
const short=(id:string)=>id.slice(0,8);
export const helpText=[
  "/status              Objectives and their state",
  "/history [id]        Recent activity for an objective",
  "/doctor              Verify strict worker isolation on a Git checkout",
  "/resume <id>         Resume a paused mission from its checkpoint",
  "/mission <objective>  Plan and execute a multi-task GitHub mission",
  "/inspect [id]        Inspect objective feedback and workspace",
  "/deliver-draft <id>  Recover existing work as an unverified draft PR",
  "/restart             Restart idle worker after updating Forge",
  "/usage               Reserved and reported model costs",
  "/models              Configured models and cooldowns",
  "/workspace [path]    View or select an isolated checkout",
  "/policy [path]       View or select a trusted policy",
  "/setup               Discover DeepSeek models",
  "/repo [owner/name]   Select GitHub delivery repository",
  "/connect             Inspect GitHub and MCP connections",
  "/connect github      Sign in using a device code",
  "/connect github token  Recover using GitHub CLI credential sign-in",
  "/connect vercel      Sign in to Vercel MCP",
  "/connect gc <url>    Connect your GroundControl MCP endpoint",
  "/goal <objective>    Submit engineering work",
  "/ask <question>      Ask the model directly",
  "/result [id]         Read a saved response",
  "/start               Start the persistent worker",
  "/help                Show commands",
  "/quit                Exit; the worker keeps running"
].join("\n");
export function parseInput(input:string):{kind:"command"|"objective";name:string;argument:string}|null{
  const text=input.trim();if(!text)return null;
  if(!text.startsWith("/"))return {kind:"objective",name:"",argument:text};
  const [name,...args]=text.slice(1).split(/\s+/);
  return {kind:"command",name:name.toLowerCase(),argument:args.join(" ")};
}
export function formatUsage(usage:ReturnType<Store["usage"]>):string[]{
  const totals=usage.goals.reduce<{reserved:number;reported:number;unknown:number}>((a,r)=>({reserved:a.reserved+Number(r.reservedOrObservedUsd??0),reported:a.reported+Number(r.reportedUsd??0),unknown:a.unknown+Number(r.unknownCalls??0)}),{reserved:0,reported:0,unknown:0});
  return ["Month "+usage.month,"Reserved/observed: $"+totals.reserved.toFixed(4),"Reported: $"+totals.reported.toFixed(4)+"; "+totals.unknown+" calls without reported cost","Reservations are not a provider spending cap."];
}
export function remoteEndpoint(value:string):string{
  const u=new URL(value);
  if(u.protocol!=="https:"||u.username||u.password||u.search||u.hash)throw new Error("Use an HTTPS MCP endpoint without credentials, query or fragment.");
  return u.toString();
}
export function workspaceRoot(path:string):string{
  const root=realpathSync(path);let dir=root;
  for(;;){if(existsSync(join(dir,".git")))return dir;const parent=dirname(dir);if(parent===dir)return root;dir=parent;}
}
export function isEngineeringRequest(text:string):boolean{
  const t=text.trim();
  if(/^(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did|can|could|should|would|will|shall|may|might|am|have|has|had)\b/i.test(t))return false;
  if(/^(?:fix|implement|build|create|refactor|add|remove|update|deploy|merge|test|repair|write)\b/i.test(t))return true;
  return /\b(?:app|repo(?:sitory)?|code|bug|function|service|api|test|forge|groundcontrol|feature|branch|pr|deployment|file|component|endpoint|script)\b/i.test(t);
}
function workerActive(s:Store):boolean{
  const row=s.db.prepare("SELECT pid FROM worker WHERE id=1").get();
  if(!row)return false;
  try{process.kill(Number(row.pid),0);return true;}catch(e){return (e as NodeJS.ErrnoException).code!=="ESRCH";}
}
export async function launchTui(options:{workspace?:string;config?:string}={}):Promise<void>{
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error("Forge Loop requires an interactive terminal. Use loop run/start for automation.");
  const home=resolve(process.env.FORGE_LOOP_HOME??join(homedir(),".forge-loop"));
  mkdirSync(home,{recursive:true,mode:0o700});
  const store=new Store(home);
  let workspace=workspaceRoot(options.workspace??process.cwd());
  let policy=resolve(options.config??process.env.FORGE_LOOP_POLICY??join(home,"policy.json"));
  let repository=process.env.FORGE_LOOP_REPO??"";
  let startingUntil=0,closed=false,busy=false;
  const seen=new Map<string,number>();
  for(const g of store.list())seen.set(g.id,store.lastEventId(g.id));
  const rl=createInterface({input:process.stdin,output:process.stdout,terminal:true,prompt:"> "});
  const say=(...lines:string[])=>{for(const line of lines)process.stdout.write(clean(line)+"\n");};
  let pending:string[]=[];
  const flush=()=>{
    if(!pending.length||closed)return;
    const lines=pending;pending=[];
    if(!busy){clearLine(process.stdout,0);cursorTo(process.stdout,0);}
    say(...lines);
    if(!busy)rl.prompt(true);
  };
  const notify=(lines:string[])=>{if(!lines.length||closed)return;pending.push(...lines);if(!busy)flush();};
  function startWorker(){
    if(workerActive(store)||Date.now()<startingUntil)return;
    const logPath=join(home,"worker.log");
    try{const size=statSync(logPath).size;if(size>5000000)renameSync(logPath,logPath+".1");}catch{/* no log yet */}
    const log=openSync(logPath,"a",0o600);
    try{
      const child=spawn(process.execPath,[process.argv[1],"loop","start"],{
        cwd:process.cwd(),env:{...process.env,FORGE_LOOP_HOME:home},detached:true,stdio:["ignore",log,log]
      });
      startingUntil=Date.now()+3000;
      child.once("error",()=>{startingUntil=0;notify(["Could not start worker. Check worker.log."]);});
      child.unref();
      say("Worker started.");
    }finally{closeSync(log);}
  }
  async function ensureWorker(){
    const expected=runtimeId();
    if(workerActive(store)&&store.workerRuntime()!==expected){
      if(store.list().some(g=>["queued","running","delivering","waiting-provider","waiting-ci"].includes(g.status)))throw new Error("Outdated worker has outstanding work; do not enqueue. Resolve existing work before restart.");
      const row=store.db.prepare("SELECT pid FROM worker WHERE id=1").get();
      if(row)process.kill(Number(row.pid),"SIGTERM");
      for(let i=0;i<80&&workerActive(store);i++)await new Promise(r=>setTimeout(r,200));
      if(workerActive(store))throw new Error("Outdated worker did not stop.");
      startingUntil=0;
    }
    startWorker();
    for(let i=0;i<80;i++){
      if(workerActive(store)&&store.workerRuntime()===expected)return;
      await new Promise(r=>setTimeout(r,200));
    }
    throw new Error("Worker runtime handshake failed. No new objective queued. Check worker.log.");
  }
  function poll(){
    if(busy)return;
    const lines:string[]=[];
    for(const g of store.list()){
      const events=store.eventsSince(g.id,seen.get(g.id)??0);
      if(!events.length)continue;
      for(const e of events)lines.push("["+short(g.id)+"] "+String(e.kind)+"  "+String(e.detail));
      if(events.some(e=>e.kind==="answered")&&g.answer)lines.push(...g.answer.split("\n"));
      seen.set(g.id,Math.max(...events.map(e=>Number(e.id))));
    }
    notify(lines);
  }
  function loadPolicy(){return validateConfig(JSON.parse(readFileSync(policy,"utf8")));}
  async function setupPilot(){
    if(existsSync(policy)){loadPolicy();say("Policy already configured.");return;}
    const root=workspaceRoot(workspace);
    const models=await run("opencode",["models","deepseek"],root,15000);
    if(models.code!==0||models.timedOut)throw new Error("Could not discover DeepSeek models.");
    const ids=models.output.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^deepseek\/[\w./:-]+$/.test(s));
    const flash=ids.find(s=>/flash/i.test(s)),pro=ids.find(s=>/pro/i.test(s));
    if(!flash&&!pro&&!ids.length)throw new Error("No DeepSeek models discovered. Authenticate in OpenCode first.");
    const worker=flash??pro??ids[0];
    const configured:Model[]=pro&&pro!==worker?[{id:worker,reserveUsd:0.03,roles:["build"]},{id:pro,reserveUsd:0.08,roles:["review"]}]:[{id:worker,reserveUsd:0.08,roles:["build","review"]}];
    const config=validateConfig({singleProviderPilot:true,models:configured,monthlyUsd:5,objectiveUsd:0.25,maxAttempts:2,timeoutMs:300000,checks:["typecheck","lint","test"].map(s=>["npm","--prefix","cli","run",s])});
    mkdirSync(resolve(policy,".."),{recursive:true,mode:0o700});
    writeFileSync(policy,JSON.stringify(config,null,2)+"\n",{flag:"wx",mode:0o600});
    say("Pilot policy created: "+policy,"DeepSeek pilot configured. $0.25 reservation guard per objective, not a hard cap. Existing credits only; configure provider limits separately.");
  }
  async function ask(text:string){
    if(!text.trim())throw new Error("Enter a question.");
    if(!existsSync(policy))await setupPilot();
    const scratch=join(home,"research");mkdirSync(scratch,{recursive:true,mode:0o700});
    if(!existsSync(join(scratch,".git"))){const init=await run("git",["init","-b","main"],scratch,15000);if(init.code!==0||init.timedOut)throw new Error("Could not prepare the isolated answer workspace.");}
    await ensureWorker();const g=submitAnswer(store,text,scratch,policy);say("["+short(g.id)+"] Asking model...");startWorker();
  }
  async function engineering(text:string,planned=false){
    if(!text.trim())throw new Error("Enter an objective.");
    if(!existsSync(policy))await setupPilot();
    loadPolicy();
    if(planned&&!repository)throw new Error("Select /repo owner/repository before starting a mission.");
    await ensureWorker();
    let root=workspaceRoot(workspace);
    let target;
    const cfg=loadPolicy();
    if(repository){
      say("Preparing isolated GitHub branch for "+repository+"...");
      const prepared=await prepareRepository(repository,home);
      root=prepared.workspace;target=prepared.target;
      if(planned&&cfg.isolation!=="pilot")await isolationProbe(run,root);
      const setup=cfg.setup??(existsSync(join(root,"cli","package-lock.json"))?[["npm","--prefix","cli","ci","--ignore-scripts"]]:existsSync(join(root,"package-lock.json"))?[["npm","ci","--ignore-scripts"]]:[]);
      for(const [cmd,...args] of setup){const installed=planned&&cfg.isolation!=="pilot"?await isolatedRun(run,cmd,args,root,300000,{network:true}):await run(cmd,args,root,300000);if(installed.code!==0||installed.timedOut)throw new Error("Trusted setup failed: "+cmd);}
      if(planned&&cfg.isolation==="pilot")say("WARNING: unisolated pilot; not trusted for serious workloads.");
    }else if(process.argv[1]&&realpathSync(process.argv[1]).startsWith(root+"/"))throw new Error("Select /repo owner/name for delivery or /workspace for an isolated local checkout.");
    if(cfg.checks.some(c=>c.includes("cli"))&&!existsSync(join(root,"cli","package.json")))throw new Error("Select a trusted policy with checks for this repository using /policy.");
    await installSkills([...ALL_SKILLS],join(root,".opencode","skills"));
    const g=submit(store,text,root,policy,target?{delivery:target,...(planned?{mission:newMission()}:{})}:{});say("Queued "+short(g.id)+": "+g.objective);startWorker();
  }
  async function interactive(command:string,args:string[],env?:NodeJS.ProcessEnv){
    rl.pause();
    const raw=process.stdin.isRaw;
    if(raw)process.stdin.setRawMode(false);
    try{
      await new Promise<void>((done,reject)=>{
        const child=spawn(command,args,{cwd:home,stdio:"inherit",env:{...process.env,...env}});
        child.once("error",()=>reject(new Error(command+" is not available on this machine.")));
        child.once("close",code=>code===0?done():reject(new Error(command+" did not complete successfully.")));
      });
    }finally{if(raw)process.stdin.setRawMode(true);rl.resume();}
  }
  async function connect(argument:string){
    const [name,...parts]=argument.split(/\s+/);
    if(name==="github"){if(parts.length&&parts.join(" ")!=="token")throw new Error("Use /connect github or /connect github token. Never enter credentials in a slash command.");await connectGitHub({cwd:home,interactive,say,method:parts[0]==="token"?"token":"device"});return;}
    if(name==="vercel"||name==="gc"||name==="groundcontrol"||name==="context7"){
      const server=name==="gc"?"groundcontrol":name;
      const root=join(process.env.XDG_CONFIG_HOME??join(homedir(),".config"),"opencode");
      const path=join(root,"opencode.json");
      if(existsSync(join(root,"opencode.jsonc")))throw new Error("Existing OpenCode JSONC configuration detected. Use opencode mcp add to preserve it.");
      const existing:Record<string,unknown>=existsSync(path)?JSON.parse(readFileSync(path,"utf8")):{};
      if(!existing||typeof existing!=="object"||Array.isArray(existing))throw new Error("Invalid OpenCode configuration; unchanged.");
      if(existing.mcp!==undefined&&(!existing.mcp||typeof existing.mcp!=="object"||Array.isArray(existing.mcp)))throw new Error("Invalid MCP section; unchanged.");
      const mcp=(existing.mcp??{}) as Record<string,unknown>;
      if(!mcp[server]){
        const url=server==="vercel"?"https://mcp.vercel.com":server==="context7"?"https://mcp.context7.com/mcp":parts.join(" ")||process.env.FORGE_GC_MCP_URL;
        if(!url)throw new Error("Use /connect gc https://your-groundcontrol-domain/mcp.");
        mcp[server]={type:"remote",url:remoteEndpoint(url),enabled:true};
        mkdirSync(root,{recursive:true,mode:0o700});
        const tmp=path+"."+process.pid+".tmp";
        writeFileSync(tmp,JSON.stringify({...existing,mcp},null,2)+"\n",{mode:0o600});
        renameSync(tmp,path);
      }
      if(server!=="context7")await interactive("opencode",["mcp","auth",server]);
      const check=await run("opencode",["mcp","list"],home,15000);
      say("MCP catalog check (connection status depends on the reported server state):",...check.output.split("\n").slice(0,30));return;
    }
    if(name)throw new Error("Supported connections: github, gc, vercel, context7.");
    for(const [command,args,label] of [["gh",["auth","status"],"GitHub"],["opencode",["mcp","list"],"OpenCode MCP"]] as [string,string[],string][]){
      try{const r=await run(command,args,home,15000);say(label+": "+(r.code===0&&!r.timedOut?"command succeeded":"not connected or check failed"));if(command==="opencode"&&r.code===0)say(...r.output.split("\n").slice(0,30));}catch{say(label+": CLI unavailable");}
    }
  }
  async function handle(input:string){
    const item=parseInput(input);if(!item)return;
    const a=item.argument;
    if(item.kind==="objective"){if(isEngineeringRequest(a))await engineering(a,Boolean(repository));else await ask(a);return;}
    switch(item.name){
      case "repo": if(a){if(a==="none")repository="";else{if(!validRepository(a))throw new Error("Use /repo owner/repository.");repository=a;}}say(repository?"GitHub delivery: "+repository+" (PR and CI only)":"Local execution; no GitHub repository selected.");break;
      case "connect": await connect(a);break;
      case "goal": await engineering(a,Boolean(repository));break;
      case "mission": await engineering(a,true);break;
      case "doctor": await isolationProbe(run,workspaceRoot(workspace));say("Strict isolation probe passed for this checkout. Provider and deployment grants require separate checks.");break;
      case "resume": {const matches=a?store.list().filter(g=>g.id.startsWith(a)):[];if(matches.length!==1)throw new Error("Use /resume <id>.");await ensureWorker();const g=store.update(matches[0].id,current=>{if(!current.mission||["waiting-budget","waiting-provider","blocked"].includes(current.status)||current.mission.inflight==="model"||current.interrupted===true)throw new Error("Only checkpointed paused missions can resume; interrupted model calls need reconciliation.");if(current.status==="waiting-budget"){const updated=loadPolicy();if(JSON.stringify({...updated,monthlyUsd:current.config.monthlyUsd,objectiveUsd:current.config.objectiveUsd})!==JSON.stringify(current.config))throw new Error("Only budget limits may change for a paused mission; other policy changes require a new objective.");current.config=updated;}current.status="queued";current.nextAt=0;current.waitingSince=undefined;});store.event(g,"resume-requested","Resume current stage; preserve completed tasks and spend.");say("Resumed "+short(g.id)+" at "+(g.mission?.phase??"unknown"));break;}
      case "ask": await ask(a);break;
      case "result": {const goals=store.list().sort((a,b)=>b.created-a.created);const matches=a?goals.filter(g=>g.id.startsWith(a)):goals.filter(g=>g.answer).slice(0,1);if(matches.length!==1)throw new Error("Select an objective ID using /status.");say(...(matches[0].answer??"No response available.").split("\n"));break;}
      case "help": say(...helpText.split("\n"));break;
      case "status": {const goals=store.list();say("Runtime: "+runtimeId().slice(0,12)+"; worker: "+(workerActive(store)?store.workerRuntime()===runtimeId()?"matching":"outdated":"stopped"),...(goals.length?goals.map(g=>short(g.id)+"  "+g.status+"  "+g.objective+(g.delivery?.pr?"  "+g.delivery.pr:"")):["No objectives."]));break;}
      case "deliver-draft": {const matches=a?store.list().filter(g=>g.id.startsWith(a)):[];if(matches.length!==1)throw new Error("Use /deliver-draft <objective ID>.");await ensureWorker();const g=store.update(matches[0].id,current=>requestDraftDelivery(store,current));say("Draft recovery queued for "+short(g.id)+". Existing changes and local checks only; no model calls.");startWorker();break;}
      case "inspect": {const goals=store.list().sort((a,b)=>b.created-a.created);const matches=a?goals.filter(g=>g.id.startsWith(a)):goals.slice(0,1);if(matches.length!==1)throw new Error("Select an unambiguous objective ID using /status.");const g=matches[0];say(short(g.id)+" "+g.status,"Workspace: "+g.workspace,"Attempts: "+g.attempts+"/"+g.config.maxAttempts,...(g.mission?["Phase: "+g.mission.phase,...g.mission.tasks.map(t=>t.id+" "+t.status+" "+t.objective+(t.revision?" @"+t.revision.slice(0,12):""))]:[]),...(g.feedback||"No feedback recorded.").split("\n"));break;}
      case "restart": {
        if(store.list().some(g=>["queued","running","delivering","waiting-provider","waiting-ci"].includes(g.status)))throw new Error("Worker has outstanding active work; restart only when idle.");
        const row=store.db.prepare("SELECT pid FROM worker WHERE id=1").get();
        if(row&&workerActive(store)){process.kill(Number(row.pid),"SIGTERM");for(let i=0;i<60&&workerActive(store);i++)await new Promise(r=>setTimeout(r,200));if(workerActive(store))throw new Error("Worker has not stopped; no second worker started.");}
        startingUntil=0;startWorker();break;
      }
      case "history": {const goals=store.list().sort((a,b)=>b.created-a.created);const matches=a?goals.filter(g=>g.id.startsWith(a)):goals.slice(0,1);if(matches.length!==1)throw new Error("Select an unambiguous objective ID using /status.");say(...store.history(matches[0].id).slice(-30).map(e=>new Date(Number(e.at)).toISOString().slice(11,19)+"  "+String(e.kind)+"  "+String(e.detail)));break;}
      case "usage": say(...formatUsage(store.usage()));break;
      case "models": say(...loadPolicy().models.map(m=>m.id+"  "+m.roles.join(", ")),...Object.entries(store.cooldowns()).filter(([,v])=>v>Date.now()).map(([p,v])=>p+" cooldown until "+new Date(v).toISOString()));break;
      case "workspace": if(a)workspace=workspaceRoot(resolve(a));say(workspace);break;
      case "policy": if(a){const next=realpathSync(resolve(a));validateConfig(JSON.parse(readFileSync(next,"utf8")));policy=next;}say(policy);break;
      case "setup": await setupPilot();break;
      case "start": startWorker();break;
      case "quit": case "exit": closed=true;rl.close();break;
      default:say("Unknown command. /help lists commands.");
    }
  }
  say("Forge Loop "+runtimeId().slice(0,12),"Workspace: "+workspace,"Type a question or objective. /help lists commands.");
  if(!existsSync(policy))say("First prompt will discover DeepSeek models automatically.");
  const timer=setInterval(poll,1000);
  const stop=()=>{closed=true;rl.close();};
  process.on("SIGTERM",stop);rl.on("SIGINT",stop);
  try{
    rl.prompt();
    for await(const line of rl){
      busy=true;
      try{await handle(line);}catch(e){say("Error: "+(e instanceof Error?e.message:String(e)));}
      finally{busy=false;flush();}
      if(closed)break;
      rl.prompt();
    }
  }finally{closed=true;clearInterval(timer);process.off("SIGTERM",stop);rl.close();store.db.close();}
}
