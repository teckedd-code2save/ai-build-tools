import { describe,it,expect } from "vitest";
import { providerCredential,sandboxArgs } from "../loop/isolation.js";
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
