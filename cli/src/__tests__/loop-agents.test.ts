import {describe,it,expect} from "vitest";
import {agents,handoffPrompt,readReply,implementationAgent,expectationFor,type Handoff} from "../loop/agents.js";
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
