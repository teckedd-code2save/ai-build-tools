import { run } from "./core.js";

type Interactive=(command:string,args:string[],env?:NodeJS.ProcessEnv)=>Promise<void>;
export const deviceLoginArgs=["auth","login","--hostname","github.com","--git-protocol","https","--web"];
export async function connectGitHub(options:{cwd:string;interactive:Interactive;say:(...lines:string[])=>void;method?:"device"|"token";runner?:typeof run}):Promise<boolean>{
  const {cwd,interactive,say,method="device",runner=run}=options;
  async function authenticated(){
    try{
      const result=await runner("gh",["api","--hostname","github.com","user","--jq",".login"],cwd,20000);
      const login=result.output.trim();
      return result.code===0&&!result.timedOut&&/^[A-Za-z0-9-]{1,39}$/.test(login)?login:null;
    }catch{return null;}
  }
  let login=await authenticated();
  if(!login){
    try{
      const version=await runner("gh",["--version"],cwd,10000);
      if(version.code!==0||version.timedOut)throw new Error("GitHub CLI unavailable");
    }catch{say("GitHub CLI is unavailable. Install the official gh client on this machine before connecting.");return false;}
    if(method==="device"){
      say("GitHub device sign-in","Open https://github.com/login/device on your phone or computer when the code appears. Keep this terminal open. No remote browser is needed.");
    }else{
      say("GitHub credential sign-in","Use GitHub's own token creation page: https://github.com/settings/tokens","Choose Paste an authentication token in the GitHub CLI prompt. Use a short-lived credential with only the necessary permissions. Never put a token in a Forge prompt, slash command, log or chat.");
    }
    try{
      await interactive("gh",method==="device"?[...deviceLoginArgs]:["auth","login","--hostname","github.com","--git-protocol","https"],method==="device"&&process.platform!=="win32"?{GH_BROWSER:"true",BROWSER:"true"}:undefined);
    }catch{
      // GitHub may have authorized the account even if the CLI exited abnormally.
      login=await authenticated();
      if(!login){
        say("GitHub sign-in did not complete. Your other Forge work remains available.");
        try{
          const probe=await runner("gh",["api","--hostname","github.com","rate_limit","--jq",".rate.limit"],cwd,15000);
          say(probe.code===0&&!probe.timedOut?"GitHub API is reachable; account authorization still needs to complete.":"GitHub API probe failed; connectivity or authentication may be blocking access.");
        }catch{say("GitHub API probe could not run.");}
        if(method==="device")say("Retry with /connect github, or use /connect github token for GitHub CLI's native credential prompt.");
        else say("Retry with /connect github after checking your GitHub account and network.");
        return false;
      }
    }
    login=login??await authenticated();
  }
  if(!login){say("GitHub sign-in was not verified. Retry /connect github.");return false;}
  try{
    await interactive("gh",["auth","setup-git","--hostname","github.com"]);
  }catch{say("GitHub account verified as "+login+", but Git credential setup failed. Retry /connect github to repair it.");return false;}
  say("GitHub connected as "+login+". Git credential helper configured.","Use /repo owner/name to select a delivery repository.");
  return true;
}
