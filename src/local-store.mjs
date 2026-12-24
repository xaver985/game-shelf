import {readFile,writeFile,rename,mkdir,rm} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";

export function localStore(file=".local-token") {
  return {
    async read() {
      let raw;
      try { raw = (await readFile(file,"utf8")).trim(); }
      catch(e) { if(e.code==="ENOENT")return null; throw e; }
      // v0.1.0 stored just the access token.
      return raw.startsWith("{") ? JSON.parse(raw) : {access:raw};
    },
    async write(token) {
      const tmp=file+"-"+randomUUID();
      try {
        await writeFile(tmp,JSON.stringify(token),{mode:0o600,flag:"wx"});
        await rename(tmp,file);
      } finally { await rm(tmp,{force:true}); }
    },
    async lock(fn,{signal}={}) {
      const dir=file+".lock";
      for(let i=0;;i++){
        signal?.throwIfAborted();
        try { await mkdir(dir,{mode:0o700}); break; }
        catch(e) {
          if(e.code!=="EEXIST" || i>=240)throw Error("ITAD token store busy");
          await delay(100);
        }
      }
      try { return await fn(); }
      finally { await rm(dir,{recursive:true,force:true}); }
    }
  };
}
