import { existsSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { homedir,tmpdir } from "node:os";
import { join,delimiter,resolve } from "node:path";
import type { run,RunResult } from "./core.js";

export type IsolationMode="strict"|"pilot";
export type ProcMode="private"|"empty";
const PROVIDER_ENV:Record<string,string>={deepseek:"DEEPSEEK_API_KEY",google:"GOOGLE_GENERATIVE_AI_API_KEY",openai:"OPENAI_API_KEY",anthropic:"ANTHROPIC_API_KEY"};
export function providerCredential(id:string,env:NodeJS.ProcessEnv,stored:unknown):{type:"api";key:string}|undefined{
  if(!/^[a-z0-9-]+$/.test(id))return undefined;
  const key=PROVIDER_ENV[id]&&env[PROVIDER_ENV[id]];
  if(key)return {type:"api",key};
  if(stored&&typeof stored==="object"&&Object.hasOwn(stored,id)){
    const entry=(stored as Record<string,unknown>)[id];
    if(entry&&typeof entry==="object"&&"type" in entry&&entry.type==="api"&&"key" in entry&&typeof entry.key==="string"&&entry.key)return {type:"api",key:entry.key};
  }
  return undefined;
}
function executable(name:string):string{
  for(const dir of (process.env.PATH??"").split(delimiter)){
    if(!dir.startsWith("/"))continue;
    const path=join(dir,name);
    if(existsSync(path)&&statSync(path).isFile()&&(statSync(path).mode&0o111))return realpathSync(path);
  }
  throw new Error("Required executable unavailable: "+name);
}
const insideSystem=(p:string)=>["/usr/","/bin/","/lib/","/lib64/"].some(x=>p.startsWith(x));
function bwrapPath(){
  if(process.platform!=="linux")throw new Error("Strict missions require a Linux bubblewrap worker.");
  for(const path of ["/usr/bin/bwrap","/bin/bwrap"])if(existsSync(path))return path;
  throw new Error("Strict isolation unavailable: install bubblewrap on the worker and run /doctor. No unsafe fallback.");
}
export function sandboxArgs(workspace:string,scratch:string,network:boolean,model:boolean,opencode?:string,nodeRoot?:string,proc:ProcMode="private"):string[]{
  const args=["--unshare-all",...(network?["--share-net"]:[]),"--die-with-parent","--new-session","--cap-drop","ALL","--clearenv",proc==="private"?"--proc":"--tmpfs","/proc","--dev","/dev","--tmpfs","/tmp","--dir","/run","--dir","/etc","--dir","/home","--dir","/forge-bin"];
  for(const p of ["/usr","/bin","/sbin","/lib","/lib64","/etc/ssl/certs","/etc/resolv.conf","/etc/hosts","/etc/nsswitch.conf","/etc/ld.so.cache"]){
    if(existsSync(p))args.push("--ro-bind",p,p);
  }
  args.push("--bind",workspace,"/workspace","--ro-bind",join(workspace,".git"),"/workspace/.git","--bind",scratch,"/home/forge");
  if(opencode&&!insideSystem(opencode))args.push("--ro-bind",opencode,"/forge-bin/opencode");
  if(nodeRoot)args.push("--ro-bind",nodeRoot,"/forge-node");
  args.push("--setenv","PATH","/forge-bin:"+ (nodeRoot?"/forge-node/bin:":"")+"/usr/local/bin:/usr/bin:/bin",
    "--setenv","HOME","/home/forge","--setenv","XDG_DATA_HOME","/home/forge/.local/share","--setenv","XDG_CONFIG_HOME","/home/forge/.config","--setenv","XDG_CACHE_HOME","/home/forge/.cache","--setenv","GIT_CONFIG_NOSYSTEM","1","--setenv","GIT_CONFIG_GLOBAL","/dev/null","--setenv","LANG","C.UTF-8","--setenv","CI","1","--setenv","TMPDIR","/tmp");
  if(model)args.push("--setenv","OPENCODE_DISABLE_PROJECT_CONFIG","1","--setenv","OPENCODE_DISABLE_AUTOUPDATE","1");
  return args.concat("--chdir","/workspace","--");
}
// Only retry the harmless namespace probe, never a model, setup or test command.
export async function selectProcMode(probe:(mode:ProcMode)=>Promise<RunResult>):Promise<ProcMode>{
  if(process.env.FORGE_FORCE_EMPTY_PROC==="1"){
    const nested=await probe("empty");if(nested.code!==0||nested.timedOut)throw new Error("Strict empty-proc namespace probe failed: "+nested.output.slice(-1000));return "empty";
  }
  const standard=await probe("private");
  if(standard.code===0&&!standard.timedOut)return "private";
  if(standard.timedOut||!/can't mount proc on \/proc: (?:operation not permitted|permission denied)/i.test(standard.output))throw new Error("Strict namespace probe failed: "+standard.output.slice(-1000));
  const nested=await probe("empty");
  if(nested.code!==0||nested.timedOut)throw new Error("Strict empty-proc namespace probe failed: "+nested.output.slice(-1000));
  return "empty";
}
function nodeRuntime():string|undefined{
  const path=executable("node");
  if(insideSystem(path))return undefined;
  // Permit the installed NVM Node distribution, not the user's home.
  const prefix=path.match(/^(.*\/\.nvm\/versions\/node\/v[0-9.]+)\/bin\/node$/)?.[1]??path.match(/^(\/opt\/hostedtoolcache\/node\/[0-9.]+\/(?:x64|arm64))\/bin\/node$/)?.[1];
  if(!prefix)throw new Error("Strict mode requires system Node or a standard NVM installation.");
  return prefix;
}
function workspacePath(workspace:string){
  const root=realpathSync(workspace),git=join(root,".git");
  if(!statSync(git).isDirectory()||realpathSync(git)!==git)throw new Error("Strict mode requires a dedicated clone, not a Git worktree or symlink.");
  if(root==="/"||root===homedir())throw new Error("Unsafe workspace root.");
  return root;
}
// Pin by digest in production via FORGE_LOOP_DOCKER_IMAGE (e.g. node@sha256:...).
export function dockerImage():string{
  const value=process.env.FORGE_LOOP_DOCKER_IMAGE??"node:22.23.3-bookworm";
  if(!/^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,200}$/.test(value))throw new Error("Invalid FORGE_LOOP_DOCKER_IMAGE.");
  return value;
}
const dockerSocket=["--host","unix:///var/run/docker.sock"];
export function dockerSandboxArgs(workspace:string,scratch:string,command:string,args:string[],opts:{network:boolean;readonly:boolean;opencode?:string;fixture?:boolean;uid:number;gid:number;name:string}):string[]{
  const mount=(source:string,target:string,readonly=false)=>{
    if(source.includes(",")||source.includes("\n"))throw new Error("Unsupported Docker mount path.");
    return "type=bind,source="+source+",target="+target+(readonly?",readonly":"");
  };
  const out=[...dockerSocket,"run","--rm","--init","--name",opts.name,"--label","forge.isolated=true","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges:true","--pids-limit","512","--user",opts.uid+":"+opts.gid,"--network",opts.fixture?"host":opts.network?"bridge":"none","--tmpfs","/tmp:rw,nosuid,nodev,mode=1777","--workdir","/workspace","--mount",mount(workspace,"/workspace",opts.readonly),"--mount",mount(join(workspace,".git"),"/workspace/.git",true),"--mount",mount(scratch,"/home/forge")];
  if(opts.opencode)out.push("--mount",mount(opts.opencode,"/forge-bin/opencode",true));
  for(const pair of ["HOME=/home/forge","XDG_DATA_HOME=/home/forge/.local/share","XDG_CONFIG_HOME=/home/forge/.config","XDG_CACHE_HOME=/home/forge/.cache","GIT_CONFIG_NOSYSTEM=1","GIT_CONFIG_GLOBAL=/dev/null","CI=1","LANG=C.UTF-8","TMPDIR=/tmp","OPENCODE_DISABLE_PROJECT_CONFIG=1","OPENCODE_DISABLE_AUTOUPDATE=1","PATH=/forge-bin:/usr/local/bin:/usr/bin:/bin"])out.push("--env",pair);
  return out.concat("--entrypoint",opts.opencode?"/forge-bin/opencode":command,dockerImage(),...args);
}
async function dockerRun(runner:typeof run,root:string,scratch:string,command:string,args:string[],timeout:number,opts:{network:boolean;readonly:boolean;opencode?:string;fixture?:boolean}):Promise<RunResult>{
  // A restricted host cannot supply Bun with procfs via bubblewrap. Docker provides
  // its own PID/mount namespaces. Never bind host /proc or fall back to host execution.
  if(!existsSync("/var/run/docker.sock"))throw new Error("Nested OpenCode isolation requires a reachable local Docker daemon; no host execution fallback.");
  const docker=executable("docker"),uid=process.getuid?.(),gid=process.getgid?.();
  if(uid===undefined||gid===undefined||uid===0)throw new Error("Docker worker requires a non-root supervisor UID.");
  const name="forge-"+scratch.split("/").pop()!;
  const imageName=dockerImage();
  const image=await runner(docker,[...dockerSocket,"image","inspect",imageName],root,15000);
  if(image.code!==0){
    const pull=await runner(docker,[...dockerSocket,"pull",imageName],root,180000);
    if(pull.code!==0||pull.timedOut)throw new Error("Local Docker image unavailable: "+runtimeDiagnostic(pull));
  }
  const argv=dockerSandboxArgs(root,scratch,command,args,{...opts,uid,gid,name});
  try{return await runner(docker,argv,root,timeout);}
  finally{
    // docker run --rm handles normal exit; explicitly remove on interrupted CLI.
    await runner(docker,[...dockerSocket,"rm","-f",name],root,15000).catch(()=>undefined);
  }
}
export async function isolatedRun(runner:typeof run,command:string,args:string[],workspace:string,timeout:number,options:{network?:boolean;provider?:string;readonly?:boolean;diagnostic?:boolean;fixtureUrl?:string}={}):Promise<RunResult>{
  const bwrap=bwrapPath(),root=workspacePath(workspace),scratch=mkdtempSync(join(tmpdir(),"forge-isolated-"));
  try{
    const model=command==="opencode";let opencode:string|undefined;
    if(model){
      opencode=executable("opencode");
      if(!insideSystem(opencode)){
        // The standalone executable can be bound without exposing a home or global node_modules tree.
        const magic=readFileSync(opencode).subarray(0,4);
        if(!magic.equals(Buffer.from([0x7f,0x45,0x4c,0x46])))throw new Error("Install the standalone Linux OpenCode binary for strict mode.");
      }
      const authPath=join(process.env.XDG_DATA_HOME??join(homedir(),".local","share"),"opencode","auth.json");
      let stored:unknown;if(!options.diagnostic&&existsSync(authPath))stored=JSON.parse(readFileSync(authPath,"utf8"));
      const id=options.provider??"";
      const credential=options.fixtureUrl?{type:"api",key:"forge-ci-not-a-real-key"}:options.diagnostic?undefined:providerCredential(id,process.env,stored);
      if(!credential&&!options.diagnostic)throw new Error("Strict mode needs a scoped API key for provider "+id+". OAuth or account credentials are not copied.");
      const authDir=join(scratch,".local/share/opencode");mkdirSync(authDir,{recursive:true,mode:0o700});
      writeFileSync(join(authDir,"auth.json"),JSON.stringify(credential?{[id]:credential}:{}),{mode:0o600});
      const cfgDir=join(scratch,".config/opencode");mkdirSync(cfgDir,{recursive:true,mode:0o700});
      writeFileSync(join(cfgDir,"opencode.json"),JSON.stringify({permission:{external_directory:"deny",edit:options.readonly?"deny":"allow",bash:options.readonly?"deny":"allow"},mcp:{},...(options.fixtureUrl?{provider:{fixture:{npm:"@ai-sdk/openai-compatible",name:"Forge CI fixture",options:{baseURL:options.fixtureUrl,apiKey:"forge-ci-not-a-real-key"},models:{smoke:{name:"Smoke"}}}},model:"fixture/smoke",small_model:"fixture/smoke",autoupdate:false}: {})}),{mode:0o600});
    }
    const mapped=args.map((a,i)=>i>0&&args[i-1]==="--dir"&&a===workspace?"/workspace":a);
    const nodeRoot=nodeRuntime();
    const mode=await selectProcMode(proc=>runner(bwrap,[...sandboxArgs(root,scratch,options.network===true,false,undefined,nodeRoot,proc),"/bin/sh","-c",'test ! -e /run/docker.sock && test "$HOME" = /home/forge && test -z "$GH_TOKEN$GITHUB_TOKEN$VERCEL_TOKEN$FORGE_GC_TOKEN" && ! touch /workspace/.git/forge-probe'],root,15000));
    if(mode==="empty")return await dockerRun(runner,root,scratch,command,mapped,timeout,{network:options.network===true,readonly:options.readonly===true,opencode,fixture:!!options.fixtureUrl});
    const mount=sandboxArgs(root,scratch,options.network===true,model,opencode,nodeRoot,mode);
    // Read-only review/planning cannot write the checkout, even if project permissions are overridden.
    if(options.readonly){const i=mount.indexOf("--bind");mount[i]="--ro-bind";}
    const executablePath=model?(insideSystem(opencode!)?opencode!:"/forge-bin/opencode"):command;
    return await runner(bwrap,[...mount,executablePath,...mapped],root,timeout);
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
export async function isolationProbe(runner:typeof run,workspace:string){
  const r=await isolatedRun(runner,"/bin/sh",["-c","test \"$HOME\" = /home/forge && test ! -e /run/docker.sock && test -d /workspace/.git && test -r /proc/self/maps && node --version && git --version && test -z \"$GH_TOKEN$GITHUB_TOKEN$VERCEL_TOKEN$FORGE_GC_TOKEN\" && ! touch /workspace/.git/forge-probe"],resolve(workspace),15000);
  if(r.code!==0||r.timedOut)throw new Error("Strict isolation probe failed: "+r.output.slice(-1000));
}

export function runtimeDiagnostic(r:RunResult):string{
  // Preserve actionable infrastructure errors, without persisting arbitrary model
  // output, environment dumps, credentials, prompts or repository contents.
  const raw=r.output;
  const checks:[RegExp,string][]=[
    [/bwrap:.*(?:permission denied|operation not permitted|read-only file system)/i,"Bubblewrap mount or permission failure"],
    [/\/proc\/self\/exe|\/proc\/[0-9]+\/exe/i,"OpenCode runtime requires a process executable link in procfs"],
    [/\/proc\/self\/(?:maps|fd)|\/proc\/[0-9]+\/(?:maps|fd)/i,"OpenCode runtime requires process metadata in procfs"],
    [/read-only file system|EROFS/i,"Runtime attempted to write to a read-only mount"],
    [/could not resolve|ENOTFOUND|EAI_AGAIN|DNS/i,"Network name resolution failed"],
    [/certificate|UNABLE_TO_VERIFY|SELF_SIGNED_CERT/i,"TLS certificate verification failed"],
    [/no space left|ENOSPC/i,"Storage capacity exhausted"],
    [/exec format error|cannot execute binary|GLIBC_/i,"Executable or system-library incompatibility"],
    [/no such file or directory|ENOENT/i,"Required runtime file or executable not found"],
    [/segmentation fault|SIGSEGV|SIGABRT|panic(?:\(|:)|fatal error/i,"Runtime crashed"],
    [/unknown option|unknown argument|unrecognized option/i,"OpenCode CLI argument incompatible"],
    [/permission denied|EACCES/i,"Runtime filesystem permission denied"]
  ];
  const matched=checks.find(([pattern])=>pattern.test(raw));
  return "exit="+r.code+"; timedOut="+r.timedOut+"; outputChars="+raw.length+"; "+(matched?matched[1]:"No recognized infrastructure diagnostic; use the local no-model runtime doctor.");
}
export async function modelRuntimeProbe(runner:typeof run,workspace:string){
  const base=resolve(workspace);
  const version=await isolatedRun(runner,"opencode",["--version"],base,15000,{network:true,readonly:true,diagnostic:true});
  if(version.code!==0||version.timedOut||!version.output.trim())throw new Error("Isolated OpenCode version failed: "+runtimeDiagnostic(version)+(process.env.FORGE_CI_RUNTIME_DIAGNOSTICS==="1"?"\nCredential-free CI startup output: "+version.output.slice(-2000):""));
  const help=await isolatedRun(runner,"opencode",["run","--help"],base,15000,{network:true,readonly:true,diagnostic:true});
  if(help.code!==0||help.timedOut||!help.output.includes("--format"))throw new Error("Isolated OpenCode run initialization failed: "+runtimeDiagnostic(help)+(process.env.FORGE_CI_RUNTIME_DIAGNOSTICS==="1"?"\nCredential-free CI startup output: "+help.output.slice(-2000):""));
  return "Isolated OpenCode executable and run command available; no model called.";
}

export async function runtimeSmoke(runner:typeof run,workspace:string,url:string){
  const u=new URL(url);
  if(u.protocol!=="http:"||u.hostname!=="127.0.0.1"||!u.port||u.pathname!=="/v1"||u.username||u.password||u.search||u.hash)throw new Error("Fixture must use local loopback HTTP /v1.");
  const r=await isolatedRun(runner,"opencode",["run","--format","json","--model","fixture/smoke","--agent","plan","--dir",workspace,"Return one JSON task."],workspace,90000,{network:true,readonly:true,diagnostic:true,provider:"fixture",fixtureUrl:url});
  if(r.code!==0||r.timedOut||!r.events?.text.includes("CI-only runtime smoke"))throw new Error("Real isolated fixture failed: "+runtimeDiagnostic(r)+"\nFixture-only output: "+r.output.slice(-3000));
  return "Real isolated model fixture passed.";
}
