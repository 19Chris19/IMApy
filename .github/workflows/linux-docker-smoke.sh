#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
temporary=$(mktemp -d "${TMPDIR:-/tmp}/imapy-docker.XXXXXXXX")
project="imapy-smoke-${temporary##*.}"
project=${project,,}

compose() {
  docker compose --env-file /dev/null -p "$project" \
    -f packages/ima-service/compose.yaml -f "$temporary/smoke.yaml" "$@"
}

cleanup() {
  local result=$?
  if (( result != 0 )); then
    compose ps -a || true
    compose logs --no-color || true
  fi
  compose down --volumes || true
  rm -f "$temporary/smoke.yaml"
  rmdir "$temporary"
}
trap cleanup EXIT

cat > "$temporary/smoke.yaml" <<'YAML'
services:
  ima-qa-web:
    env_file: !reset []
    ports: !reset []
    environment:
      NODE_OPTIONS: --require=/fixture/block-real-ima.cjs
      PORT: "3000"
      IMA_QA_PROVIDER: ima-web-agent
      IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: "123456"
      IMA_QA_API_TOKEN: synthetic-api
      IMA_QA_INTERNAL_SERVICE_TOKEN: synthetic-service
      IMA_QA_ADMIN_TOKEN: synthetic-admin
      IMA_WEB_AGENT_ACCOUNT_STORE_PATH: /app/runtime/accounts.json
      IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: /app/runtime/accounts.key
      IMA_QA_CONVERSATION_STORE_PATH: /app/runtime/conversations.json
      IMA_QA_EXERCISE_REPORT_STORE_PATH: /app/runtime/exercises.json
    volumes:
      - smoke-state:/app/runtime
      - ./test-support/block-real-ima.cjs:/fixture/block-real-ima.cjs:ro
networks:
  default:
    internal: true
volumes:
  smoke-state:
YAML

check_http() {
  compose exec -T ima-qa-web node -e '
    const assert = require("node:assert/strict");
    (async () => {
      const health = await fetch("http://127.0.0.1:3000/healthz");
      assert.equal(health.status, 200);
      assert.equal((await health.json()).ok, true);
      const ready = await fetch("http://127.0.0.1:3000/readyz");
      assert.equal(ready.status, 503);
      const state = await ready.json();
      assert.equal(state.ready, false);
      assert.equal(state.reason, "no_ready_account");
      assert.equal(state.accounts.total, 0);
      console.log("PASS: /healthz 200 and empty pool /readyz 503 (no_ready_account)");
    })().catch(error => { console.error(error); process.exitCode = 1; });
  '
}

compose build ima-qa-web
compose run --rm --no-deps ima-qa-web node scripts/init-state.mjs
compose up -d --wait --wait-timeout 90
check_http

compose exec -T ima-qa-web node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const user = require("node:os").userInfo();
  assert.equal(user.username, "node");
  assert.notEqual(user.uid, 0);
  const pidOne = fs.readFileSync("/proc/1/status", "utf8");
  assert.equal(Number(/^Uid:\s+(\d+)/m.exec(pidOne)[1]), user.uid);
  console.log("PASS: the service runs as node");
  assert.throws(() => fs.writeFileSync("/home/node/smoke", ""), { code: "EROFS" });
  const temporary = fs.mkdtempSync("/tmp/imapy-smoke-");
  fs.rmdirSync(temporary);
  console.log("PASS: root filesystem is read-only and /tmp is writable");
  assert.equal(fs.statSync("/app/runtime").mode & 0o777, 0o700);
  assert.equal(fs.statSync("/app/runtime").uid, user.uid);
  assert.match(fs.readFileSync("/app/LICENSE", "utf8"), /MIT License/);
  JSON.parse(fs.readFileSync("/app/source-provenance.json", "utf8"));
  assert.ok(fs.existsSync(process.env.IMA_WEB_AGENT_ACCOUNT_STORE_PATH));
  fs.writeFileSync("/app/runtime/smoke-marker", "volume persisted\n", { mode: 0o600 });
  console.log("PASS: private runtime directory, initialized account store, MIT license and provenance");
'

before=$(compose ps -q ima-qa-web)
compose up -d --force-recreate --wait --wait-timeout 90
after=$(compose ps -q ima-qa-web)
[[ -n "$before" && -n "$after" && "$before" != "$after" ]]
check_http
compose exec -T ima-qa-web node -e '
  const fs = require("node:fs");
  require("node:assert/strict").equal(fs.readFileSync("/app/runtime/smoke-marker", "utf8"), "volume persisted\n");
  console.log("PASS: runtime data survived container replacement");
'
