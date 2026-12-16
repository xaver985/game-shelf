import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const read=p=>readFileSync(p,"utf8");
test("managed template requests only the vault secret and migrates before deployment",()=>{
  const pkg=JSON.parse(read("package.json"));
  assert.equal(read(".env.example").trim(),"VAULT_KEY=");
  assert.equal(read("migrations/0001_vault.sql").trim(),read("schema.sql").trim());
  assert.equal(pkg.scripts["deploy:button"],"wrangler d1 migrations apply DB --remote && wrangler deploy");
  const config=read("wrangler.toml");
  for(const name of ["DB","PUBLIC_ORIGIN","ACCESS_AUD","ACCESS_TEAM_DOMAIN","VAULT_KEY"]){
    assert(pkg.cloudflare.bindings[name].description);
    if(name!=="VAULT_KEY")assert(config.includes(name));
  }
  assert(!config.includes("VAULT_KEY"));
  assert.match(config,/workers_dev = false/);
  assert.match(config,/preview_urls = false/);
});
