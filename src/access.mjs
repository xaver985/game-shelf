// ctx.access is supplied by the Workers runtime after Access authenticates
// this invocation. Never substitute a caller-supplied identity header.
function decode(value){
  const s=value.replace(/-/g,"+").replace(/_/g,"/");
  return Uint8Array.from(atob(s.padEnd(Math.ceil(s.length/4)*4,"=")),c=>c.charCodeAt(0));
}
const unpack = s=>JSON.parse(new TextDecoder().decode(decode(s)));

export async function accessFailure(req,env,ctx,send=fetch){
  if(!env.ACCESS_AUD || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_TEAM_DOMAIN))
    return "configuration";
  if(new URL(req.url).origin!==env.PUBLIC_ORIGIN)return "origin";
  const access=ctx?.access;
  if(access?.aud != null){
    return [access.aud].flat().includes(env.ACCESS_AUD)?null:"audience";
  }
  const cookie=req.headers.get("Cookie")?.split(/;\s*/).find(x=>x.startsWith("CF_Authorization="));
  const raw=req.headers.get("Cf-Access-Jwt-Assertion") || cookie?.slice("CF_Authorization=".length);
  if(!raw||raw.length>16384)return "session";
  let phase="format";
  try {
    const parts=raw.split(".");
    if(parts.length!==3)return phase;
    const [a,b,sig]=parts, header=unpack(a),claims=unpack(b);
    const issuer="https://"+env.ACCESS_TEAM_DOMAIN, now=Date.now()/1000;
    if(header.alg!=="RS256"||!header.kid||claims.iss!==issuer||
       ![claims.aud].flat().includes(env.ACCESS_AUD)||!claims.sub||
       !Number.isFinite(claims.exp)||claims.exp<=now||claims.nbf>now||claims.iat>now+30)return "claims";
    phase="certs";
    const response=await send(issuer+"/cdn-cgi/access/certs",{redirect:"manual",signal:AbortSignal.timeout(6000),cf:{cacheTtl:300,cacheEverything:true}});
    if(!response.ok)return phase;
    const jwk=(await response.json()).keys.find(k=>k.kid===header.kid&&k.kty==="RSA");
    if(!jwk)return "key";
    phase="signature";
    const key=await crypto.subtle.importKey("jwk",{kty:"RSA",e:jwk.e,n:jwk.n},{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
    const ok=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,decode(sig),new TextEncoder().encode(a+"."+b));
    return ok?null:phase;
  } catch {return phase;}
}
export async function authorized(req,env,send=fetch){
  return (await accessFailure(req,env,undefined,send))===null;
}
