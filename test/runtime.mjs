// A real Pi session backed by deterministic local replies.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
// Follow pnpm's symlink so pi-ai resolves alongside pi-coding-agent.
const modules = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(realpathSync(new URL("../node_modules/@earendil-works/pi-coding-agent", import.meta.url)), "../..");
const core = join(modules, "@earendil-works/pi-coding-agent");
export const version = JSON.parse(readFileSync(join(core, "package.json"), "utf8")).version;
const project = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(
  version === project.devDependencies["@earendil-works/pi-coding-agent"] || /^1\.(?:1[2-9]|[2-9][0-9]+)\./.test(version),
  version,
);
// Load the extension against the same SDK and TUI as the session under test.
if (process.argv[2]) {
  registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent" || specifier === "@earendil-works/pi-tui") {
      return {shortCircuit:true, url:pathToFileURL(join(modules, specifier, "dist/index.js")).href};
    }
    return nextResolve(specifier, context);
  }});
}
const {default:register} = await import("../src/index.ts");
const {HOLDS_KEY} = await import("../src/holds.ts");
const {endSession,getRegistry} = await import("../src/registry.ts");
const sdk = await import(pathToFileURL(join(core, "dist/index.js")));
const { createAssistantMessageEventStream } = await import(pathToFileURL(join(modules, "@earendil-works/pi-ai/dist/utils/event-stream.js")));

const usage = { input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0} };
const model = { id:"deterministic-probe", name:"deterministic-probe", api:"openai-completions", provider:"fixture", baseUrl:"http://127.0.0.1:1/never", reasoning:false, input:["text"], cost:{input:0, output:0, cacheRead:0, cacheWrite:0}, contextWindow:100000, maxTokens:100 };
export const toolCall = (name, id, args) => ({ type:"toolCall", name, id, arguments:args });
export async function until(predicate, label, ms=5000) {
  const end = Date.now()+ms;
  while (Date.now()<end) { if (predicate()) return; await delay(10); }
  throw new Error("deadline: "+label);
}
export async function fixture(extra=()=>{}, plan=()=>[], settings=()=>({})) {
  const directory = mkdtempSync(join(tmpdir(), "bg-runtime-"));
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(directory,"state");
  const runtime = await sdk.ModelRuntime.create({
    credentials: { read:async()=>undefined, list:async()=>[], modify:async(_id,update)=>update(undefined), delete:async()=>{} },
    modelsPath:null, modelsStorePath:join(directory,"models-store.json"), allowModelNetwork:false, refreshOnCreate:false,
  });
  // Prompt preflight only; the stream below is wholly deterministic and has no transport.
  runtime.hasConfiguredAuth=()=>true;
  const requests=[], requestTimes=[], errors=[];
  const services = await sdk.createAgentSessionServices({
    cwd:directory, agentDir:join(directory,"agent"), modelRuntime:runtime,
    settingsManager:sdk.SettingsManager.inMemory({cacheWarming:"off",compaction:{enabled:false},retry:{enabled:false},...settings(directory)}),
    resourceLoaderOptions:{
      noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,
      extensionFactories:[register,sdk.createCodemodeExtension({mode:"only"}),extra],
    },
  });
  const {session} = await sdk.createAgentSessionFromServices({services,sessionManager:sdk.SessionManager.inMemory(directory),model,tools:["bash","bash_watch","bash_kill","bash_output","bash_tasks","bash_wait","codemode","probe_native"]});
  session.agent.getApiKey=()=>undefined;
  session.agent.streamFunction=(_model,context)=>{
    requestTimes.push(Date.now());
    requests.push(context);
    const content=plan(requests.length,context);
    const message={role:"assistant",api:model.api,provider:model.provider,model:model.id,usage,timestamp:Date.now(),stopReason:content.length?"toolUse":"stop",content:content.length?content:[{type:"text",text:"local deterministic final"}]};
    const stream=createAssistantMessageEventStream();
    if (content instanceof Error) {
      stream.push({type:"error",reason:"error",error:{...message,stopReason:"error",content:[],errorMessage:content.message}});
    } else stream.push({type:"done",reason:message.stopReason,message});
    return stream;
  };
  await session.bindExtensions({onError:error=>errors.push(error)});
  const registry=getRegistry(session.sessionManager.getSessionId());
  return {session, registry, requests, requestTimes, errors, directory, async close(){
    await endSession(registry); session.dispose();
    delete globalThis[HOLDS_KEY];
    if(previousState===undefined)delete process.env.XDG_STATE_HOME;else process.env.XDG_STATE_HOME=previousState;
    rmSync(directory,{recursive:true,force:true});
  }};
}
