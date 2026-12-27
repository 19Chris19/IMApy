const assert = require('node:assert/strict');
const test = require('node:test');
const { getConfig } = require('../src/config');

const env = {
  IMA_QA_PROVIDER: 'ima-web-agent',
  IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: 'synthetic-library',
  IMA_QA_CONVERSATION_STORE_PATH: '/synthetic/conversations.json',
};
const withFile = { ...env, IMA_IMAPY_DEVICE_CONTEXT_PATH: '/synthetic/devices.json' };

test('an enrollment device file enables capture with the switch unset', () => {
  assert.equal(getConfig(env).webAgent.enrollmentDeviceCapture, false);
  assert.equal(getConfig(withFile).webAgent.enrollmentDeviceCapture, true);
});

test('enrollment device capture explicitly disabled stays off with or without a file', () => {
  for (const settings of [env, withFile]) {
    const config = getConfig({ ...settings, IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE: '0' });
    assert.equal(config.webAgent.enrollmentDeviceCapture, false);
  }
});

test('enrollment device capture explicitly enabled still requires a file', () => {
  const enabled = { IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE: '1' };
  assert.throws(() => getConfig({ ...env, ...enabled }), /requires IMA_IMAPY_DEVICE_CONTEXT_PATH/u);
  assert.equal(getConfig({ ...withFile, ...enabled }).webAgent.enrollmentDeviceCapture, true);
});
