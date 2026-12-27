// A normal local MCP client. It receives the host's read capability only.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {managedMcp} from "../../src/worker.mjs";
import {openLocalHistory} from "../../src/snapshot-host-local.mjs";

export const options=JSON.parse(readFileSync(new URL("../../history.example.json",import.meta.url)));
export async function newClient(reader){
  let id=0;
  async function send(method,params,notify=false){
    const res=await managedMcp(new Request("https://fiction.invalid/mcp",{method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",method,params,...(notify?{}:{id:++id})})}),{},reader);
    assert.equal(res.status,notify?202:200);
    if(notify)return;
    const body=await res.json();
    assert.equal(body.id,id);
    assert(!body.error);
    return body.result;
  }
  const init=await send("initialize",{protocolVersion:"2025-06-18",
    clientInfo:{name:"Offline review",version:"1"},capabilities:{}});
  assert.equal(init.serverInfo.version,JSON.parse(readFileSync(new URL("../../package.json",import.meta.url))).version);
  await send("notifications/initialized",{},true);
  const tools=(await send("tools/list",{})).tools;
  assert.equal(tools.length,reader?18:15);
  assert(tools.every(t=>t.annotations.readOnlyHint&&!t.annotations.destructiveHint));
  const names=["snapshot_status","daily_snapshot","daily_changes"];
  assert.deepEqual(tools.slice(15).map(t=>t.name),reader?names:[]);
  return async(name,args={})=>{
    assert(reader&&names.includes(name));
    const result=await send("tools/call",{name,arguments:args});
    assert(!result.isError,result.content[0].text);
    assert.equal(result._meta["gameshelf/performance"].requests,0);
    const v=result.structuredContent;
    assert.deepEqual(v,JSON.parse(result.content[0].text));
    assert.deepEqual([v.market,v.currency,v.timeZone],["CN","CNY","Asia/Shanghai"]);
    return v;
  };
}

export async function read(f,tool,args={},settings=options){
  const conn=f.db.second(),before=f.state.calls.length;
  const host=await openLocalHistory(f.app(conn),f.profile,settings);
  assert.equal(host.status,"ok");
  const result=await (await newClient(host.reader))(tool,args);
  assert.equal(conn.sql.prepare("SELECT total_changes() n").get().n,0);
  assert.equal(f.state.calls.length,before);
  return result;
}
