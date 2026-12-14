import { describe,it,expect } from "vitest";
import { parseInput,formatUsage,helpText } from "../loop/tui.js";
describe("Forge Loop prompt console",()=>{
  it("treats plain text as objectives and slash commands as inspection",()=>{
    expect(parseInput("Repair cost accounting")).toEqual({kind:"objective",name:"",argument:"Repair cost accounting"});
    expect(parseInput("/history abcd")).toEqual({kind:"command",name:"history",argument:"abcd"});
    expect(parseInput("   ")).toBeNull();
    expect(helpText).toContain("/setup");
  });
  it("reports missing usage without inventing cost",()=>{
    const text=formatUsage({month:"2026-12",goals:[{reservedOrObservedUsd:0.11,reportedUsd:0.04,unknownCalls:1}],providerCooldowns:{}}).join("\n");
    expect(text).toContain("$0.1100");
    expect(text).toContain("$0.0400");
    expect(text).toContain("1 calls without reported cost");
  });
});
