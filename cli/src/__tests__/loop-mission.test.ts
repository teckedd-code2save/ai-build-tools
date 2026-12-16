import { describe,it,expect } from "vitest";
import { parsePlan,newMission } from "../loop/mission.js";
describe("mission graph",()=>{
  const a={id:"a",objective:"Implement API",acceptance:["API tests pass"],dependsOn:[]};
  const b={id:"b",objective:"Consume API",acceptance:["Integration passes"],dependsOn:["a"]};
  it("accepts a bounded ordered dependency graph",()=>expect(parsePlan(JSON.stringify({tasks:[a,b]}))).toEqual([a,b]));
  it("rejects duplicate, cyclic, forward and missing dependencies",()=>{
    for(const tasks of [[a,a],[b,a],[{...a,dependsOn:["a"]}],[{...a,dependsOn:["missing"]}]])expect(parsePlan(JSON.stringify({tasks}))).toBeNull();
  });
  it("does not accept planner shell instructions as executable fields",()=>expect(parsePlan(JSON.stringify({tasks:[{...a,command:"arbitrary"}]}))).toEqual([a]));
  it("starts with no executed work",()=>expect(newMission()).toMatchObject({phase:"plan",tasks:[],planAttempts:0}));
});
