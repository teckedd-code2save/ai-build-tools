import { describe,it,expect } from "vitest";
import { validRepository, observeCI, deliverRepository } from "../loop/delivery.js";
describe("GitHub delivery",()=>{
  it("validates repository identity",()=>{expect(validRepository("owner/repo")).toBe(true);expect(validRepository("https://github.com/owner/repo")).toBe(false);expect(validRepository("owner/..")).toBe(false);});
  it("does not accept empty or unrelated CI",async()=>{
    const target={repo:"owner/repo",base:"main",branch:"forge-loop/abc",sha:"abc",pr:"https://github.com/owner/repo/pull/1"};
    const runner=async()=>({code:0,timedOut:false,output:JSON.stringify({headRefOid:"abc",statusCheckRollup:[]})});
    expect(await observeCI(target,".",runner)).toBe("pending");
    await expect(observeCI(target,".",async()=>({code:0,timedOut:false,output:JSON.stringify({headRefOid:"wrong",statusCheckRollup:[{conclusion:"SUCCESS"}]})}))).rejects.toThrow();
  });
  it("refuses delivery to a changed branch",async()=>{
    await expect(deliverRepository({repo:"owner/repo",base:"main",branch:"forge-loop/abc"},".","fix",async()=>({code:0,timedOut:false,output:"main"}))).rejects.toThrow("branch changed");
  });
});
