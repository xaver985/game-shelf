import {readFile} from "node:fs/promises";

// Each top-level statement in these migrations starts with CREATE. Keep
// trigger bodies intact, including the semicolon before END.
export async function installSchema(db,sql){
  sql??=await readFile(new URL("../../schema.sql",import.meta.url),"utf8");
  for(const statement of sql.trim().split(/;\s*\n(?=CREATE )/))
    await db.prepare(statement.trim()).run();
}
