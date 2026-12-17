import {describe,it,expect} from "vitest";
import {agents,handoffPrompt,readReply,implementationAgent,expectationFor,validateFindings,progress,modelOrder,remember,type Handoff} from "../loop/agents.js";
describe("named agent protocol",()=>{
  const h:Handoff={version:1,requestId:"g:1",from:"Supervisor",to:"Sentinel",kind:"review",taskId:"a",revision:"abc",correction:null};
  it("defines exactly five named roles and routes repeat work to Patch",()=>{
    expect(Object.keys(agents)).toEqual(["Atlas","Mason","Sentinel","Patch","Relay"]);
    expect(implementationAgent(0,false)).toBe("Mason");expect(implementationAgent(1,false)).toBe("Patch");expect(implementationAgent(0,true)).toBe("Patch");
  });
  it("rejects spoofed senders, recipients, stale replies and false boolean approvals",()=>{
    const valid={from:"Sentinel",to:"Supervisor",requestId:"g:1",result:{pass:true,feedback:"verified tests"}};
    expect(readReply(JSON.stringify(valid),h)).toEqual(valid.result);
    for(const reply of [{...valid,from:"Mason"},{...valid,to:"Relay"},{...valid,requestId:"g:0"},{...valid,result:{pass:"true",feedback:"yes"}},{...valid,result:{pass:true,feedback:""}},{...valid,next:"Relay"}])expect(readReply(JSON.stringify(reply),h)).toBeNull();
    expect(JSON.parse(handoffPrompt(h,{objective:"test"})).agent).toBe("Sentinel");
  });
});

it("keeps the outstanding expectation across a clarification with a new correlation ID",()=>{
  const h:Handoff={version:1,requestId:"m:1",from:"Supervisor",to:"Sentinel",kind:"review",taskId:"a",revision:"abc",correction:null};
  const previous=expectationFor(h);previous.state="clarification";previous.feedback="Explain missing evidence";
  const next=expectationFor({...h,requestId:"m:2",correction:previous.feedback},previous);
  expect(next).toMatchObject({owner:"Sentinel",state:"awaiting",attempts:2,feedback:"Explain missing evidence",requestId:"m:2"});
  expect(expectationFor({...h,revision:"new"},previous).attempts).toBe(1);
});

it("requires exactly one truthful-shaped criterion verdict and concrete correction",()=>{
  const criteria=[{id:"a:1",requirement:"test"},{id:"a:2",requirement:"auth"}];
  const met={id:"a:1",status:"met",evidence:"assertion passed",paths:["test.ts"],correction:""};
  const unmet={id:"a:2",status:"unmet",evidence:"anonymous access",paths:["api.ts"],correction:"require auth and test 401"};
  const result={pass:false,findings:[met,unmet]};
  const before=validateFindings(result,criteria)!;expect(before).toHaveLength(2);
  for(const bad of [{...result,pass:true},{...result,findings:[met]},{...result,findings:[met,met]},{...result,findings:[met,{...unmet,correction:""}]},{...result,findings:[{...met,paths:["../secret"]},unmet]}])expect(validateFindings(bad,criteria)).toBeNull();
  const after=validateFindings({pass:true,findings:[met,{...unmet,status:"met",correction:""}]},criteria)!;
  expect(progress(before,after)).toBe("improved");expect(progress(before,before)).toBe("unchanged");expect(progress(after,before)).toBe("regressed");
});
it("chooses low reservation cost first and an authorized alternative on escalation",()=>{
  const models=[{id:"pro",reserveUsd:.08},{id:"flash",reserveUsd:.03}];
  expect(modelOrder(models,false).map(m=>m.id)).toEqual(["flash","pro"]);
  expect(modelOrder(models,true,"pro").map(m=>m.id)).toEqual(["flash","pro"]);
  expect(modelOrder(models,true,"flash").map(m=>m.id)).toEqual(["pro","flash"]);
  expect(models[0].id).toBe("pro");
});
it("bounds decision memory",()=>{
  let records:Parameters<typeof remember>[0]=[];
  for(let i=0;i<20;i++)records=remember(records,{agent:"Sentinel",revision:"sha",kind:"review",detail:String(i),at:i});
  expect(records).toHaveLength(12);expect(records?.[0].detail).toBe("8");
});
