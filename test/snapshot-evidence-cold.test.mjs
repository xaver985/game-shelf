import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expected} from "./helpers/snapshot-fixture.mjs";

test("a process interrupted before ready leaves the middle renewal evidence discoverable on disk",t=>{
  const dir=mkdtempSync(join(tmpdir(),"gs-rounds-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const step of ["interrupt","append","read"]){
    const child=spawnSync(process.execPath,["--unhandled-rejections=strict","test/helpers/snapshot-process.mjs",
      step,join(dir,"rounds.db")],{env:{LANG:"C.UTF-8",TZ:process.env.TZ??"UTC"},timeout:30000,
      input:JSON.stringify({...expected,key:"T4x9".repeat(16)}),encoding:"utf8"});
    assert.ifError(child.error);
    assert.equal(child.status,step==="interrupt"?73:0,step+" process failed");
    assert.equal(child.stdout.length,0);
  }
});
