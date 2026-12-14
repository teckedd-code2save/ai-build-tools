import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface, clearLine, cursorTo } from "node:readline";
import { Store, submit, validateConfig, run } from "./core.js";
import { ALL_SKILLS } from "../constants.js";
import { installSkills } from "../setup/skill-writer.js";

const clean=(v:unknown)=>String(v??"").replace(/[\x00-\x1f\x7f-\x9f]/g," ");
const short=(id:string)=>id.slice(0,8);
export const helpText=[
  "/status              Objectives and their state",
  "/history [id]        Recent activity for an objective",
  "/usage               Reserved and reported model costs",
  "/models              Configured models and cooldowns",
  "/workspace [path]    View or select an isolated checkout",
  "/policy [path]       View or select a trusted policy",
  "/setup               Create a DeepSeek pilot policy for Forge",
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
  let workspace=resolve(options.workspace??process.cwd());
  let policy=resolve(options.config??process.env.FORGE_LOOP_POLICY??join(home,"policy.json"));
  let startingUntil=0,closed=false,busy=false;
  const seen=new Map<string,number>();
  for(const g of store.list())seen.set(g.id,store.history(g.id).length);
  const rl=createInterface({input:process.stdin,output:process.stdout,terminal:true,prompt:"> "});
  const say=(...lines:string[])=>{for(const line of lines)process.stdout.write(clean(line)+"\n");};
  const notify=(lines:string[])=>{
    if(!lines.length||closed)return;
    if(!busy){clearLine(process.stdout,0);cursorTo(process.stdout,0);}
    say(...lines);
    if(!busy)rl.prompt(true);
  };
  function startWorker(){
    if(workerActive(store)||Date.now()<startingUntil)return;
    const log=openSync(join(home,"worker.log"),"a",0o600);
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
  function poll(){
    const lines:string[]=[];
    for(const g of store.list()){
      const events=store.history(g.id);
      const n=seen.get(g.id)??0;
      for(const e of events.slice(n))lines.push("["+short(g.id)+"] "+String(e.kind)+"  "+String(e.detail));
      seen.set(g.id,events.length);
    }
    notify(lines);
  }
  function loadPolicy(){return validateConfig(JSON.parse(readFileSync(policy,"utf8")));}
  async function setupPilot(){
    if(existsSync(policy))throw new Error("Policy already exists; use /policy to select it. Setup will not overwrite it.");
    const root=realpathSync(workspace);
    const pkg=JSON.parse(readFileSync(join(root,"cli","package.json"),"utf8"));
    if(!existsSync(join(root,"cli","src","loop","core.ts"))||!["typecheck","lint","test"].every(s=>typeof pkg.scripts?.[s]==="string"))throw new Error("/setup is for an isolated Forge checkout. For another repository use /policy with trusted checks.");
    const models=await run("opencode",["models","deepseek"],root,15000);
    if(models.code!==0||models.timedOut)throw new Error("Could not discover DeepSeek models.");
    const ids=models.output.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^deepseek\/[\w./:-]+$/.test(s));
    const flash=ids.find(s=>/flash/i.test(s)),pro=ids.find(s=>/pro/i.test(s));
    if(!flash||!pro)throw new Error("DeepSeek Flash and Pro were not both discovered; select a trusted policy.");
    const config=validateConfig({singleProviderPilot:true,models:[{id:flash,reserveUsd:0.03,roles:["build"]},{id:pro,reserveUsd:0.08,roles:["review"]}],monthlyUsd:5,objectiveUsd:0.25,maxAttempts:2,timeoutMs:300000,checks:["typecheck","lint","test"].map(s=>["npm","--prefix","cli","run",s])});
    mkdirSync(resolve(policy,".."),{recursive:true,mode:0o700});
    writeFileSync(policy,JSON.stringify(config,null,2)+"\n",{flag:"wx",mode:0o600});
    say("Pilot policy created: "+policy,"Flash builds; Pro reviews. $0.25 reservation guard per objective, not a hard cap. Existing credits only; configure provider limits separately.");
  }
  async function handle(input:string){
    const item=parseInput(input);if(!item)return;
    const a=item.argument;
    if(item.kind==="objective"){
      loadPolicy();
      const root=realpathSync(workspace);
      // Refuse to modify the checkout running this supervisor.
      if(process.argv[1]&&resolve(process.argv[1]).startsWith(root+"/"))throw new Error("Choose an isolated target checkout using /workspace. Do not edit the running supervisor.");
      await installSkills([...ALL_SKILLS],join(root,".opencode","skills"));
      const g=submit(store,a,root,policy);
      say("Queued "+short(g.id)+": "+g.objective);
      startWorker();return;
    }
    switch(item.name){
      case "help": say(...helpText.split("\n"));break;
      case "status": {const goals=store.list();say("Worker: "+(workerActive(store)?"running":"stopped"),...(goals.length?goals.map(g=>short(g.id)+"  "+g.status+"  "+g.objective):["No objectives."]));break;}
      case "history": {const goals=store.list().sort((a,b)=>b.created-a.created);const matches=a?goals.filter(g=>g.id.startsWith(a)):goals.slice(0,1);if(matches.length!==1)throw new Error("Select an unambiguous objective ID using /status.");say(...store.history(matches[0].id).slice(-30).map(e=>new Date(Number(e.at)).toISOString().slice(11,19)+"  "+String(e.kind)+"  "+String(e.detail)));break;}
      case "usage": say(...formatUsage(store.usage()));break;
      case "models": say(...loadPolicy().models.map(m=>m.id+"  "+m.roles.join(", ")),...Object.entries(store.cooldowns()).filter(([,v])=>v>Date.now()).map(([p,v])=>p+" cooldown until "+new Date(v).toISOString()));break;
      case "workspace": if(a)workspace=realpathSync(resolve(a));say(workspace);break;
      case "policy": if(a){const next=realpathSync(resolve(a));validateConfig(JSON.parse(readFileSync(next,"utf8")));policy=next;}say(policy);break;
      case "setup": await setupPilot();break;
      case "start": startWorker();break;
      case "quit": case "exit": closed=true;rl.close();break;
      default:say("Unknown command. /help lists commands.");
    }
  }
  say("Forge Loop","Workspace: "+workspace,"Type an objective or /help. /quit leaves the worker running.");
  if(!existsSync(policy))say("No policy yet. /setup creates a Forge DeepSeek pilot policy; /policy selects an existing one.");
  const timer=setInterval(poll,1000);
  const stop=()=>{closed=true;rl.close();};
  process.on("SIGTERM",stop);rl.on("SIGINT",stop);
  try{
    rl.prompt();
    for await(const line of rl){
      busy=true;
      try{await handle(line);}catch(e){say("Error: "+(e instanceof Error?e.message:String(e)));}
      finally{busy=false;}
      if(closed)break;
      rl.prompt();
    }
  }finally{closed=true;clearInterval(timer);process.off("SIGTERM",stop);rl.close();store.db.close();}
}
