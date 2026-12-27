// Local Miniflare only. Each case gets its own in-memory D1 database.
import test from "node:test";
import {Miniflare} from "miniflare";
import {installSchema} from "../helpers/snapshot-schema.mjs";
import {verifyLedger} from "../helpers/snapshot-retention-integrity.mjs";

for(const recursive of [0,1]){
  test("D1 protects revision order and both receipt keys with recursive_triggers="+recursive,async t=>{
    const runtime=new Miniflare({cf:false,modules:true,script:"export default {}",
      d1Databases:{DB:"retention-guards-"+recursive}});
    t.after(()=>runtime.dispose());
    const db=await runtime.getD1Database("DB");
    await installSchema(db);
    await verifyLedger(db,recursive);
  });
}
