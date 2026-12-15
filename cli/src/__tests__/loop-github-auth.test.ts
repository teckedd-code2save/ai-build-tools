import { describe,it,expect } from "vitest";
import { connectGitHub } from "../loop/github-auth.js";
describe("GitHub connection recovery",()=>{
  it("uses explicit device flow, verifies account, and installs the credential helper",async()=>{
    let authed=false;const calls:string[][]=[];const messages:string[]=[];
    const ok=(output:string)=>({code:0,timedOut:false,output});
    const result=await connectGitHub({cwd:".",say:(...s)=>messages.push(...s),runner:async(_cmd,args)=>args[0]==="--version"?ok("gh version 2"):authed?ok("test-user"):{code:1,timedOut:false,output:"not logged in"},interactive:async(_cmd,args,env)=>{calls.push(args);if(args[1]==="login"){expect(args).toContain("--web");if(process.platform!=="win32")expect(env?.GH_BROWSER).toBe("true");authed=true;}}});
    expect(result).toBe(true);expect(calls[1]).toContain("setup-git");expect(messages.join(" ")).toContain("test-user");
  });
  it("does not claim success when device authorization fails",async()=>{
    const messages:string[]=[];const result=await connectGitHub({cwd:".",say:(...s)=>messages.push(...s),runner:async(_cmd,args)=>({code:args[0]==="--version"?0:1,timedOut:false,output:""}),interactive:async()=>{throw new Error("request_failed");}});
    expect(result).toBe(false);expect(messages.join(" ")).toContain("/connect github token");expect(messages.join(" ")).not.toContain("GitHub connected as");
  });
  it("repairs git setup without forcing an existing user to sign in again",async()=>{
    const calls:string[][]=[];const result=await connectGitHub({cwd:".",say:()=>{},runner:async()=>({code:0,timedOut:false,output:"existing-user"}),interactive:async(_cmd,args)=>{calls.push(args);}});
    expect(result).toBe(true);expect(calls).toEqual([["auth","setup-git","--hostname","github.com"]]);
  });
});
