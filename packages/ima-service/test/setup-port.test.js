const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('setup enrolment hint uses the selected host port without exposing secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-setup-'));
  try {
    const result = spawnSync(process.execPath, ['scripts/setup-provider-a.mjs', '--kb', '999000111', '--allowed-origins', '', '--host-port', '3317', '--env', path.join(dir, '.env'),
      '--deployment', 'node', '--state-dir', path.join(dir, 'state')], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /--server-url http:\/\/127\.0\.0\.1:3317/);
    const env = fs.readFileSync(path.join(dir, '.env'), 'utf8');
    assert.equal(env.split('\n').find(line => line.startsWith('ALLOWED_ORIGINS=')), 'ALLOWED_ORIGINS=');
    const secret = env.match(/^IMA_QA_ADMIN_TOKEN=(.+)$/m)[1];
    assert.equal(result.stdout.includes(secret), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deployment configuration resolves a share before creating the config or state directory', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'share.log');
  const configure = (name, value) => spawnSync(process.execPath, ['--require', './test-support/synthetic-share.cjs',
    'scripts/setup-provider-a.mjs', '--kb=' + value, '--allowed-origins', '', '--env', path.join(dir, name + '.env'),
    '--deployment', 'node', '--state-dir', path.join(dir, name)], {
    encoding: 'utf8', env: { PATH: process.env.PATH, SYNTHETIC_SHARE_LOG: log },
  });
  const library = name => fs.readFileSync(path.join(dir, name + '.env'), 'utf8')
    .match(/^IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=(.*)$/mu)?.[1];
  assert.equal(configure('direct', '7000000000000001').status, 0);
  assert.equal(configure('link', 'https://ima.qq.com/wiki/?knowledgeBaseId=7000000000000001').status, 0);
  assert.equal(library('link'), '7000000000000001');
  assert.equal(fs.existsSync(log), false);
  const share = key => 'https://ima.qq.com/wiki/?shareId=' + key.repeat(64);
  const denied = configure('denied', share('1'));
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /knowledge_share_login_required/u);
  assert.doesNotMatch(denied.stderr, /shareId=|synthetic upstream/u);
  assert.equal(fs.existsSync(path.join(dir, 'denied.env')), false);
  assert.equal(fs.existsSync(path.join(dir, 'denied')), false);
  const completed = configure('shared', share('a'));
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(library('shared'), '7000000000000001');
  assert.equal(fs.readFileSync(log, 'utf8'), '1\na\n');
});
