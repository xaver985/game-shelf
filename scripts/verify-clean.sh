#!/usr/bin/env bash
set -euo pipefail
# Run inside the unpacked archive, without an account or any live credentials.
test -n "$RUNNER_TEMP"
test "$PWD" = "$RUNNER_TEMP/source"
test ! -e .git
test ! -e .env
test ! -e .local-token
test -s LICENSE
test -s THIRD_PARTY_NOTICES.md
npm test
node --check smoke.mjs
node --check login.mjs
node --check src/stdio.mjs
npm install --no-save --package-lock=false
export PATH="$PWD/node_modules/.bin:$PATH"
export WRANGLER_SEND_METRICS=false
npm run deploy -- --dry-run
wrangler d1 migrations apply DB --local
wrangler d1 migrations apply DB --local
wrangler d1 execute DB --local --command 'SELECT count(*) FROM vault'
wrangler deploy --dry-run -c wrangler.legacy.toml
cat > .env.deploy <<EOF
WORKER_NAME=gameshelf-test
ACCESS_TEAM_DOMAIN=test.cloudflareaccess.com
ACCESS_AUD=$(printf 'a%.0s' {1..64})
HOSTNAME_FQDN=games.example.test
D1_ID=00000000-0000-4000-8000-000000000000
D1_NAME=gameshelf-test
EOF
npm run deploy -- --dry-run
wrangler secret list --help | grep -q -- '--format'
sed 's/replace-with-d1-id/00000000-0000-4000-8000-000000000000/' wrangler.access.example.toml > wrangler.access.toml
wrangler d1 execute DB --local -c wrangler.access.toml --file schema.sql
wrangler d1 execute DB --local -c wrangler.access.toml --command 'SELECT count(*) FROM vault'
# Exercise the deployable module directly, without starting a source watcher.
wrangler deploy --dry-run -c wrangler.toml --outdir "$RUNNER_TEMP/build"
wrangler dev "$RUNNER_TEMP/build/worker.js" --no-bundle -c wrangler.toml --local --port 8787 > "$RUNNER_TEMP/worker.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
for i in {1..30}; do
  if curl --silent -o /dev/null http://127.0.0.1:8787/setup; then break; fi
  sleep 1
done
for path in setup mcp; do
  status=$(curl --silent -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/$path)
  echo "Anonymous /$path $status"
  test "$status" = 401
done
