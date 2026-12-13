import { describe,it,expect } from "vitest";
import { renderDashboard } from "../loop/tui.js";
import { type Goal } from "../loop/core.js";
describe("Forge Loop terminal console",()=>{
  it("renders empty state and exposes its objective entry point",()=>{
    const screen=renderDashboard({goals:[],selected:0,workspace:"/data/work",policy:"/data/policy",models:[],usage:{month:"2026-12",goals:[],providerCooldowns:{}},events:[],active:false,notice:"Ready"},80,24);
    expect(screen).toContain("FORGE LOOP");
    expect(screen).toContain("Press n");
    expect(screen).toContain("Worker: stopped");
    expect(screen).toContain("No valid policy");
  });
  it("renders persisted activity and strips terminal control characters",()=>{
    const goal={id:"abcdef123",objective:"Repair \x1b[2Jcost accounting",status:"running",attempts:1,config:{maxAttempts:3}} as Goal;
    const screen=renderDashboard({goals:[goal],selected:0,workspace:"/data/work",policy:"/data/policy",models:["deepseek/flash"],usage:{month:"2026-12",goals:[{reservedOrObservedUsd:0.11,unknownCalls:1}],providerCooldowns:{}},events:[{at:0,kind:"model-start",detail:"deepseek/flash"}],active:true,notice:"Ready"},90,30);
    expect(screen).toContain("running");
    expect(screen).toContain("$0.110");
    expect(screen).toContain("model-start");
    expect(screen).not.toContain("\x1b");
  });
});
