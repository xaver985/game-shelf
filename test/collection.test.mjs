import {test} from "node:test";
import assert from "node:assert/strict";
import {run} from "../src/core.mjs";
const id="00000000-0000-0000-0000-00000000000a";
const groups=[{id:4,title:"Other"},{id:0,title:"Default"}];
const games=[{id:"00000000-0000-4000-8000-00000000000b",group:4},{id,title:"Example",group:0}];
const rows=[{id:1,game:{id},shop:{id:61},redeemed:false,price:{amount:4,currency:"CNY"},note:"private",tags:["private"]},
  {id:2,game:{id},shop:{id:35},redeemed:true},{id:3,game:{id:"00000000-0000-4000-8000-00000000000c"},shop:null,redeemed:false}];
const api=async(url,options)=>{
  assert.equal(options.method,"GET");
  assert.equal(options.headers.Authorization,"Bearer fixture");
  const data={"/collection/groups/v1":groups,"/collection/games/v1":games,"/collection/copies/v1":rows};
  return Response.json(data[new URL(url).pathname]);
};
const call=(name,args={},send=api)=>run(name,args,{ITAD_ACCESS_TOKEN:"fixture"},send);
test("category order and category zero",async()=>{
  assert.deepEqual((await call("collection_categories")).categories,groups);
  assert.deepEqual((await call("collection",{categoryId:0,limit:1})).games,[games[1]]);
});
test("multiple copies are retained and private notes excluded",async()=>{
  const r=await call("collection_copies",{gameId:id.toUpperCase()});
  assert.equal(r.total,2);
  assert.equal(r.copies[0].title,"Example");
  assert.deepEqual(r.copies[0].price,rows[0].price);
  assert(!JSON.stringify(r).includes("private"));
});
test("filter before pagination and keep unknown titles",async()=>{
  const first=await call("collection_copies",{redeemed:false,limit:1});
  assert.equal(first.nextOffset,1);
  const last=await call("collection_copies",{redeemed:false,limit:1,offset:1});
  assert.equal(last.nextOffset,null);
  assert.equal(last.copies[0].title,null);
  assert.equal((await call("collection_copies",{shopId:61,redeemed:true})).total,0);
});
test("bad filters stop before remote access",async()=>{
  let n=0;
  for(const args of [{gameId:"invalid"},{shopId:-1},{redeemed:0}]){
    await assert.rejects(call("collection_copies",args,()=>n++));
  }
  await assert.rejects(call("collection",{categoryId:-1},()=>n++));
  assert.equal(n,0);
});

test("copy titles join on UUIDs regardless of case",async()=>{
  const result=await call("collection_copies",{gameId:id},url=>Response.json(
    url.includes("/copies/")?[{id:7,game:{id:id.toUpperCase()}}]:games
  ));
  assert.equal(result.copies[0].gameId,id);
  assert.equal(result.copies[0].title,"Example");
});
