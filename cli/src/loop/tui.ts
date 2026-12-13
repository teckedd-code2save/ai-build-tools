import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import { Store, submit, validateConfig, type Goal } from "./core.js";
import { ALL_SKILLS } from "../constants.js";
import { installSkills } from "../setup/skill-writer.js";

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g," ");
const clip = (value: unknown,n:number) => {
  const s=clean(value);
  return s.length>n?s.slice(0,Math.max(0,n-1))+"…":s;
};
type Dashboard = {
  goals: Goal[];
  selected: number;
  workspace: string;
  policy: string;
  models: string[];
  usage: ReturnType<Store["usage"]>;
  events: ReturnType<Store["history"]>;
  active: boolean;
  notice: string;
  field?: {label:string;value:string};
};
export function renderDashboard(d:Dashboard,width=80,height=24):string {
  const cols=Math.max(30,Math.min(width,160))-1;
  const maxRows=Math.max(1,Math.min(8,height-17));
  const lines:string[]=[];
  const line=(s="")=>lines.push(clip(s,cols));
  const rule=()=>line("─".repeat(cols));
  const selected=d.goals[d.selected];
  const totals=d.usage.goals.reduce((a,r)=>({reserved:a.reserved+Number(r.reservedOrObservedUsd??0),unknown:a.unknown+Number(r.unknownCalls??0)}),{reserved:0,unknown:0});
  line("FORGE LOOP  /  Engineering console");
  line((d.active?"Worker: active":"Worker: stopped")+"   |   Reserved/observed $"+totals.reserved.toFixed(3)+"   |   Unknown calls: "+totals.unknown);
  line("Workspace: "+d.workspace);
  line("Policy: "+d.policy);
  line("Models: "+(d.models.join(" · ")||"No valid policy"));
  rule();
  line("OBJECTIVES");
  const start=Math.max(0,d.selected-maxRows+1);
  if(!d.goals.length)line("No objectives. Press n to submit one.");
  for(let i=start;i<Math.min(d.goals.length,start+maxRows);i++){
    const g=d.goals[i];
    line((i===d.selected?"› ":"  ")+g.status.padEnd(17)+" "+g.objective);
  }
  rule();
  line(selected?"SELECTED  "+selected.id.slice(0,8)+"  ·  "+selected.attempts+"/"+selected.config.maxAttempts+" attempts":"ACTIVITY");
  if(selected){
    line("Goal: "+selected.objective);
    for(const e of d.events.slice(-3))line(new Date(Number(e.at)).toISOString().slice(11,19)+"  "+String(e.kind)+"  "+String(e.detail));
    if(selected.feedback)line("Feedback: "+selected.feedback);
  }
  const waiting=Object.entries(d.usage.providerCooldowns).filter(([,until])=>until>Date.now()).map(([name])=>name);
  if(waiting.length)line("Provider cooldown: "+waiting.join(", "));
  const footer=[
    "─".repeat(cols),
    clip(d.notice,cols),
    clip(d.field?d.field.label+": "+d.field.value.slice(-Math.max(10,cols-d.field.label.length-4))+"▌":"n New goal  ↑/↓ Select  w Workspace  p Policy",cols),
    clip(d.field?"Enter confirm · Esc cancel":"s Start worker  r Refresh  q Exit (worker stays active)",cols)
  ];
  const available=Math.max(0,height-1-footer.length);
  return [...lines.slice(0,available),...footer].slice(-Math.max(1,height-1)).join("\n");
}
function workerActive(s:Store):boolean{
  const row=s.db.prepare("SELECT pid FROM worker WHERE id=1").get();
  if(!row)return false;
  try{process.kill(Number(row.pid),0);return true;}catch(e){return (e as NodeJS.ErrnoException).code!=="ESRCH";}
}
export async function launchTui(options:{workspace?:string;config?:string}={}):Promise<void>{
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error("Forge Loop TUI requires an interactive terminal. Use loop status or loop start for automation.");
  const home=resolve(process.env.FORGE_LOOP_HOME??join(homedir(),".forge-loop"));
  mkdirSync(home,{recursive:true,mode:0o700});
  const store=new Store(home);
  let workspace=resolve(options.workspace??process.cwd());
  let policy=resolve(options.config??process.env.FORGE_LOOP_POLICY??join(home,"policy.json"));
  let selected=0,notice="Submit an objective; the worker continues independently.";
  let field:{label:string;value:string;kind:"goal"|"workspace"|"policy"}|undefined;
  let busy=false,closed=false,startingUntil=0;
  const input=process.stdin,output=process.stdout;
  const wasRaw=input.isRaw;
  function startWorker(){
    if(workerActive(store)||Date.now()<startingUntil)return;
    const log=openSync(join(home,"worker.log"),"a",0o600);
    try{
      const child=spawn(process.execPath,[process.argv[1],"loop","start"],{
        cwd:process.cwd(),env:{...process.env,FORGE_LOOP_HOME:home},detached:true,stdio:["ignore",log,log]
      });
      startingUntil=Date.now()+3000;
      child.once("error",()=>{startingUntil=0;notice="Could not start worker. Check worker.log.";});
      child.unref();
      notice="Worker launched. Execution is recorded in the event ledger.";
    }finally{closeSync(log);}
  }
  function draw(){
    if(closed)return;
    const goals=store.list().sort((a,b)=>b.created-a.created);
    selected=Math.max(0,Math.min(selected,goals.length-1));
    let models:string[]=[];
    try{models=validateConfig(JSON.parse(readFileSync(policy,"utf8"))).models.map(m=>m.id);}catch{/* configuration is not ready */}
    const d:Dashboard={goals,selected,workspace,policy,models,usage:store.usage(),events:goals[selected]?store.history(goals[selected].id):[],active:workerActive(store)||Date.now()<startingUntil,notice,field};
    output.write("\x1b[H\x1b[2J"+renderDashboard(d,output.columns,output.rows));
  }
  async function submitField(){
    const current=field;
    if(!current)return;
    field=undefined;
    if(!current.value.trim())return;
    busy=true;
    try{
      if(current.kind==="workspace"){workspace=realpathSync(resolve(current.value));notice="Workspace selected.";}
      else if(current.kind==="policy"){const path=realpathSync(resolve(current.value));validateConfig(JSON.parse(readFileSync(path,"utf8")));policy=path;notice="Trusted policy selected.";}
      else{
        if(!existsSync(policy))throw new Error("Select a trusted policy with p before submitting.");
        validateConfig(JSON.parse(readFileSync(policy,"utf8")));
        const root=realpathSync(workspace);
        const relative=join(root,".opencode","skills");
        await installSkills([...ALL_SKILLS],relative);
        const g=submit(store,current.value,root,policy);
        selected=0;
        notice="Queued "+g.id.slice(0,8);
        startWorker();
      }
    }catch(e){notice=clip(e instanceof Error?e.message:String(e),160);}
    finally{busy=false;draw();}
  }
  await new Promise<void>((done)=>{
    const finish=()=>{
      if(closed)return;
      if(busy){notice="Finishing workspace preparation before exit.";draw();return;}
      closed=true;clearInterval(timer);
      input.off("keypress",keypress);output.off("resize",draw);
      process.off("SIGTERM",finish);process.off("SIGINT",finish);
      input.setRawMode(wasRaw??false);input.pause();
      output.write("\x1b[?25h\x1b[?1049l");
      done();
    };
    const keypress=(str:string,key:Key)=>{
      if(key.ctrl&&key.name==="c"){finish();return;}
      if(busy)return;
      if(field){
        if(key.name==="escape"){field=undefined;}
        else if(key.name==="return"){void submitField();}
        else if(key.name==="backspace"){field.value=field.value.slice(0,-1);}
        else if(!key.ctrl&&!key.meta&&str&&!/[\x00-\x1f\x7f-\x9f]/.test(str)){field.value=(field.value+str).slice(0,4000);}
      }else{
        if(key.name==="q"){finish();return;}
        if(key.name==="up")selected--;
        if(key.name==="down")selected++;
        if(key.name==="n")field={label:"Objective",value:"",kind:"goal"};
        if(key.name==="w")field={label:"Authorized checkout",value:workspace,kind:"workspace"};
        if(key.name==="p")field={label:"Trusted policy path",value:policy,kind:"policy"};
        if(key.name==="s")try{startWorker();}catch(e){notice=String(e);}
        if(key.name==="r")notice="Refreshed.";
      }
      draw();
    };
    emitKeypressEvents(input);input.setRawMode(true);input.resume();
    input.on("keypress",keypress);output.on("resize",draw);
    process.on("SIGTERM",finish);process.on("SIGINT",finish);
    output.write("\x1b[?1049h\x1b[?25l");
    const timer=setInterval(draw,1000);
    draw();
  });
  store.db.close();
}
