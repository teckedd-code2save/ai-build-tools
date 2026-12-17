import { describe,it,expect } from "vitest";
import { providerCredential,sandboxArgs,selectProcMode,runtimeDiagnostic,dockerSandboxArgs } from "../loop/isolation.js";
describe("isolation policy",()=>{
  it("copies only a selected API credential, never OAuth or deployment tokens",()=>{
    const stored={deepseek:{type:"api",key:"test"},openai:{type:"oauth",refresh:"test"},github:{type:"api",key:"not-copied"}};
    expect(providerCredential("deepseek",{},stored)).toEqual({type:"api",key:"test"});
    expect(providerCredential("openai",{},stored)).toBeUndefined();
    expect(providerCredential("deepseek",{DEEPSEEK_API_KEY:"override",GH_TOKEN:"private"},stored)).toEqual({type:"api",key:"override"});
  });
  it("mounts only the checkout and disposable home writable; denies host environment inheritance",()=>{
    const args=sandboxArgs("/checkout","/scratch",false,false);
    expect(args).toContain("--clearenv");expect(args).not.toContain("--share-net");
    expect(args).toContain("--die-with-parent");
    expect(args.slice(args.indexOf("--bind"),args.indexOf("--bind")+9)).toEqual(["--bind","/checkout","/workspace","--ro-bind","/checkout/.git","/workspace/.git","--bind","/scratch","/home/forge"]);
    expect(args).not.toContain("/run/docker.sock");expect(args).not.toContain("/data");
  });
});

describe("nested namespace support",()=>{
  const ok={code:0,output:"",timedOut:false};
  const denied={code:1,output:"bwrap: Can't mount proc on /proc: Operation not permitted",timedOut:false};
  it("prefers a fresh private procfs",async()=>{
    const modes:string[]=[];expect(await selectProcMode(async mode=>{modes.push(mode);return ok;})).toBe("private");expect(modes).toEqual(["private"]);
  });
  it("uses empty private proc only after the precise mount failure and a successful probe",async()=>{
    const modes:string[]=[];expect(await selectProcMode(async mode=>{modes.push(mode);return mode==="private"?denied:ok;})).toBe("empty");expect(modes).toEqual(["private","empty"]);
    const args=sandboxArgs("/checkout","/scratch",false,false,undefined,undefined,"empty");
    expect(args).not.toContain("--proc");expect(args.slice(args.indexOf("/proc")-1,args.indexOf("/proc")+1)).toEqual(["--tmpfs","/proc"]);expect(args).toContain("--unshare-all");
  });
  it("fails closed for unrelated errors or a failed second probe",async()=>{
    await expect(selectProcMode(async()=>({code:1,output:"namespace unavailable",timedOut:false}))).rejects.toThrow("Strict namespace probe failed");
    await expect(selectProcMode(async()=>denied)).rejects.toThrow("Strict empty-proc namespace probe failed");
    await expect(selectProcMode(async()=>({...denied,timedOut:true}))).rejects.toThrow("Strict namespace probe failed");
  });
});

describe("safe runtime diagnostics",()=>{
  it("classifies errors without recording secret-bearing raw output",()=>{
    const result=runtimeDiagnostic({code:1,timedOut:false,output:"ENOENT /proc/self/exe\nDEEPSEEK_API_KEY=secret"});
    expect(result).toContain("procfs");expect(result).toContain("exit=1");expect(result).not.toContain("secret");expect(result).not.toContain("DEEPSEEK_API_KEY");
  });
  it("does not guess an unrecognized root cause",()=>{
    expect(runtimeDiagnostic({code:1,timedOut:false,output:"opaque failure"})).toContain("No recognized infrastructure diagnostic");
  });
});

it("nested Docker worker has private procfs, no host sockets, restricted mounts and no inherited credentials",()=>{
  const args=dockerSandboxArgs("/checkout","/scratch","opencode",["--version"],{network:true,readonly:true,opencode:"/opt/opencode",uid:1000,gid:1000,name:"forge-test"});
  expect(args).toContain("--read-only");expect(args).toContain("no-new-privileges:true");expect(args).toContain("type=bind,source=/checkout,target=/workspace,readonly");expect(args).toContain("type=bind,source=/checkout/.git,target=/workspace/.git,readonly");expect(args).not.toContain("--privileged");expect(args).not.toContain("--pid");expect(args).not.toContain("host");expect(args).not.toContain("/proc");expect(args.filter(x=>x.startsWith("type=bind")).every(x=>!x.includes("docker.sock"))).toBe(true);
});
