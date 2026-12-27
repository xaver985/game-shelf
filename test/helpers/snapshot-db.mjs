import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

// A narrow D1 test double for fault injection. The real local binding is
// exercised separately in test/local/snapshot-d1.mjs.
export function snapshotDb(t,beijingDay){
  const dir=mkdtempSync(join(tmpdir(),"gameshelf-store-")),connections=[];
  t.after(()=>{
    for(const connection of connections)if(connection.isOpen)connection.close();
    rmSync(dir,{recursive:true,force:true});
  });
  function second(){
    const sql=new DatabaseSync(join(dir,"offline.db"));
    connections.push(sql);
    // Only fixed-date fixtures opt in. All connections see the same test
    // calendar at SQL execution, independent of the publisher's JS clock.
    if(beijingDay)sql.function("date",(source,offset)=>
      source==="now"&&offset==="+8 hours"?beijingDay():null);
    return {sql,second,...binding(sql)};
  }
  const db=second();
  db.sql.exec(readFileSync("schema.sql","utf8"));
  return db;
}

export function binding(sql){
  return {prepare(text){
    const st=sql.prepare(text);
    return {bind(...args){
      const values=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x);
      return {
        async run(){return {success:true,meta:st.run(...values)};},
        async all(){return {success:true,results:st.all(...values)};}
      };
    }};
  }};
}
