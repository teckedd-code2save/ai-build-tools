import { describe, it, expect } from "vitest";
import { candidates, unavailable, parseEvents, Store } from "../loop/core.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const models=[{id:"deepseek/flash",reserveUsd:0.02,roles:["build","review"] as ("build"|"review")[]},{id:"google/flash",reserveUsd:0.02,roles:["build","review"] as ("build"|"review")[]},{id:"openai/coding",reserveUsd:0,roles:["build","review"] as ("build"|"review")[]}];
describe("Forge Loop routing",()=>{
  it("skips exhausted providers while preserving other providers",()=>{
    expect(unavailable("API 429 subscription quota exhausted")).toBe(true);
    expect(candidates(models,"build",{deepseek:200},100).map(x=>x.id)).toEqual(["google/flash","openai/coding"]);
    expect(candidates(models,"build",{deepseek:200},300)).toEqual(models);
  });
  it("uses an independent review provider",()=>expect(candidates(models,"review",{},100,"deepseek")).toEqual(models.slice(1)));
  it("does not treat ordinary test failures as provider failures",()=>expect(unavailable("assertion failed")).toBe(false));
  it("does not invent missing cost",()=>expect(parseEvents('{"type":"text","part":{"text":"done"}}').accounted).toBe(false));
  it("persists a reservation and cooldown across reopen",()=>{
    const dir=mkdtempSync(join(tmpdir(),"forge-loop-"));
    try{
      const s=new Store(dir);s.cool("deepseek/flash");s.db.close();
      const t=new Store(dir);expect(t.cooldowns().deepseek).toBeGreaterThan(Date.now());t.db.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
