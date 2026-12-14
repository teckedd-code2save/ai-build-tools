import { describe,it,expect } from "vitest";
import { parseInput,formatUsage,helpText,workspaceRoot,isEngineeringRequest,remoteEndpoint } from "../loop/tui.js";
import { mkdtempSync,mkdirSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
describe("Forge Loop prompt console",()=>{
  it("accepts HTTPS MCP endpoints but rejects embedded credentials",()=>{
    expect(remoteEndpoint("https://example.com/mcp")).toBe("https://example.com/mcp");
    expect(()=>remoteEndpoint("https://user:secret@example.com/mcp")).toThrow();
    expect(()=>remoteEndpoint("http://example.com/mcp")).toThrow();
  });
  it("resolves nested checkouts and distinguishes questions from engineering work",()=>{
    const root=mkdtempSync(join(tmpdir(),"forge-root-"));
    try{mkdirSync(join(root,".git"));mkdirSync(join(root,"cli"));expect(workspaceRoot(join(root,"cli"))).toBe(root);expect(isEngineeringRequest("Get me the latest news on AI")).toBe(false);expect(isEngineeringRequest("Fix the Forge cost accounting bug")).toBe(true);}finally{rmSync(root,{recursive:true,force:true});}
  });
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
