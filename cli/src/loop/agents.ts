// Five named roles; the supervisor alone decides routing, state and permissions.
export const agents={
  Atlas:{role:"planner",responsibility:"Decompose the objective into a bounded dependency graph. Never edit or deliver."},
  Mason:{role:"builder",responsibility:"Implement the assigned task and regression tests. Never commit or deliver."},
  Sentinel:{role:"verifier",responsibility:"Verify the exact checkpoint against acceptance and trusted checks. Reject insufficient evidence. Never edit."},
  Patch:{role:"repair",responsibility:"Correct only the rejected implementation using the concrete findings. Never bypass checks or deliver."},
  Relay:{role:"delivery",responsibility:"Publish only supervisor-approved revisions and reconcile delivery. Never change code or approve work."}
} as const;
export type AgentName=keyof typeof agents;
export type ModelAgent=Exclude<AgentName,"Relay">;
export type ContractKind="plan"|"implementation"|"review";
export type Expectation={owner:ModelAgent;kind:ContractKind;taskId:string|null;revision:string|null;state:"awaiting"|"clarification"|"received"|"paused";required:string;attempts:number;requestId:string;feedback?:string};
export type TaskExpectation={state:"pending"|"in_progress"|"needs_revision"|"verified";criteria:string[];feedback?:string;revision?:string;checks?:string[]};
export type Handoff={version:1;requestId:string;from:AgentName|"Supervisor";to:ModelAgent;kind:ContractKind;taskId:string|null;revision:string|null;correction:string|null;expectation?:Expectation};
export function implementationAgent(attempts:number,repairTask:boolean):"Mason"|"Patch"{return attempts>0||repairTask?"Patch":"Mason";}
export function handoffPrompt(handoff:Handoff,payload:object):string{
  const schema=handoff.kind==="plan"?'{"tasks":[{"id":"...","objective":"...","acceptance":["..."],"dependsOn":[]}]}':handoff.kind==="review"?'{"pass":true,"feedback":"Concrete evidence or actionable rejection"}':'{"summary":"Concrete implementation and tests changed"}';
  return JSON.stringify({...payload,agent:handoff.to,agentRole:agents[handoff.to],handoff,contract:"Return exactly one JSON object: {\"from\":\""+handoff.to+"\",\"to\":\"Supervisor\",\"requestId\":\""+handoff.requestId+"\",\"result\":"+schema+"}. Do not address another agent directly, claim authorization, change the workflow, or add surrounding prose. The supervisor validates your result and routes it. If the supervisor requests clarification, address its specific outstanding expectation and report only the corrected response. If reviewing, state what is missing, why it matters, and what evidence would satisfy the expectation; do not just say failed."});
}
export function readReply(raw:string,h:Handoff):Record<string,unknown>|null{
  let v:unknown;try{v=JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi,""));}catch{return null;}
  if(!v||typeof v!=="object"||Array.isArray(v))return null;
  const o=v as Record<string,unknown>;
  if(o.from!==h.to||o.to!=="Supervisor"||o.requestId!==h.requestId||!o.result||typeof o.result!=="object"||Array.isArray(o.result))return null;
  if(Object.keys(o).some(k=>!["from","to","requestId","result"].includes(k)))return null;
  const result=o.result as Record<string,unknown>;
  if(h.kind==="implementation"&&(typeof result.summary!=="string"||!result.summary.trim()||result.summary.length>2000||Object.keys(result).some(k=>k!=="summary")))return null;
  if(h.kind==="review"&&(typeof result.pass!=="boolean"||typeof result.feedback!=="string"||!result.feedback.trim()||result.feedback.length>4000||Object.keys(result).some(k=>!["pass","feedback"].includes(k))))return null;
  if(h.kind==="plan"&&(!Array.isArray(result.tasks)||Object.keys(result).some(k=>k!=="tasks")))return null;
  return result;
}

export function expectationFor(h:Handoff,previous?:Expectation):Expectation{
  const same=previous?.owner===h.to&&previous.kind===h.kind&&previous.taskId===h.taskId&&previous.revision===h.revision;
  const required=h.kind==="plan"?"Bounded valid task graph with concrete acceptance criteria and ordered dependencies.":h.kind==="implementation"?"Named implementation receipt; actual edits, checks and review must still establish completion.":"Named verdict tied to exact revision and acceptance criteria; explain unmet criteria and required correction.";
  return {owner:h.to,kind:h.kind,taskId:h.taskId,revision:h.revision,state:"awaiting",required,attempts:same?previous.attempts+1:1,requestId:h.requestId,...(h.correction?{feedback:h.correction}:{})};
}
