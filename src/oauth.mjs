import {retryAfter} from "./values.mjs";
import {discard} from "./requests.mjs";

// All provider errors are mapped to fixed strings; never echo tokens or response bodies.
export const loginRequired = "ITAD login required: run npm run login";
const unavailable = "ITAD authorization unavailable";
const valid = s => typeof s === "string" && s.length > 0 && !/\s/.test(s);

export class ExchangeError extends Error {
  constructor(reason,status=0){
    super(reason==="invalid_grant"?loginRequired:unavailable);
    this.reason=reason;
    this.status=status;
  }
}
export async function exchange(env, grant, send = fetch, now = Date.now) {
  const {ITAD_CLIENT_ID: client_id, ITAD_CLIENT_SECRET: client_secret} = env;
  if (!client_id || !client_secret) throw Error("Set ITAD_CLIENT_ID and ITAD_CLIENT_SECRET");
  let response;
  try {
    response=await send("https://isthereanydeal.com/oauth/token/", {
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(20000),
      headers:{"Content-Type":"application/x-www-form-urlencoded;charset=UTF-8","Accept":"application/json"},
      body:new URLSearchParams({...grant,client_id,client_secret}).toString()
    });
  } catch {throw new ExchangeError("transport");}
  // Manual mode also works on legacy workerd. Never forward grants to a redirect.
  if(response.status>=300 && response.status<400)throw new ExchangeError("redirect",response.status);
  if(response.status===429){
    const error=new ExchangeError("http",429);
    error.retryAfterSeconds=retryAfter(response,now());
    discard(response);
    throw error;
  }
  const data=await response.json().catch(()=>null);
  if(!response.ok){
    const reason=["invalid_grant","invalid_client","invalid_request","invalid_scope","unauthorized_client",
      "unsupported_grant_type","temporarily_unavailable","server_error"].includes(data?.error)?data.error:"http";
    throw new ExchangeError(reason,response.status);
  }
  if(!data)throw new ExchangeError("format");
  if(!valid(data.access_token))throw new ExchangeError("access");
  if(data.refresh_token && !valid(data.refresh_token))throw new ExchangeError("refresh");
  if(data.token_type && String(data.token_type).trim().toLowerCase()!=="bearer")
    throw new ExchangeError("type");
  const lifetime=Number(data.expires_in);
  if(data.expires_in!=null && !(Number.isSafeInteger(lifetime) && lifetime>0))
    throw new ExchangeError("lifetime");
  return {
    access: data.access_token,
    refresh: data.refresh_token || grant.refresh_token || null,
    expires: lifetime ? now() + lifetime * 1000 : null,
    client: client_id
  };
}

// The store serializes refreshes, including across CLI processes in one directory.
export function tokenProvider(env, store, send = fetch, now = Date.now) {
  return async (rejected,signal) => {
    const current = token => {
      if (!valid(token?.access) || (token.client && token.client !== env.ITAD_CLIENT_ID))
        throw Error(loginRequired);
      if (rejected !== undefined) return token.access !== rejected;
      return !token.expires || token.expires > now() + (token.refresh ? 30000 : 0);
    };
    signal?.throwIfAborted();
    const first = await store.read();
    if (current(first)) return first.access;
    signal?.throwIfAborted();
    return store.lock(async () => {
      signal?.throwIfAborted();
      const old = await store.read();
      // After exchange starts the refresh token may have rotated. Always
      // finish writing the new credentials and releasing the lock.
      signal?.throwIfAborted();
      if (current(old)) return old.access;
      // A peer may have rotated into the normal 30-second refresh window.
      if (old.access !== first.access && old.expires > now()) return old.access;
      if (!valid(old.refresh)) throw Error(loginRequired);
      let next;
      try {
        next = await exchange(env, {grant_type:"refresh_token",refresh_token:old.refresh}, send, now);
      } catch (err) {
        if (err.message === loginRequired) await store.write({reauthorize:true});
        throw err;
      }
      await store.write(next);
      return next.access;
    }, {wait:true,signal});
  };
}
