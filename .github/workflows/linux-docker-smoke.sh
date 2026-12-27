#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const { createHash } = require("node:crypto");
  const raw = fs.readFileSync("deploy/linux/chromium-seccomp.json", "utf8");
  const expected = { names: ["clone", "setns", "unshare"], action: "SCMP_ACT_ALLOW" };
  assert.deepEqual(JSON.parse(raw).syscalls.at(-1), expected);
  const formatted = JSON.stringify(expected, null, "\t").split("\n").map(line => "\t\t" + line).join("\n");
  const upstreamEnd = "\n\t]\n}";
  const added = ",\n" + formatted + upstreamEnd;
  assert.ok(raw.endsWith(added));
  const baseline = raw.slice(0, -added.length) + upstreamEnd;
  assert.equal(createHash("sha256").update(baseline).digest("hex"),
    "9c1025c88ccaa517b648da571961838744ea2137f176bfe6a48b21294cae9c76");
  console.log("PASS: seccomp profile has only the Chromium namespace rule added to the Moby baseline");
'

temporary=$(mktemp -d "${TMPDIR:-/tmp}/imapy-docker.XXXXXXXX")
project="imapy-smoke-${temporary##*.}"
project=${project,,}
base=packages/ima-service/compose.yaml
override=(-f "$temporary/smoke.yaml")
export PROVIDER_IMAGE="$project:current"
export EXPLORER_IMAGE=ghcr.io/19chris19/explorer-ai-qa-demo:v0.7.0

compose() {
  docker compose --env-file /dev/null -p "$project" \
    -f "$base" "${override[@]}" "$@"
}

cleanup() {
  local result=$?
  if (( result != 0 )); then
    compose ps -a || true
    compose logs --no-color || true
  fi
  compose down --volumes || true
  rm -rf -- "$temporary"
}
trap cleanup EXIT

cat > "$temporary/smoke.yaml" <<'YAML'
services:
  ima-qa-web:
    image: ${PROVIDER_IMAGE}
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

compose build --build-arg SOURCE_REVISION="${GITHUB_SHA:-local-dev}" ima-qa-web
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
  assert.deepEqual(fs.readdirSync("/var/lib/apt/lists"), []);
  assert.deepEqual(fs.readdirSync("/var/cache/apt/archives").filter(file => file.endsWith(".deb")), []);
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

compose down --volumes
base=deploy/linux/compose.yaml
cat > "$temporary/smoke.yaml" <<'YAML'
services:
  provider-a:
    env_file: !reset []
    restart: "no"
    environment:
      NODE_OPTIONS: --require=/app/test-support/synthetic-ima.cjs --require=/app/test-support/synthetic-login.cjs
      SYNTHETIC_CONTROL_DIR: /app/runtime
      SYNTHETIC_SERVICE_ROOT: /app
      SYNTHETIC_BROWSER: real
      DEBUG: pw:browser
      IMA_QA_PROVIDER: ima-web-agent
      IMA_IMAPY_ENABLED: "1"
      IMA_WEB_AGENT_WEB_MODE: knowledge_agent
      IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: SCRUBBED_LIBRARY_0
      IMA_QA_API_TOKEN: synthetic-api
      IMA_QA_INTERNAL_SERVICE_TOKEN: synthetic-service
      IMA_QA_ADMIN_TOKEN: synthetic-admin
      IMA_WEB_AGENT_ACCOUNT_STORE_PATH: /app/runtime/accounts.json
      IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: /app/runtime/accounts.key
      IMA_QA_CONVERSATION_STORE_PATH: /app/runtime/conversations.json
      IMA_QA_EXERCISE_REPORT_STORE_PATH: /app/runtime/exercises.json
      IMA_IMAPY_DEVICE_CONTEXT_PATH: /app/runtime/devices.json
    volumes:
      - ../../packages/ima-service/test-support:/app/test-support:ro
  explorer-qa:
    env_file: !reset []
    environment:
      DEMO_COOKIE_SECRET: synthetic-cookie
      PROVIDER_A_API_TOKEN: synthetic-api
      PROVIDER_A_INTERNAL_SERVICE_TOKEN: synthetic-service
      PROVIDER_A_KNOWLEDGE_SCOPE_REF: ${SYNTHETIC_SCOPE:?}
YAML
export SYNTHETIC_SCOPE
SYNTHETIC_SCOPE=$(printf %s SCRUBBED_LIBRARY_0 | sha256sum | cut -d' ' -f1)

compose run --rm --no-deps provider-a node scripts/init-state.mjs
compose up -d --no-deps --wait --wait-timeout 90 provider-a
core_port=$(compose port provider-a 3000)
[[ "$core_port" == "127.0.0.1:${PROVIDER_HOST_PORT:-3317}" ]]
docker inspect "$(compose ps -q provider-a)" --format '{{json .NetworkSettings.Ports}}' |
  node -e '
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const ports = JSON.parse(fs.readFileSync(0, "utf8"));
    assert.deepEqual(Object.keys(ports), ["3000/tcp"]);
    assert.deepEqual(ports["3000/tcp"].map(binding => binding.HostIp), ["127.0.0.1"]);
  '
node --require ./packages/ima-service/test-support/block-real-ima.cjs -e '
  fetch("http://" + process.argv[1] + "/healthz", { signal: AbortSignal.timeout(5000) }).then(async response => {
    require("node:assert/strict").equal(response.status, 200);
    require("node:assert/strict").equal((await response.json()).ok, true);
    console.log("PASS: production core /healthz is reachable from the host only through the loopback binding");
  }).catch(error => { console.error(error); process.exitCode = 1; });
' "$core_port"
compose down --volumes

cat > "$temporary/isolation.yaml" <<'YAML'
services:
  provider-a:
    ports: !reset []
  gateway:
    ports: !override ["127.0.0.1::8080"]
    networks: [default, browser-access]
networks:
  default:
    internal: true
  browser-access:
YAML
override+=(-f "$temporary/isolation.yaml")

mkdir "$temporary/release"
gh release download service-v0.9.0-alpha.3 --repo "${GITHUB_REPOSITORY:?}" \
  --pattern imapy-service-0.9.0-alpha.3.tgz --dir "$temporary/release"
tar -xzf "$temporary/release/imapy-service-0.9.0-alpha.3.tgz" -C "$temporary/release"
old_image="$project:alpha.3"
docker build -t "$old_image" -f "$temporary/release/package/packages/ima-service/Dockerfile" "$temporary/release/package"
docker image inspect --format '{{index .RepoTags 0}} {{.Size}} bytes' "$old_image" "$PROVIDER_IMAGE"

# Leave Chrome and the service entry point unmodified in the running images.
compose run --rm --no-deps provider-a node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  (async () => {
    const { createState } = await import("./test-support/service-process.mjs");
    const fixture = await createState({ after() {} }, { settings: { IMA_WEB_AGENT_WEB_MODE: "knowledge_agent" } });
    for (const file of fs.readdirSync(fixture.state)) fs.cpSync(path.join(fixture.state, file), path.join("/app/runtime", file), { recursive: true });
  })().catch(error => { console.error(error); process.exitCode = 1; });
'

export SMOKE_BASE="$base" SMOKE_OVERRIDE="$temporary/smoke.yaml" SMOKE_ISOLATION="$temporary/isolation.yaml"
export SMOKE_PROJECT="$project" SMOKE_OLD_IMAGE="$old_image"
node --require ./packages/ima-service/test-support/block-real-ima.cjs --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const { SMOKE_BASE, SMOKE_OVERRIDE, SMOKE_ISOLATION, SMOKE_PROJECT, SMOKE_OLD_IMAGE, PROVIDER_IMAGE } = process.env;
const compose = (args, { image = PROVIDER_IMAGE, capture = false } = {}) => execFileSync('docker', [
  'compose', '--env-file', '/dev/null', '-p', SMOKE_PROJECT, '-f', SMOKE_BASE, '-f', SMOKE_OVERRIDE, '-f', SMOKE_ISOLATION, ...args,
], { env: { ...process.env, PROVIDER_IMAGE: image }, encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] })?.trim();
const port = (name, number) => compose(['port', name, number], { capture: true });
const control = (...args) => compose(['exec', '-T', 'provider-a', ...args]);
const admin = { Authorization: 'Bearer synthetic-admin', 'Content-Type': 'application/json' };
let base, headers, conversationId, modelSelection;

function coreRequest(route, { method = 'GET', body } = {}) {
  const text = compose(['exec', '-T', 'provider-a', 'node', '-e', `
    const [route, method, headers, body] = process.argv.slice(1);
    fetch('http://127.0.0.1:3000' + route, {
      method, headers: JSON.parse(headers), body, signal: AbortSignal.timeout(5000),
    }).then(async response => console.log(JSON.stringify({ status: response.status, body: await response.json() })))
      .catch(error => { console.error(error); process.exitCode = 1; });
  `, route, method, JSON.stringify(admin), ...(body === undefined ? [] : [JSON.stringify(body)])], { capture: true });
  return JSON.parse(text);
}

async function request(address, route, options, status = 200) {
  const res = await fetch(address + route, { signal: AbortSignal.timeout(15000), ...options });
  assert.equal(res.status, status, `${route}: ${res.status === status ? '' : await res.text()}`);
  return res;
}

async function until(label, check) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  assert.fail(label);
}

async function startImage(image) {
  compose(['up', '-d', '--wait', '--wait-timeout', '90'], { image });
  base = 'http://' + port('gateway', '8080');
  const container = compose(['ps', '-q', 'provider-a'], { capture: true });
  assert.equal(execFileSync('docker', ['inspect', '-f', '{{.Config.Image}}', container], { encoding: 'utf8' }).trim(), image);
  await until('core never became ready', () => coreRequest('/readyz').status === 200);
  await until('gateway never became ready', async () => {
    try { return (await fetch(base + '/api/qa/health', { signal: AbortSignal.timeout(4000) })).ok; } catch { return false; }
  });
}

async function submit(question) {
  const response = await request(base, '/api/qa/tasks', {
    method: 'POST', headers, body: JSON.stringify({ question, conversationId, modelSelection, requestId: randomUUID() }),
  }, 202);
  return (await response.json()).task.id;
}

async function openStream(id) {
  const response = await request(base, `/api/qa/tasks/${id}/events`, { headers, signal: AbortSignal.timeout(45000) });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let transcript = '';
  return async (pattern, rejectTerminal = false) => {
    while (!pattern.test(transcript)) {
      const next = await reader.read();
      if (next.done) break;
      transcript += next.value;
    }
    assert.match(transcript, pattern);
    if (rejectTerminal) assert.doesNotMatch(transcript, /^event: done\r?$/m);
    return transcript;
  };
}

async function history(...questions) {
  const response = await request(base, `/api/qa/conversations/${conversationId}`, { headers });
  const { messages } = await response.json();
  assert.deepEqual(messages.filter(row => row.role === 'user').map(row => row.content), questions);
  const answers = messages.filter(row => row.role === 'assistant').map(row => row.content);
  assert.equal(answers.length, questions.length);
  questions.forEach((question, index) => assert.ok(answers[index].includes(question), answers[index]));
}

async function answer(question, { drain = false } = {}) {
  control('touch', '/app/runtime/hold');
  const id = await submit(question);
  const read = await openStream(id);
  await read(/^event: delta\r?$/m, true);
  console.log(`PASS: first delta arrived before releasing the synthetic answer (${question})`);
  if (drain) {
    compose(['kill', '-s', 'SIGTERM', 'provider-a']);
    await until('service did not enter draining', () => {
      const response = coreRequest('/readyz');
      return response.status === 503 && response.body.reason === 'draining';
    });
  }
  control('rm', '/app/runtime/hold');
  if (!drain) {
    await read(/^event: done\r?$/m);
  } else {
    await until('in-flight shutdown did not exit cleanly', () => {
      const container = compose(['ps', '-a', '-q', 'provider-a'], { capture: true });
      const state = execFileSync('docker', ['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', container], { encoding: 'utf8' }).trim();
      return state === 'exited 0';
    });
  }
}

await startImage(SMOKE_OLD_IMAGE);
assert.match((await request(base, '/')).headers.get('content-type'), /text\/html/);
for (const route of ['/admin', '/admin.html', '/api/admin/bootstrap', '/internal/provider-a/tasks']) {
  await request(base, route, {}, 404);
}
console.log('PASS: homepage and private route isolation through the gateway');

const catalog = coreRequest('/api/admin/model-policy/refresh', { method: 'POST', body: {} });
assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
const ref = /"modelRef":"([a-f0-9]{64})"/u.exec(JSON.stringify(catalog.body))?.[1];
assert.ok(ref, 'no synthetic model in catalog');
const modelPolicy = coreRequest('/api/admin/model-policy', { method: 'PUT',
  body: { defaultModelRef: ref, allowedModelRefs: [ref] } });
assert.equal(modelPolicy.status, 200, JSON.stringify(modelPolicy.body));
modelSelection = { modelRef: ref, mode: 'quick' };
const create = await request(base, '/api/qa/conversations', { method: 'POST' }, 201);
const cookie = create.headers.get('set-cookie').split(';')[0];
headers = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
conversationId = (await create.json()).conversation.conversationId;
const first = 'synthetic first question', followup = 'synthetic follow-up', interrupted = 'synthetic shutdown question';
await answer(first);
await history(first);

await startImage(PROVIDER_IMAGE);
await history(first);
console.log('PASS: upgrade read history on the same volumes');

try {
  control('node', '-e', `
  const assert = require('node:assert/strict');
  const { chromium } = require('playwright-core');
  (async () => {
    const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => sessionStorage.setItem('ima-qa-admin-token', 'synthetic-admin'));
      await page.goto('http://127.0.0.1:3000/console.html');
      await page.getByRole('button', { name: '＋ 添加', exact: true }).click();
      await page.getByRole('textbox', { name: '账号叫什么' }).fill('synthetic-qr');
      const qr = page.waitForResponse(response => response.url().endsWith('/qr') && response.ok());
      await page.getByRole('button', { name: '开始扫码', exact: true }).click();
      const response = await qr;
      assert.match(response.headers()['content-type'], /image\\/png/);
      assert.match(response.headers()['cache-control'], /no-store/);
      const image = page.getByRole('img', { name: 'IMA 登录二维码' });
      await image.waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('img[alt="IMA 登录二维码"]')?.naturalWidth > 0);
      const cancelled = page.waitForResponse(response => response.request().method() === 'DELETE' &&
        response.url().includes('/api/admin/enrollments/') && response.ok());
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await cancelled;
    } finally {
      await browser.close();
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
`);
} catch (error) {
  const diagnostics = [
    ['host AppArmor user namespace restriction', () => execFileSync('cat', ['/proc/sys/kernel/apparmor_restrict_unprivileged_userns'], { stdio: 'inherit' })],
    ['Docker security options', () => execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { stdio: 'inherit' })],
    ['core user namespace probe', () => control('unshare', '-U', 'true')],
  ];
  for (const [label, probe] of diagnostics) {
    console.error(label);
    try { probe(); console.error('exit 0'); }
    catch (failure) { console.error(failure.message); }
  }
  throw error;
}
console.log('PASS: sandboxed headless Chromium produced the synthetic management QR');

await answer(followup);
await history(first, followup);
compose(['restart', 'provider-a', 'explorer-qa']);
await startImage(PROVIDER_IMAGE);
await history(first, followup);
console.log('PASS: same-conversation follow-up and history after restart');

await answer(interrupted, { drain: true });
await startImage(PROVIDER_IMAGE);
await history(first, followup, interrupted);
const arrivals = compose(['exec', '-T', 'provider-a', 'cat', '/app/runtime/questions.jsonl'], { capture: true });
assert.equal(arrivals.split('\n').length, 3, 'each question must reach the synthetic upstream once');
console.log('PASS: the active question completed during shutdown without a duplicate send');

await startImage(SMOKE_OLD_IMAGE);
await history(first, followup, interrupted);
console.log('PASS: rollback to the released alpha.3 image read the current history');
JS
