// Normal publications only. An application on the wishlist can move
// independently of the applications or records that establish a holding.
import test from "node:test";
import assert from "node:assert/strict";
import {managedMcp} from "../src/worker.mjs";
import {fixture,listing,T,R,H,D} from "./helpers/snapshot-application.mjs";
import {id} from "./helpers/snapshot-fixture.mjs";

const snap="daily_snapshot",delta="daily_changes",tag="ownership_changed";
const ids=v=>v.items.filter(i=>i.labels.includes(tag)).map(i=>i.gameId).sort();
const quote=(shop,extra={})=>listing(25,shop,{expiry:new Date(R+72*H).toISOString(),...extra});
async function scenario(t){
  const {app,db,profile,state}=fixture(t);
  let map,saved,copies;
  const user={...profile,request:async(url,init)=>{
    const path=new URL(url).pathname;
    let rows;
    if(path==="/waitlist/games/v1")rows=[1,2,3].map(n=>({id:id(n)}));
    else if(path==="/collection/games/v1")rows=saved.map(n=>({id:id(n)}));
    else if(path==="/collection/copies/v1")rows=copies.map(n=>({game:{id:id(n)},redeemed:false}));
    else if(path==="/lookup/id/shop/61/v1")rows=Object.fromEntries(JSON.parse(init.body).map(k=>
      [k,id(map[Number(k.slice(4))])]));
    else return profile.request(url,init);
    state.calls.push(path);
    return Response.json(rows);
  }};
  assert.equal((await app().create(user)).status,"ok");
  async function session(conn=db.second()){
    const opened=await app(conn).open(user);
    assert.equal(opened.status,"ok");
    return opened.session;
  }
  async function take(at,data={},expected="published"){
    const {wish=at<T?1:2,lib=[99],collection=[],subs=[],pending=[],deals=[],omit,lookup={}}=data;
    map={11:wish,41:1,42:2,43:3,99:9,...lookup};
    saved=collection;
    copies=pending;
    Object.assign(state,{now:at,library:lib,wishes:[11],owned:subs.map(id),
      rows:[1,2,3].filter(n=>n!==omit).map(n=>({id:id(n),deals}))});
    assert.equal((await (await session()).collect()).status,expected);
  }
  async function read(name=delta,view="official"){
    const conn=db.second(),calls=state.calls.length;
    state.now=R;
    const reader=(await session(conn)).historyTools();
    const body={jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{view}}};
    const res=await managedMcp(new Request("https://fixture.invalid/mcp",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}),{},reader);
    assert.equal(res.status,200);
    const {result}=await res.json(),v=result.structuredContent;
    assert(!result.isError,result.content[0].text);
    assert.deepEqual(v,JSON.parse(result.content[0].text));
    assert.equal(conn.sql.prepare("SELECT total_changes() AS n").get().n,0);
    assert.equal(state.calls.length,calls);
    assert.equal(result._meta["gameshelf/performance"].requests,0);
    for(const item of v.items){
      assert.equal(new Set(item.labels).size,item.labels.length);
      assert(item.steamAppIds.every(n=>n===11));
      assert(item.purchaseBlocked);
    }
    return v;
  }
  return {take,read};
}

for(const [source,add,remove] of [
  ["Steam library",{lib:[42,99]},{lib:[41,99]}],
  ["ITAD collection",{collection:[2]},{collection:[1]}],
  ["subscription",{subs:[2]},{subs:[1]}],
  ["unredeemed copy",{pending:[2]},{pending:[1]}]
])for(const enter of [true,false])
  test("Holding sources: "+source+(enter?" enters":" leaves")+" despite an unrelated wishlist movement",async t=>{
    const s=await scenario(t);
    await s.take(T-D,enter?{}:remove);
    await s.take(T,enter?add:{});
    for(const name of [snap,delta])for(const view of ["official","latest"]){
      const v=await s.read(name,view);
      assert.deepEqual(ids(v),[id(enter?2:1)]);
      assert.deepEqual([v.counts.changedGames,v.counts.changed,v.counts.eligible],[1,1,0]);
      assert(v.items.every(r=>r.price===null&&r.offer===null&&r.reminder===null));
    }
  });

for(const [name,before,after,want] of [
  ["a continuous wishlist and library app changes only its catalogue",{lib:[11]},{lib:[11]},[]],
  ["a continuing app and two independent movements",{lib:[41,11]},{lib:[11,42]},[1,2]],
  ["a continuing app plus a destination collection entry",{lib:[11]},{lib:[11],collection:[2]},[2]],
  ["stable ownership from a different source",{lib:[41]},{collection:[1]},[]],
  ["an empty library and two different direct sources",{lib:[],pending:[1]},{lib:[],subs:[2]},[1,2]],
  ["an unrelated real app beside a remapped wish",{lib:[99]},{lib:[99,43]},[3]],
  ["one app really enters as its wishlist mapping changes",{lib:[99]},{lib:[11,99]},[2]],
  ["one app really leaves as its wishlist mapping changes",{lib:[11,99]},{lib:[99]},[1]],
  ["the last and first app change but identify the same game",{lib:[41]},{lib:[42],lookup:{42:1}},[]]
])test("Holding sources: "+name,async t=>{
  const s=await scenario(t);
  await s.take(T-D,before);
  await s.take(T,after);
  const result=await s.read();
  assert.deepEqual(ids(result),want.map(id));
  assert.equal(result.counts.changedGames,want.length);
  assert.doesNotMatch(result.message,/library comparisons are unknown/);
});

test("Holding sources: the selected round retains its own evidence after a partial remapping",async t=>{
  const s=await scenario(t);
  await s.take(T-D,{lib:[41]});
  await s.take(T,{lib:[41],wish:1});
  await s.take(T+H/4,{wish:2,omit:3},"partial");
  await s.take(T+H/2,{lib:[42],wish:1},"additional");
  assert.deepEqual(ids(await s.read()),[]);
  assert.deepEqual(ids(await s.read(delta,"latest")),[id(1),id(2)]);
});

test("Holding sources: an earlier remapping on the baseline date cannot erase independent evidence",async t=>{
  const s=await scenario(t);
  await s.take(T-D-H,{wish:2,omit:3},"partial");
  await s.take(T-D,{lib:[41]});
  await s.take(T,{lib:[42],wish:1});
  assert.deepEqual(ids(await s.read()),[id(1),id(2)]);
});

test("Holding sources: two shops share one game event even when multiple sources change",async t=>{
  const s=await scenario(t),deals=[quote(1),quote(2,{drm:null})];
  await s.take(T-D,{deals});
  await s.take(T,{deals,lib:[42],collection:[2],pending:[2],subs:[2]});
  const result=await s.read();
  assert.deepEqual(ids(result),[id(2),id(2)]);
  assert.equal(result.counts.changedGames,1);
  assert.equal(result.counts.eligible,0);
  assert(result.items.every(row=>row.price.deltaMinor===null&&row.reminder===null));
});

for(const reverse of [false,true])
  test("Holding sources: tied observations with ambiguous app continuity, reverse="+reverse,async t=>{
    const s=await scenario(t),variants=[{lib:[42],lookup:{42:9}},{lib:[99]}];
    if(reverse)variants.reverse();
    await s.take(T-D,variants[0]);
    await s.take(T-D,variants[1],"additional");
    await s.take(T,{lib:[42]});
    const v=await s.read();
    assert.deepEqual(ids(v),[]);
    assert.match(v.message,/library comparisons are unknown/);
  });
