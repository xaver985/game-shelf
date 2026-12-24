const bytes=s=>new TextEncoder().encode(s);
// Cache rows can exceed the argument limit of String.fromCharCode.
function encode(buffer){
  const data=new Uint8Array(buffer);
  if(data.toBase64)return data.toBase64();
  let result="";
  // Chunk on a multiple of three so only the last block needs padding.
  for(let i=0;i<data.length;i+=24576)
    result+=btoa(String.fromCharCode(...data.subarray(i,i+24576)));
  return result;
}
function decode(s){
  if(Uint8Array.fromBase64)return Uint8Array.fromBase64(s);
  const raw=atob(s), result=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)result[i]=raw.charCodeAt(i);
  return result;
}
export async function vault(env){
  const db=env.DB;
  const raw=await vaultBytes(env.VAULT_KEY);
  const key=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt","decrypt"]);
  async function seal(name,data){
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const value=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:bytes(name)},key,bytes(JSON.stringify(data)));
    return encode(iv)+"."+encode(value);
  }
  async function open(name,value){
    if(!value)return null;
    const [iv,cipher]=value.split(".");
    const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(iv),additionalData:bytes(name)},key,decode(cipher));
    return JSON.parse(new TextDecoder().decode(plain));
  }
  const get=async name=>open(name,await db.prepare("SELECT value FROM vault WHERE name=?").bind(name).first("value"));
  const put=async(name,data,expires=0)=>db.prepare("INSERT OR REPLACE INTO vault(name,value,expires) VALUES(?,?,?)").bind(name,await seal(name,data),expires).run();
  const take=async name=>open(name,await db.prepare("DELETE FROM vault WHERE name=? AND expires>? RETURNING value").bind(name,Date.now()).first("value"));
  const remove=name=>db.prepare("DELETE FROM vault WHERE name=?").bind(name).run();
  async function lock(fn,{wait=false,signal}={}){
    const owner=crypto.randomUUID();
    const acquire=db.prepare(`INSERT INTO vault(name,value,expires) VALUES('lock',?,?)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value,expires=excluded.expires
      WHERE vault.expires<=?`);
    // Only refresh callers wait. Allow one 20s exchange, with bounded D1 writes.
    for(let attempt=0;;attempt++){
      signal?.throwIfAborted();
      const now=Date.now();
      const result=await acquire.bind(owner,now+60000,now).run();
      if(result.meta.changes===1)break;
      if(!wait||attempt>=16)throw Error("ITAD token store busy");
      await new Promise(resolve=>setTimeout(resolve,Math.min(50*2**attempt,2000)));
    }
    try{return await fn();}
    finally{await db.prepare("DELETE FROM vault WHERE name='lock' AND value=?").bind(owner).run();}
  }
  return {get,put,take,remove,lock,read:()=>get("token"),write:t=>put("token",t)};
}

// v1.0 used base64. The second format is a high-entropy machine-generated
// secret that mobile password managers can create without a terminal.
export async function vaultBytes(value){
  if(typeof value==="string"&&/^[A-Za-z0-9]{64}$/.test(value))
    return new Uint8Array(await crypto.subtle.digest("SHA-256",bytes("GameShelf/v1/"+value)));
  if(typeof value==="string"&&/^[a-zA-Z0-9+/]{43}=?$/.test(value))return decode(value);
  throw Error("Invalid VAULT_KEY");
}
