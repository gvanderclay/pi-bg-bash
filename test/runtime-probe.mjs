// Exercise the installed Pi with deterministic in-process responses and no network.
// node test/runtime-probe.mjs [path to an alternate Pi node_modules]
import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {fixture, toolCall, until, version} from "./runtime.mjs";
import {parallelJobs} from "./parallel.mjs";

const {HOLDS_KEY} = await import("../src/holds.ts");
const {processPort,setProcessPort} = await import("../src/port.ts");
const {outputState,pumpOutput} = await import("../src/watch-events.ts");

test("Pi " + version + " codemode.only declares native watch and excludes it from callable tools; observer does not transform context",async()=>{
  let callable;
  const f=await fixture(pi=>{
    pi.registerTool({name:"probe_native",label:"probe",description:"fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async(_id,_params,_signal,_update,ctx)=>{callable=ctx.tools.map(tool=>tool.name);return{content:[{type:"text",text:"probe complete"}],details:undefined};}});
  },n=>n===1?[toolCall("probe_native","probe-1",{})]:[]);
  try {
    await f.session.prompt("local fixture");
    const names=(f.requests[0].tools??f.requests[0].messages.flatMap(message=>message.toolsAdded??[])).map(tool=>tool.name);
    assert.ok(names.includes("bash_watch"));assert.ok(!names.includes("bash"));
    assert.ok(!callable.includes("bash_watch"));assert.ok(callable.includes("bash"));
    assert.equal(f.requests.length,2);
    assert.ok(JSON.stringify(f.requests[1].messages).includes("probe complete"));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("a successful automatic retry restores completion wakes without a user prompt", async () => {
  const f = await fixture(undefined, n => {
    if (n === 1) return new Error("503 Service Unavailable");
    if (n === 2) return [toolCall("codemode", "retry-launch", {
      code: 'text(await tools.bash({command:"echo recovered",background:true}));',
    })];
    return [];
  }, () => ({retry:{enabled:true,maxRetries:1,baseDelayMs:1}}));
  try {
    await f.session.prompt("transient failure");
    await until(() => f.requests.some(request => JSON.stringify(request.messages).includes("Background task bg-1 finished")), "post-retry completion");
    await f.session.agent.waitForIdle();
    assert.equal(f.session.messages.filter(m => m.customType === "pi-bg-bash").length, 1);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for(const boundary of ["agent_before_settle","agent_settled"]) {
  test("Pi " + version + " triggerTurn steering at "+boundary+" starts a new request",async()=>{
    let sent=false;
    const f=await fixture(pi=>{
      pi.on(boundary,()=>{if(sent)return;sent=true;pi.sendMessage({customType:"fixture-wake",content:"settle-window wake",display:false},{deliverAs:"steer",triggerTurn:true});});
    });
    try {
      await f.session.prompt("first fixture");
      await until(()=>f.requests.length===2,"settle window wake");
      await f.session.agent.waitForIdle();
      assert.equal(f.requests.length,2);
      assert.ok(JSON.stringify(f.requests[1].messages).includes("settle-window wake"));
      assert.deepEqual(f.errors,[]);
    }finally{await f.close();}
  });
}

test("Pi " + version + " nested bash deny hook prevents both process and atomic hold",async()=>{
  let denied=0;
  const f=await fixture(pi=>{
    pi.on("tool_call",event=>{if(event.toolName==="bash"){denied++;return{block:true,reason:"fixture deny original bash command"};}});
  },n=>n===1?[toolCall("codemode","deny-code",{code:'text(await tools.bash({command:"echo should-not-run",background:true,hold:true}));'})]:[]);
  try {
    await f.session.prompt("deny fixture");
    assert.equal(denied,1);
    assert.equal(f.registry.tasks.size,0);
    assert.equal(globalThis[HOLDS_KEY],undefined);
    assert.ok(JSON.stringify(f.requests[1].messages).includes("fixture deny"));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("Pi " + version + " codemode nested successful kill releases atomic hold after normal observed run",async()=>{
  let hostId;
  const f=await fixture(pi=>{
    pi.on("session_start",(_event,ctx)=>{hostId=ctx.sessionManager.getSessionId();globalThis[HOLDS_KEY]={version:1,hosts:new Map([[hostId,new Map([["fixture","runtime"]])]]),holds:new Map()};});
  },n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch-code",{code:'text(await tools.bash({command:"echo ready; sleep 60",background:true,hold:true}));'})];
    if(n===2)return[toolCall("bash_watch","watch-native",{id})];
    if(n===3)return[toolCall("codemode","kill-code",{code:`text(await tools.bash_kill({id:${JSON.stringify(id)}}));`})];
    return[];
  });
  try {
    await f.session.prompt("held fixture");
    const task=[...f.registry.tasks.values()][0];
    assert.equal(task.killCallId,"kill-code");
    assert.equal(task.terminalObserved,true);
    assert.equal(globalThis[HOLDS_KEY].holds.get(hostId).get(task.holdId).ready,true);
    assert.ok(!f.session.messages.some(message=>message.role==="toolResult"&&message.toolCallId.includes("/")));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for (const failAfterKill of [false,true]) {
test("Pi " + version + " codemode stuck kill does not release a hold"+(failAfterKill?" after codemode throw":"" )+" (scripted process port, real time)",async()=>{
  const real=processPort();
  const f=await fixture(pi=>{
    pi.on("session_start",(_event,ctx)=>{const id=ctx.sessionManager.getSessionId();globalThis[HOLDS_KEY]={version:1,hosts:new Map([[id,new Map([["fixture","runtime"]])]]),holds:new Map()};});
  },n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch-code",{code:'text(await tools.bash({command:"fixture-only",background:true,hold:true}));'})];
    if(n===2)return[toolCall("codemode","stuck-code",{code:`text(await tools.bash_kill({id:${JSON.stringify(id)}})); ${failAfterKill ? 'throw new Error("after stuck kill");' : ""}`})];
    return[];
  });
  const {writeFileSync}=await import("node:fs");
  setProcessPort({launch:async options=>{writeFileSync(options.logPath,"");return 123456;},pidAlive:()=>true,groupAlive:()=>true,signalGroup:()=>true});
  const previous=process.env.PI_BG_BASH_GRACE_MS;process.env.PI_BG_BASH_GRACE_MS="1";
  try {
    await f.session.prompt("stuck fixture");
    const task=[...f.registry.tasks.values()][0];
    assert.equal(task.killCallId,undefined);assert.equal(task.terminalObserved,false);
    assert.equal(f.session.messages.find(m=>m.role==="toolResult"&&m.toolCallId==="stuck-code")?.isError,failAfterKill);
    assert.equal(globalThis[HOLDS_KEY].holds.get(task.ownerSessionId).get(task.holdId).ready,false);
    assert.deepEqual(f.errors,[]);
  }finally{
    setProcessPort({...real,groupAlive:()=>false,signalGroup:()=>false});
    await f.close();setProcessPort(real);
    if(previous===undefined)delete process.env.PI_BG_BASH_GRACE_MS;else process.env.PI_BG_BASH_GRACE_MS=previous;
  }
});
}

const host=(pi,box)=>pi.on("session_start",(_e,ctx)=>{box.id=ctx.sessionManager.getSessionId();globalThis[HOLDS_KEY]={version:1,hosts:new Map([[box.id,new Map([["fixture","runtime"]])]]),holds:new Map()};});

test("R2: successful nested kill then codemode throw releases after normal run",async()=>{
  const box={};
  const f=await fixture(pi=>host(pi,box),n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch-code",{code:'text(await tools.bash({command:"sleep 60",background:true,hold:true}));'})];
    if(n===2)return[toolCall("codemode","kill-then-fail",{code:`text(await tools.bash_kill({id:${JSON.stringify(id)}})); throw new Error("later step failed");`})];
    return[];
  });
  try{
    await f.session.prompt("A");
    const task=[...f.registry.tasks.values()][0];
    const tr=f.session.messages.find(m=>m.role==="toolResult"&&m.toolCallId==="kill-then-fail");
    assert.equal(tr?.isError,true); assert.equal(task.state,"killed"); assert.equal(task.killCallId,"kill-then-fail"); assert.equal(task.terminalObserved,true); assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready,true);
  }finally{await f.close();}
});

test("R1 B: clear_queue recovers an unseen outstanding output batch",async()=>{
  let release;const gate=new Promise(r=>release=r);
  const f=await fixture(pi=>{
    pi.registerTool({name:"probe_native",label:"probe",description:"fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await gate;return{content:[{type:"text",text:"blocked tool done"}],details:undefined};}});
  },n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch",{code:'text(await tools.bash({command:"for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do echo line$i; sleep 0.2; done",background:true}));'})];
    if(n===2)return[toolCall("bash_watch","w",{id})];
    if(n===3)return[toolCall("probe_native","block",{})];
    return[];
  });
  try{
    const run=f.session.prompt("B");
    await until(()=>f.requests.length===3,"blocked tool");
    await delay(500);
    pumpOutput(f.registry);
    const first=outputState(f.registry).outstanding;
    assert.equal(first?.sent,true); assert.equal(f.session.pendingMessageCount,0,"custom steers are not included by pendingMessageCount");
    f.session.clearQueue();
    release();
    await run; await f.session.agent.waitForIdle();
    await delay(800);
    for(let i=0;i<3;i++){pumpOutput(f.registry);await delay(300);}
    await f.session.agent.waitForIdle();
    const after=outputState(f.registry).outstanding;
    const delivered=f.session.messages.filter(m=>m.role==="custom"&&m.customType==="pi-bg-bash-output").length;
    assert.ok(delivered>0,"cleared output must be recovered, not strand the session gate"); assert.equal(f.session.messages.filter(m=>m.role==="custom"&&m.details?.token===first.token).length,1,"recovery keeps the original token without duplicate delivery"); assert.notEqual(after?.token,first.token); assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("R1 C: clear_queue recovers an unseen held completion",async()=>{
  const box={};let release;const gate=new Promise(r=>release=r);
  const f=await fixture(pi=>{host(pi,box);
    pi.registerTool({name:"probe_native",label:"probe",description:"fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await gate;return{content:[{type:"text",text:"blocked tool done"}],details:undefined};}});
  },n=>{
    if(n===1)return[toolCall("codemode","launch",{code:'text(await tools.bash({command:"sleep 0.2",background:true,hold:true}));'})];
    if(n===2)return[toolCall("probe_native","block",{})];
    return[];
  });
  try{
    const run=f.session.prompt("C");
    await until(()=>f.requests.length===2,"blocked");
    const task=[...f.registry.tasks.values()][0];
    await until(()=>task.notified,"completion sent",8000);
    f.session.clearQueue(); release();
    await run; await f.session.agent.waitForIdle(); await delay(2500); await f.session.agent.waitForIdle();
    const completions=f.session.messages.filter(m=>m.role==="custom"&&m.customType==="pi-bg-bash").length;
    assert.equal(task.state,"exited"); assert.equal(task.notified,true); assert.equal(completions,1,"one recovered held terminal reaches the transcript"); assert.equal(task.terminalObserved,true); assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready,true); assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});


test("R1: Escape-style abort pauses lost output until the next intentional run",async()=>{
  let release; const gate=new Promise(resolve=>release=resolve);
  const f=await fixture(pi=>{
    pi.registerTool({name:"probe_native",label:"probe",description:"blocked fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await gate;return{content:[{type:"text",text:"released"}],details:undefined};}});
  },n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch",{code:'text(await tools.bash({command:"echo WAITING; sleep 60",background:true}));'})];
    if(n===2)return[toolCall("bash_watch","watch",{id})];
    if(n===3)return[toolCall("probe_native","block",{})];
    return[];
  });
  try {
    const run=f.session.prompt("abort output fixture");
    await until(()=>f.requests.length===3,"blocked output owner");
    await until(()=>readFileSync([...f.registry.tasks.values()][0].logPath,"utf8").includes("WAITING"),"producer output");
    pumpOutput(f.registry);
    const token=outputState(f.registry).outstanding.token;
    f.session.clearQueue();
    const stopped=f.session.abort(); release();
    await run;await stopped;
    assert.equal(outputState(f.registry).paused,true);
    assert.equal(outputState(f.registry).outstanding.sent,false,"unseen output is rearmed, not forgotten");
    await delay(2200);pumpOutput(f.registry);
    assert.equal(f.session.messages.filter(m=>m.details?.token===token).length,0,"stop wins over unsolicited output");
    await f.session.prompt("intentional resume");
    await until(()=>f.session.messages.some(m=>m.details?.token===token),"same-token recovered output");
    await f.session.agent.waitForIdle();
    assert.equal(f.session.messages.filter(m=>m.details?.token===token).length,1);
    assert.deepEqual(f.errors,[]);
  }finally{release();await f.close();}
});

test("R1: Escape-style abort pauses lost held completion, preserving the exact payload/token",async()=>{
  const box={}; let release;const gate=new Promise(resolve=>release=resolve);
  const f=await fixture(pi=>{host(pi,box);
    pi.registerTool({name:"probe_native",label:"probe",description:"blocked fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await gate;return{content:[{type:"text",text:"released"}],details:undefined};}});
  },n=>n===1?[toolCall("codemode","launch",{code:'text(await tools.bash({command:"echo finished; sleep 0.1",background:true,hold:true}));'})]:
    n===2?[toolCall("probe_native","block",{})]:[]);
  try {
    const run=f.session.prompt("abort held completion");
    await until(()=>f.requests.length===2,"blocked completion owner");
    const task=[...f.registry.tasks.values()][0];
    await until(()=>task.notified,"completion queued",8000);
    const token=task.terminalToken, content=task.completion.content;
    f.session.clearQueue();const stopped=f.session.abort();release();
    await run;await stopped;
    assert.equal(task.terminalSeen,undefined);
    assert.equal(task.terminalObserved,false);
    assert.equal(task.completion.sent,false);
    await delay(2200);pumpOutput(f.registry);
    assert.equal(f.session.messages.filter(m=>m.details?.token===token).length,0,"no retry wakes a stopped owner");
    assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready,false);
    await f.session.prompt("intentional completion resume");
    await until(()=>task.terminalObserved,"observed recovered terminal");
    await f.session.agent.waitForIdle();
    const messages=f.session.messages.filter(m=>m.details?.token===token);
    assert.equal(messages.length,1);assert.equal(messages[0].content,content);
    assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready,true);
    assert.deepEqual(f.errors,[]);
  }finally{release();await f.close();}
});

test("R1: seen-but-aborted held terminal is not replayed; later normal context commits it",async()=>{
  const box={};let release;const gate=new Promise(resolve=>release=resolve);
  const f=await fixture(pi=>{host(pi,box);
    pi.registerTool({name:"probe_native",label:"probe",description:"blocked after observation",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await gate;return{content:[{type:"text",text:"released"}],details:undefined};}});
  },n=>n===1?[toolCall("codemode","launch",{code:'text(await tools.bash({command:"sleep 0.1",background:true,hold:true}));'})]:
    n===3?[toolCall("probe_native","block-observed",{})]:[]);
  try {
    await f.session.prompt("observe then abort");
    const task=[...f.registry.tasks.values()][0];
    await until(()=>f.requests.length===3,"terminal-triggered request",8000);
    assert.equal(task.terminalSeen,true);
    assert.equal(task.terminalObserved,false);
    f.session.clearQueue();const stopped=f.session.abort();release();await stopped;
    assert.equal(task.terminalObserved,false);
    assert.equal(f.session.messages.filter(m=>m.details?.token===task.terminalToken).length,1);
    await f.session.prompt("intentional normal processing");
    assert.equal(task.terminalObserved,true);
    assert.equal(f.session.messages.filter(m=>m.details?.token===task.terminalToken).length,1,"seen terminal is not duplicated");
    assert.deepEqual(f.errors,[]);
  }finally{release();await f.close();}
});

test("R1: seen output followed by abort is not replayed",async()=>{
  let releaseFirst,releaseSecond;
  const first=new Promise(resolve=>releaseFirst=resolve),second=new Promise(resolve=>releaseSecond=resolve);
  let calls=0;
  const f=await fixture(pi=>{
    pi.registerTool({name:"probe_native",label:"probe",description:"blocked output fixture",exposure:"model-only",parameters:{type:"object",properties:{}},
      execute:async()=>{await (++calls===1?first:second);return{content:[{type:"text",text:"released"}],details:undefined};}});
  },n=>{
    const id=[...f.registry.tasks.keys()][0];
    if(n===1)return[toolCall("codemode","launch",{code:'text(await tools.bash({command:"echo WAITING; sleep 60",background:true}));'})];
    if(n===2)return[toolCall("bash_watch","watch",{id})];
    if(n===3||n===4)return[toolCall("probe_native","block-"+n,{})];
    return[];
  });
  try {
    const run=f.session.prompt("observe output then abort");
    await until(()=>f.requests.length===3,"first blocked request");
    await until(()=>readFileSync([...f.registry.tasks.values()][0].logPath,"utf8").includes("WAITING"),"producer output");pumpOutput(f.registry);
    const token=outputState(f.registry).outstanding.token;releaseFirst();
    await until(()=>f.requests.length===4,"request observing output");
    assert.equal(outputState(f.registry).outstanding,undefined);
    f.session.clearQueue();const stopped=f.session.abort();releaseSecond();await run;await stopped;
    await f.session.prompt("intentional resume after observed output");
    pumpOutput(f.registry);
    assert.equal(f.session.messages.filter(m=>m.details?.token===token).length,1);
    assert.deepEqual(f.errors,[]);
  }finally{releaseFirst();releaseSecond();await f.close();}
});

test("R1: held completion sent after agent_end is not duplicated in the settle window",async()=>{
  const box={};let delayed=false;
  const f=await fixture(pi=>{host(pi,box);
    pi.on("agent_before_settle",async()=>{
      const task=[...f.registry.tasks.values()][0];
      if(delayed||!task)return;delayed=true;
      await until(()=>task.notified,"post-agent_end held completion",8000);
    });
  },n=>n===1?[toolCall("codemode","launch",{code:'text(await tools.bash({command:"sleep 0.1",background:true,hold:true}));'})]:[]);
  try {
    await f.session.prompt("late settle fixture");
    const task=[...f.registry.tasks.values()][0];
    await until(()=>task.terminalObserved,"normal observation");
    assert.equal(f.session.messages.filter(m=>m.details?.token===task.terminalToken).length,1);
    assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready,true);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("R1: cleared terminal after agent_end plus stop recovers after an intentional run, not during stop",async()=>{
  const box={};let delayed=false,stopped;
  let f;
  f=await fixture(pi=>{host(pi,box);
    pi.on("agent_before_settle",async()=>{
      const task=[...f.registry.tasks.values()][0];
      if(delayed||!task)return;delayed=true;
      await until(()=>task.notified,"post-agent_end completion to clear",8000);
      f.session.clearQueue();stopped=f.session.abort();
    });
  },n=>n===1?[toolCall("codemode","launch",{code:'text(await tools.bash({command:"sleep 0.1",background:true,hold:true}));'})]:[]);
  try {
    await f.session.prompt("clear late terminal and stop");await stopped;
    assert.equal(outputState(f.registry).paused,true,"a stop after agent_end must also pause output");
    const task=[...f.registry.tasks.values()][0];
    const before=f.requests.length;
    await delay(2200);pumpOutput(f.registry);
    assert.equal(f.requests.length,before,"stop in the settle window is respected");
    assert.equal(task.terminalObserved,false);
    await f.session.prompt("intentional late-terminal resume");
    await until(()=>task.terminalObserved,"late dropped token recovered");
    assert.equal(f.session.messages.filter(m=>m.details?.token===task.terminalToken).length,1);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});


test("ordinary codemode bash returns normal output/exit with no automatic-task guidance or task handle",async()=>{
  let result;
  const f=await fixture(pi=>{
    pi.on("tool_result",event=>{if(event.toolName==="bash")result=event.structuredContent;});
  },n=>n===1?[toolCall("codemode","plain-foreground",{code:'text(await tools.bash({command:"printf foreground-ok"}));'})]:[]);
  try {
    const description=f.session.getToolDefinition("bash").description;
    assert.match(description,/bash waits for command exit and returns its output/);
    assert.doesNotMatch(description,/120 s|moves to the background on its own/);
    await f.session.prompt("ordinary foreground fixture");
    assert.equal(result.output,"foreground-ok");
    assert.equal(result.exit_code,0);
    assert.equal("task_id" in result,false);
    assert.equal(f.registry.tasks.size,0);
    assert.equal(f.registry.groups.size,0);
    assert.equal(f.session.messages.filter(m=>m.customType==="pi-bg-bash").length,0);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("Pi "+version+" effective shell and prefix reach both launch paths once", async()=>{
  const results=[];
  const command='printf "%s\\n" "$PROBE_SHELL:$PROBE_PREFIX"';
  const f=await fixture(pi=>pi.on("tool_result",e=>{
    if(e.toolName==="bash")results.push(e.structuredContent);
  }), n=>{
    if(n>2)return [];
    const args={command,background:n===2};
    return [toolCall("codemode","shell-"+n,{code:`text(await tools.bash(${JSON.stringify(args)}));`})];
  },dir=>{
    const shellPath=join(dir,"custom shell");
    writeFileSync(shellPath,'#!/bin/sh\nexport PROBE_SHELL=custom\nexec /bin/sh "$@"\n',{mode:0o700});
    return {shellPath,shellCommandPrefix:'export PROBE_PREFIX="${PROBE_PREFIX}once"'};
  });
  try{
    await f.session.prompt("shell settings");
    assert.equal(results[0].output.trim(),"custom:once");
    const task=f.registry.tasks.get(results[1].task_id);
    assert.equal(task.command,command);
    await until(()=>task.notified,"background shell");
    await until(()=>task.terminalSeen,"background observation");
    assert.match(f.session.messages.find(m=>m.details?.token===task.terminalToken).content,/custom:once\s*$/);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test("Pi "+version+" simultaneous live sessions own their tools and completions", async()=>{
  function plan(word) {
    return n=>n===1?[toolCall("codemode","launch",{code:`text(await tools.bash({command:"echo ${word}",background:true}));`})]:[];
  }
  const a=await fixture(undefined,plan("alpha"));
  const b=await fixture(undefined,plan("bravo"));
  try {
    await Promise.all([a.session.prompt("A"),b.session.prompt("B")]);
    await until(()=>[a,b].every(f=>f.registry.tasks.get("bg-1")?.terminalSeen),"both exits");
    for(const [f,own,foreign] of [[a,"alpha","bravo"],[b,"bravo","alpha"]]){
      assert.equal(f.registry.tasks.size,1);
      assert.equal(f.registry.tasks.get("bg-1").command,"echo "+own);
      const completions=f.session.messages.filter(m=>m.customType==="pi-bg-bash");
      assert.equal(completions.length,1);
      assert.ok(completions[0].content.includes(own));
      assert.ok(!JSON.stringify(f.requests).includes(foreign));
      assert.deepEqual(f.errors,[]);
    }
  } finally {await b.close();await a.close();}
});

test("eight mixed ordinary exits wake idle Pi once with all outcomes", () => parallelJobs(8));
test("32 multi-part failure tails reach idle Pi in one request", () => parallelJobs(32, {large:true}));
test("busy Pi observes all parts at the next tool gap", () => parallelJobs(32, {busy:true, large:true}));
test("clearing an ordinary batch before the tool gap recovers all eight results once", () =>
  parallelJobs(8, {busy:true, clear:true}));
test("clearing a multipart batch preserves appended parts and recovers the final steer", () =>
  parallelJobs(32, {busy:true, clear:true, large:true}));

async function waiting(commands, tail = "text(result);", options = {}, extra = () => {}) {
  const results = [];
  const code = `
    const jobs = await Promise.all(${JSON.stringify(commands)}.map(command =>
      tools.bash({ command, background:true, hold:${!!options.hold} })));
    const result = await tools.bash_wait({ ids: jobs.map(j => j.task_id), mode:"${options.mode ?? "all"}", timeout:10 });
    ${tail}`;
  const f = await fixture(pi => {
    extra(pi);
    pi.on("tool_result", event => {
      if (event.toolName === "bash_wait") results.push(event.structuredContent);
    });
  }, n => n === 1 ? [toolCall("codemode","waiting",{ code })] : []);
  const run = f.session.prompt("collect results");
  return { f, results, run };
}

test("a nested wait collects eight mixed exits without a redundant wake", async () => {
  const commands = Array.from({length:8}, (_, i) => `echo build-${i}; exit ${i}`);
  const {f, results, run} = await waiting(commands);
  try {
    await run;
    assert.equal(results[0]?.reason, "completed", JSON.stringify(f.session.messages.at(-2)));
    assert.deepEqual(results[0].completed.map(t => t.exit_code), [0,1,2,3,4,5,6,7]);
    assert.equal(results[0].running.length, 0);
    await delay(400);
    assert.equal(f.requests.length, 2);
    assert.equal(f.session.messages.some(m => m.customType === "pi-bg-bash"), false);
    assert.ok([...f.registry.tasks.values()].every(t => t.terminalSeen && t.terminalObserved && !t.waiters));
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("any collects one result, leaving the other process alive", async () => {
  const {f, results, run} = await waiting(["exit 12", "sleep 30"], undefined, {mode:"any"});
  try {
    await run;
    assert.equal(results[0].reason, "completed");
    assert.equal(results[0].completed[0].exit_code, 12);
    assert.equal(results[0].running[0].command, "sleep 30");
    assert.equal(f.registry.tasks.get(results[0].running[0].task_id).state, "running");
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const interrupt of ["steer", "abort"]) {
  test(interrupt + " interrupts a real nested wait without killing its jobs", async () => {
    const {f, results, run} = await waiting(["sleep 30", "sleep 31"]);
    try {
      await until(() => f.registry.subscribers?.size, "wait subscribed");
      const before = Date.now();
      if (interrupt === "steer") await f.session.steer("change of plan");
      else await f.session.abort();
      await run;
      assert.ok(Date.now() - before < 2000);
      if (interrupt === "steer") {
        assert.equal(results[0].reason, "message");
        assert.equal(results[0].running.length, 2);
        assert.ok(JSON.stringify(f.requests.at(-1).messages).includes("change of plan"));
      }
      assert.equal(f.registry.subscribers.size, 0);
      assert.ok([...f.registry.tasks.values()].every(t => !t.waiters && t.state === "running"));
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

test("throwing after collection restores the pending completion", async () => {
  const {f, run} = await waiting(["exit 19"], 'throw new Error("later step failed");');
  try {
    await run;
    await until(() => f.registry.tasks.get("bg-1")?.terminalSeen, "recovered completion");
    await f.session.agent.waitForIdle();
    assert.equal(f.requests.length, 3);
    assert.equal(f.session.messages.filter(m => m.customType === "pi-bg-bash").length, 1);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("a collected held result still requires its individual completion", async () => {
  const box = {};
  const {f, run} = await waiting(["exit 6"], undefined, {hold:true}, pi => host(pi, box));
  try {
    await run;
    const task = f.registry.tasks.get("bg-1");
    await until(() => task.terminalObserved, "held completion");
    assert.equal(f.session.messages.filter(m => m.customType === "pi-bg-bash").length, 1);
    assert.equal(globalThis[HOLDS_KEY].holds.get(box.id).get(task.holdId).ready, true);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("codemode api exposes deferred wait parameters, timing and result fields", async () => {
  const f = await fixture(undefined, n => n === 1 ?
    [toolCall("codemode", "lookup", {code:'text(await api("bash_wait"));'})] : []);
  try {
    await f.session.prompt("look up bash_wait");
    const lookup = f.session.messages.find(m => m.role === "toolResult" && m.toolCallId === "lookup");
    const signature = lookup.content.map(part => part.text).join("\n");
    assert.match(signature, /tools\.bash_wait\(args: .*ids: string\[\].*mode\?.*timeout\?/);
    assert.match(signature, /default 30, maximum 300/);
    assert.match(signature, /waited_ms.*completed:.*running:/);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("codemode can expand a compact task list and read a hidden job by ID", async () => {
  const code = `
    const jobs = await Promise.all(Array.from({length:12},(_,n) =>
      tools.bash({command:"echo build-"+n,background:true})));
    await tools.bash_wait({ids:jobs.map(j => j.task_id)});
    const recent = await tools.bash_tasks({});
    const all = await tools.bash_tasks({all:true});
    const old = all.tasks.find(task => !recent.tasks.some(t => t.task_id === task.task_id));
    const log = await tools.bash_output({id:old.task_id});
    text([recent.tasks.length,recent.hidden_count,all.tasks.length,all.hidden_count,log.output.trim()].join("/"));
  `;
  const f = await fixture(undefined,n => n === 1 ? [toolCall("codemode","history",{code})] : []);
  try {
    await f.session.prompt("recent jobs");
    const result = f.session.messages.find(m => m.role === "toolResult" && m.toolCallId === "history");
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.match(result.content.map(part => part.text).join("\n"), /10\/2\/12\/0\/build-\d+/);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("independent filtered pages round-trip through codemode without consuming output", async () => {
  const code = `
    const {task_id:id} = await tools.bash({command:"echo first; echo second",background:true});
    await tools.bash_wait({ids:[id]});
    const page = await tools.bash_output({id,offset:6,filter:"^second$"});
    const eof = await tools.bash_output({id,offset:page.next_offset});
    const shared = await tools.bash_output({id});
    text([page.next_offset,page.output,eof.unread_bytes,shared.output.split("\\n").join("+")].join("/"));
  `;
  const f = await fixture(undefined, (n) => (n === 1 ? [toolCall("codemode", "pages", { code })] : []));
  try {
    await f.session.prompt("read independent pages");
    const result = f.session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "pages");
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.ok(result.content.some((part) => part.text === "13/second/0/first+second"));
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test("aborting a nested filter discards its work and keeps the shared read position", async () => {
  const code = `
    const {task_id:id} = await tools.bash({command:"cat lines",background:true});
    await tools.bash_wait({ids:[id]});
    text(await tools.bash_output({id,filter:"^(0+)+$"}));
  `;
  const f = await fixture(undefined, (n) => (n === 1 ? [toolCall("codemode", "filter", { code })] : []));
  try {
    writeFileSync(join(f.directory, "lines"), "0".repeat(40000) + "!\n");
    const run = f.session.prompt("interrupt a filter");
    await until(() => f.registry.tasks.get("bg-1")?.cursorQueue, "filter started");
    await f.session.abort();
    await run;
    const task = f.registry.tasks.get("bg-1");
    await until(() => !task.cursorQueue, "filter released");
    assert.equal(task.readPosition, 0);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test("promotion across a 128 KiB UTF-8 boundary delivers later bytes exactly once", async () => {
  const code = `
    const job = await tools.bash({command:"cat burst; sleep 1; echo late",waitFor:"🌱 ready"});
    await tools.bash_wait({ids:[job.task_id]});
    const tail = await tools.bash_output({id:job.task_id});
    text([job.task_id,job.truncated && !!job.full_output_path,job.output.trimEnd().endsWith("🌱 ready"),tail.output,tail.next_offset].join("/"));
  `;
  const f = await fixture(undefined, (n) => (n === 1 ? [toolCall("codemode", "burst", { code })] : []));
  try {
    const burst = "x".repeat(9 * 128 * 1024 - 2) + "🌱 ready\n";
    writeFileSync(join(f.directory, "burst"), burst);
    await f.session.prompt("read the rest after promotion");
    const result = f.session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "burst");
    assert.equal(result.isError, false, JSON.stringify(result.content).slice(0, 500));
    assert.ok(
      result.content.some((part) => part.text === "bg-1/true/true/late/" + Buffer.byteLength(burst + "late\n")),
      JSON.stringify(result.content).slice(0, 500),
    );
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});
