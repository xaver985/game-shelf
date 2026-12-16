const bytes=s=>new TextEncoder().encode(s);
const encode=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
const decode=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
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
  async function lock(fn){
    const owner=crypto.randomUUID();
    const result=await db.prepare("INSERT INTO vault(name,value,expires) VALUES('lock',?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value,expires=excluded.expires WHERE vault.expires<?").bind(owner,Date.now()+60000,Date.now()).run();
    if(result.meta.changes!==1)throw Error("ITAD token store busy");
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
