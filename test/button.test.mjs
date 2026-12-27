import test from "node:test";
import assert from "node:assert/strict";
import {readdirSync,readFileSync} from "node:fs";
const read=p=>readFileSync(p,"utf8");
test("managed template requests only the vault secret and migrates before deployment",()=>{
  const pkg=JSON.parse(read("package.json"));
  assert.equal(read(".env.example").trim(),"VAULT_KEY=");
  const files=readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort();
  assert.deepEqual(files.slice(0,5),["0001_vault.sql","0002_snapshot.sql","0003_publication.sql",
    "0004_evidence.sql","0005_staging_guards.sql"]);
  const vault=read("migrations/0001_vault.sql");
  assert.equal(vault.trim(),"CREATE TABLE IF NOT EXISTS vault (name TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL DEFAULT 0);");
  assert.equal(read("schema.sql").split("\n")[0],vault.trim());
  assert.equal(read("schema.sql"),files.map(f=>read("migrations/"+f)).join(""));
  assert.equal(pkg.scripts["deploy:button"],"node scripts/dispatch.mjs");
  const config=read("wrangler.toml");
  for(const name of ["DB","PUBLIC_ORIGIN","ACCESS_AUD","ACCESS_TEAM_DOMAIN","VAULT_KEY"]){
    assert(pkg.cloudflare.bindings[name].description);
    if(name!=="VAULT_KEY")assert(config.includes(name));
  }
  assert(!config.includes("VAULT_KEY"));
  assert.match(config,/workers_dev = false/);
  assert.match(config,/preview_urls = false/);
});

test("both language guides point to the public template and include their diagrams",()=>{
  for(const suffix of ["",".zh-CN"]){
    const guide="DEPLOY"+suffix+".md";
    const readme=read("README"+suffix+".md");
    assert(readme.includes("("+guide+")"));
    for(const doc of [readme,read(guide)])
      assert(doc.includes("https://deploy.workers.cloudflare.com/?url=https://github.com/xaver985/game-shelf)"));
    assert(read(read(guide).match(/\((docs\/setup-[a-z]+\.svg)\)/)[1]).startsWith("<svg"));
  }
});
