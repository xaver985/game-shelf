// Probe only a deployment you own. No tokens, redirects, or game data.
import assert from "node:assert/strict";
const base=new URL(process.argv[2]);
assert.equal(base.protocol,"https:");
const request=(url,init={})=>fetch(url,{redirect:"manual",signal:AbortSignal.timeout(12000),...init});
const page=await request(new URL("/setup",base),{headers:{Accept:"text/html"}});
console.log("Anonymous setup",page.status);
assert([401,403,302,303,307].includes(page.status));
const res=await request(new URL("/mcp",base),{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json, text/event-stream"},
  body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})});
console.log("Anonymous MCP",res.status);
assert.equal(res.status,401);
const meta=res.headers.get("WWW-Authenticate")?.match(/resource_metadata="([^"]+)"/i)?.[1];
assert(meta,"Missing OAuth discovery challenge");
const trusted=url=>{
  const u=new URL(url);
  assert(u.protocol==="https:"&&(u.origin===base.origin||u.hostname.endsWith(".cloudflareaccess.com")));
  return u;
};
const doc=await request(trusted(meta));
console.log("Protected resource metadata",doc.status);
assert.equal(doc.status,200);
const metadata=await doc.json();
assert.equal(new URL(metadata.resource).origin,base.origin);
console.log("Resource path",new URL(metadata.resource).pathname);
const issuer=trusted(metadata.authorization_servers[0]);
const auth=await request(new URL("/.well-known/oauth-authorization-server"+issuer.pathname.replace(/\/$/,""),issuer));
console.log("Authorization server metadata",auth.status);
assert.equal(auth.status,200);
const config=await auth.json();
for(const field of ["registration_endpoint","authorization_endpoint","token_endpoint"])trusted(config[field]);
assert(config.code_challenge_methods_supported.includes("S256"));
console.log("OAuth discovery and PKCE OK");
