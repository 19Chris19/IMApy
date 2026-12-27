'use strict';

// Capture through packages/ima-login: the sign-in and that account's own device information, read from
// the same page and accepted only when both belong to the same identity.
const { getBkn, stringifyCookie } = require('./ima-web-agent-client');

const IMA_WEB_BASE_URL = 'https://ima.qq.com';
const QA_REQUESTS = `${IMA_WEB_BASE_URL}/cgi-bin/assistant/qa*`;
const MESSAGES = {
  login_device_context_timeout: '已识别登录身份，但没有在限定时间内读到本账号的设备信息；未保存账号，请重新扫码。',
  login_device_context_failed: '没读到设备信息，这次登录没有保存。IMA 官网可能改版了，重扫一次还不行就等更新',
  login_unexpected_qa: '登录页意外发起了提问，本次登录已停止；未保存账号。',
  login_browser_closed: '登录窗口已关闭；未保存账号，请重新发起接入。',
};
const publicError = error => Object.assign(new Error(MESSAGES[error?.code]
  || '登录身份与设备信息没有通过核对；未保存账号，请重新扫码。'),
{ code: /^login_[a-z_]+$/u.test(error?.code || '') ? error.code : 'login_device_context_failed', statusCode: 409 });

function within(promise, timeoutMs) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'login_device_context_timeout' })), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

function authFrom({ accountInfo }, deviceContext, deviceContextIssue) {
  return {
    headers: {
      'x-ima-cookie': stringifyCookie({ 'IMA-UID': accountInfo.userId, 'IMA-TOKEN': accountInfo.token,
        'IMA-REFRESH-TOKEN': accountInfo.refreshToken, 'TOKEN-TYPE': String(accountInfo.tokenType), 'UID-TYPE': String(accountInfo.idType) }),
      'x-ima-bkn': String(getBkn(accountInfo.token)),
    },
    tokenExpiresAt: accountInfo.tokenExpiresAt, refreshTokenExpiresAt: accountInfo.refreshTokenExpiresAt, deviceContext, deviceContextIssue,
  };
}

// Call before the page opens IMA, so its own requests can be compared with what is captured.
async function createDeviceLogin({ context, page, onProgress, deviceCaptureTimeoutMs }) {
  const login = await import('../../ima-login/src/index.mjs');
  const evaluate = async (expression, { awaitPromise, timeoutMs }) => {
    try { return await within(page.evaluate(expression), timeoutMs); }
    catch (error) {
      if (page.isClosed?.()) throw Object.assign(new Error(), { code: 'login_browser_closed' });
      // Before an account is seen the page may simply be loading or navigating.
      if (error.code === 'login_device_context_timeout' && (awaitPromise || capture.timedOut())) throw error;
      return undefined;
    }
  };
  const cookies = timeoutMs => within(context.cookies(IMA_WEB_BASE_URL), timeoutMs);
  const capture = login.createLoginCapture({ evaluate, cookies, onProgress, deviceCaptureTimeoutMs, allowDeviceTimeout: true });
  context.on('request', request => {
    try { capture.observeRequest(request.url(), request.headers()); } catch { /* A request that cannot be read proves nothing. */ }
  });
  // Signing in never asks a question.
  await context.route?.(QA_REQUESTS, route => route.abort());
  let done, deviceContext, deviceContextIssue;

  // The person may join the knowledge base in the same window: read the current sign-in, keep the device.
  async function current() {
    const snapshot = await evaluate(login.LOGIN_SNAPSHOT_EXPRESSION, { timeoutMs: 10000 });
    if (snapshot?.origin !== IMA_WEB_BASE_URL) throw Object.assign(new Error(), { code: 'login_device_origin_changed' });
    if (snapshot.userAgent !== done.userAgent) throw Object.assign(new Error(), { code: 'login_device_identity_mismatch' });
    const credentials = login.captureCredentials({ cookies: await cookies(10000), accountInfo: snapshot?.accountInfo, userAgent: done.userAgent });
    if (!credentials) return null;
    if (login.principal(credentials.accountInfo) !== login.principal(done.accountInfo)) throw Object.assign(new Error(), { code: 'login_capture_conflict' });
    return credentials;
  }

  // null means not signed in yet.
  return async () => {
    try {
      let credentials;
      if (done) credentials = await current();
      else {
        let step;
        do step = await capture.next(); while (step.immediately);
        credentials = done = step.credentials;
        if (done && step.deviceContextMissing) deviceContextIssue = 'login_device_context_timeout';
        else if (done) {
          deviceContext = { deviceInfo: done.deviceInfo, clientIdentity: done.clientIdentity, userAgent: done.userAgent };
        }
      }
      return credentials ? authFrom(credentials, deviceContext, deviceContextIssue) : null;
    } catch (error) { throw publicError(error); }
  };
}

module.exports = { createDeviceLogin };
