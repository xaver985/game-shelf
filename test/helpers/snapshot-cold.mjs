// Read-only child process. The parent supplies no attempt IDs or digests.
import {DatabaseSync} from "node:sqlite";
import {encodeSnapshot} from "../../src/snapshot-codec.mjs";
import {readOfficialSnapshot} from "../../src/snapshot-publication.mjs";

const {path,scope,date,key,reportAt}=JSON.parse(process.env.SYNTHETIC_CONTEXT);
const sql=new DatabaseSync(path,{readOnly:true});
try{
  const db={prepare:query=>({bind:(...args)=>({
    all:async()=>({success:true,results:sql.prepare(query).all(...args)})
  })})};
  const result=await readOfficialSnapshot(db,{scope,key,date,account:()=>scope.account,clock:()=>reportAt});
  if(result.status!=="ok"||!result.candidate)throw Error("Cold read failed");
  process.stdout.write(encodeSnapshot(result.run));
}finally{sql.close();}
