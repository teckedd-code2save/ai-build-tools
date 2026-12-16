import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { run } from "./core.js";

export type RepositoryTarget={repo:string;base:string;branch:string;pr?:string;sha?:string};
export const validRepository=(s:string)=>/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)&&!s.split("/").some(p=>p==="."||p==="..");
export async function prepareRepository(repo:string,home:string,runner:typeof run=run):Promise<{workspace:string;target:RepositoryTarget}>{
  if(!validRepository(repo))throw new Error("Use /repo owner/repository.");
  const view=await runner("gh",["repo","view",repo,"--json","nameWithOwner,defaultBranchRef"],home,30000);
  if(view.code!==0||view.timedOut)throw new Error("GitHub access failed. Use gh auth login on this machine.");
  const v=JSON.parse(view.output);
  if(typeof v.nameWithOwner!=="string"||v.nameWithOwner.toLowerCase()!==repo.toLowerCase()||typeof v.defaultBranchRef?.name!=="string")throw new Error("Repository identity could not be confirmed.");
  const branch="forge-loop/"+randomUUID();
  const root=join(home,"workspaces");mkdirSync(root,{recursive:true,mode:0o700});
  const workspace=join(root,branch.split("/")[1]);
  const clone=await runner("gh",["repo","clone",v.nameWithOwner,workspace,"--","--branch",v.defaultBranchRef.name],home,120000);
  if(clone.code!==0||clone.timedOut)throw new Error("GitHub clone failed.");
  const switched=await runner("git",["switch","-c",branch],workspace,15000);
  if(switched.code!==0||switched.timedOut)throw new Error("Could not create objective branch.");
  return {workspace,target:{repo:v.nameWithOwner,base:v.defaultBranchRef.name,branch}};
}
// Inspect the actual deliverable, not agent claims or harness-installed skills.
export async function changedFiles(target:RepositoryTarget,workspace:string,runner:typeof run=run):Promise<string[]>{
  const get=async(args:string[])=>{
    const r=await runner("git",args,workspace,30000);
    if(r.code!==0||r.timedOut)throw new Error("Could not inspect repository changes.");
    return r.output.split("\x00").filter(Boolean);
  };
  const paths=[...await get(["diff","--name-only","-z","origin/"+target.base,"--",".",":(exclude).opencode/skills/**"]),...await get(["ls-files","--others","--exclude-standard","-z","--",".",":(exclude).opencode/skills/**"])];
  return [...new Set(paths)].filter(p=>!p.startsWith(".opencode/skills/")).sort();
}
export async function deliverRepository(target:RepositoryTarget,workspace:string,objective:string,runner:typeof run=run,draft=false):Promise<RepositoryTarget>{
  if(!validRepository(target.repo)||!/^forge-loop\/[a-f0-9-]+$/.test(target.branch))throw new Error("Unapproved delivery target.");
  const execute=async(cmd:string,args:string[])=>{
    const r=await runner(cmd,args,workspace,120000);
    if(r.code!==0||r.timedOut)throw new Error("Delivery command failed: "+cmd+" "+args[0]+". Inspect local workspace before retrying.");
    return r.output.trim();
  };
  if(await execute("git",["branch","--show-current"])!==target.branch)throw new Error("Objective branch changed.");
  const origin=await execute("git",["remote","get-url","origin"]);
  const allowed=["https://github.com/"+target.repo,"https://github.com/"+target.repo+".git","git@github.com:"+target.repo+".git","git@github.com:"+target.repo,"ssh://git@github.com/"+target.repo+".git"];
  if(!allowed.some(x=>x.toLowerCase()===origin.toLowerCase()))throw new Error("GitHub origin changed; refusing delivery.");
  const status=await execute("git",["status","--porcelain","-z","--untracked-files=all"]);
  if(/(?:^|[\/\s])(?:\.env(?:[.\x00]|$)|id_rsa|id_ed25519|[^/\x00]+\.(?:pem|p12|key)(?:\x00|$))/i.test(status))throw new Error("Possible secret file in changes; refusing delivery.");
  // Exclude harness-installed skill files from the product commit.
  await execute("git",["add","-A","--",".",":(exclude).opencode/skills/**"]);
  const staged=await execute("git",["diff","--cached","--name-only"]);
  if(staged)await execute("git",["commit","-m","Forge Loop: "+objective.replace(/[\r\n]/g," ").slice(0,100)]);
  const sha=await execute("git",["rev-parse","HEAD"]);
  const delta=await execute("git",["rev-list","--count","origin/"+target.base+"..HEAD"]);
  if(Number(delta)<1)throw new Error("No repository changes to deliver.");
  await execute("git",["push","origin","HEAD:refs/heads/"+target.branch]);
  const existing=await runner("gh",["pr","view",target.branch,"--repo",target.repo,"--json","url,state,headRefOid"],workspace,30000);
  let pr:string;
  if(existing.code===0&&!existing.timedOut){
    const p=JSON.parse(existing.output);if(p.state!=="OPEN"||p.headRefOid!==sha)throw new Error("Existing pull request does not match delivered revision.");pr=p.url;
  }else{
    pr=await execute("gh",["pr","create","--repo",target.repo,"--head",target.branch,"--base",target.base,"--title",objective.replace(/[\r\n]/g," ").slice(0,100),"--body",draft?"Forge Loop recovered implementation. Local checks passed; model review is unresolved. Human review is required; do not merge as verified.":"Forge Loop objective. Local checks and model review completed; CI and human review remain required.",...(draft?["--draft"]:[])]);
  }
  if(!pr.startsWith("https://github.com/"+target.repo+"/pull/"))throw new Error("Could not verify pull request URL.");
  return {...target,sha,pr};
}
export async function observeCI(target:RepositoryTarget,workspace:string,runner:typeof run=run):Promise<"pending"|"passed"|"failed">{
  if(!target.pr||!target.sha)throw new Error("Missing delivered revision.");
  const r=await runner("gh",["pr","view",target.pr,"--repo",target.repo,"--json","headRefOid,statusCheckRollup"],workspace,30000);
  if(r.code!==0||r.timedOut)return "pending";
  const v=JSON.parse(r.output);
  if(v.headRefOid!==target.sha)throw new Error("PR head changed; refusing to accept unrelated CI.");
  const checks=v.statusCheckRollup;
  if(!Array.isArray(checks)||!checks.length)return "pending";
  if(checks.some(c=>["FAILURE","CANCELLED","TIMED_OUT","ACTION_REQUIRED","STARTUP_FAILURE","ERROR"].includes(c.conclusion??c.state)))return "failed";
  if(checks.every(c=>["SUCCESS","NEUTRAL","SKIPPED"].includes(c.conclusion??c.state)))return "passed";
  return "pending";
}
