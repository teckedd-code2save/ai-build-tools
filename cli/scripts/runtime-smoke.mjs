// Zero paid calls: a deliberately fake API key and loopback-only fixture.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
const cli=fileURLToPath(new URL("../dist/index.js",import.meta.url));
const root=mkdtempSync(join(tmpdir(),"forge-runtime-ci-"));
let requests=0;
const server=createServer((req,res)=>{
  if(req.method!=="POST"||!req.url?.endsWith("/chat/completions")){res.writeHead(404);res.end();return;}
  requests++;
  let body="";req.on("data",c=>body+=c);
  req.on("end",()=>{
    const parsed=JSON.parse(body);
    const content=JSON.stringify({tasks:[{id:"probe",objective:"CI-only runtime smoke",acceptance:["Fixture responded"],dependsOn:[]}]});
    const base={id:"chatcmpl-fixture",object:"chat.completion.chunk",created:1,model:parsed.model};
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
    for(const chunk of [
      {...base,choices:[{index:0,delta:{role:"assistant",content},finish_reason:null}]},
      {...base,choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}}
    ])res.write("data: "+JSON.stringify(chunk)+"\n\n");
    res.end("data: [DONE]\n\n");
  });
});
function exec(cmd,args,cwd,env){
  return new Promise((resolve,reject)=>{
    const child=spawn(cmd,args,{cwd,env,stdio:["ignore","pipe","pipe"]});
    let output="";child.stdout.on("data",c=>output+=c);child.stderr.on("data",c=>output+=c);
    const timer=setTimeout(()=>child.kill("SIGKILL"),120000);
    child.on("error",reject);child.on("close",code=>{clearTimeout(timer);resolve({code,output});});
  });
}
try{
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const workspace=join(root,"checkout");mkdirSync(workspace);
  for(const args of [["init","-b","main"],["config","user.email","ci@example.invalid"],["config","user.name","Forge CI"]]){
    const r=await exec("git",args,workspace,process.env);if(r.code!==0)throw Error(r.output);
  }
  // Use actual isolated Forge run via a bundled test entry point, not a host OpenCode substitute.
  const result=await exec(process.execPath,[cli,"loop","runtime-smoke","--workspace",workspace,"--fixture-url","http://127.0.0.1:"+server.address().port+"/v1"],workspace,process.env);
  console.log(result.output);
  if(result.code!==0||requests===0||!result.output.includes("Real isolated model fixture passed"))throw Error("Real OpenCode fixture failed; requests="+requests);
}finally{server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true});}
