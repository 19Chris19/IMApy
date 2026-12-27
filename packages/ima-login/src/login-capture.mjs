import { fail } from './errors.mjs';
import { captureCredentials, describeCaptureShape } from './credentials.mjs';
import { IMA_ORIGIN, LOGIN_SNAPSHOT_EXPRESSION, assertDeviceModuleURL, deviceCaptureExpression,
  observedClientCarrier, sameAccount, verifyDeviceCapture } from './login-device-context.mjs';

// One login capture, independent of how the browser is driven. The caller supplies:
//   evaluate(expression, { awaitPromise, timeoutMs }) -> value, or undefined when the page threw
//   cookies(timeoutMs) -> cookies of the IMA origin
// and reports every request of the login page through observeRequest().
export function createLoginCapture({ evaluate, cookies, userAgent, deviceCaptureTimeoutMs = 25000,
  allowDeviceTimeout = false, allowDeviceFailure = false, deviceSetupFailed = false, onProgress = () => {} }) {
  let carrier, observationError, deadline, bounded = false, initialAccount, capturedDevice, result;
  // Once an account is seen, every further step shares one deadline.
  const budget = (maximum = 10000) => {
    if (deadline === undefined) return maximum;
    const remaining = deadline - Date.now();
    if (remaining <= 0) fail('login_device_context_timeout');
    bounded = remaining <= maximum;
    return Math.min(maximum, remaining);
  };
  const wait = { retry: true }, again = { retry: true, immediately: true };
  async function readCredentials(snapshot, timeoutMs) {
    userAgent ??= snapshot.userAgent;
    if (snapshot.userAgent !== userAgent) fail('login_device_identity_mismatch');
    const found = await cookies(timeoutMs);
    let credentials;
    try { credentials = captureCredentials({ cookies: found, accountInfo: snapshot.accountInfo, userAgent }); }
    catch (error) {
      onProgress({ phase: 'capture_fields_rejected', shape: describeCaptureShape({ cookies: found, accountInfo: snapshot.accountInfo }) });
      throw error;
    }
    if (initialAccount && (!credentials || !sameAccount(credentials.accountInfo, initialAccount))) fail('login_capture_conflict');
    return credentials;
  }
  async function advance() {
    if (observationError) fail(observationError);
    if (deadline !== undefined && Date.now() >= deadline) fail('login_device_context_timeout');
    const snapshot = await evaluate(LOGIN_SNAPSHOT_EXPRESSION, { timeoutMs: budget() });
    if (snapshot === undefined) return wait;
    if (!snapshot || snapshot.origin !== IMA_ORIGIN) {
      if (initialAccount) fail('login_device_origin_changed');
      return wait;
    }
    const credentials = await readCredentials(snapshot, budget());
    if (!credentials) return wait;
    if (!initialAccount) {
      initialAccount = credentials.accountInfo; deadline = Date.now() + deviceCaptureTimeoutMs;
      onProgress('capturing_device_context');
    }
    if (deviceSetupFailed) fail('login_device_setup_failed');
    if (!capturedDevice) {
      if (!Array.isArray(snapshot.modules) || snapshot.modules.length > 1) fail('login_device_resource_ambiguous');
      if (!snapshot.modules.length) return wait;
      capturedDevice = await evaluate(deviceCaptureExpression(assertDeviceModuleURL(snapshot.modules[0])),
        { awaitPromise: true, timeoutMs: budget(25000) });
      if (!capturedDevice) fail('login_device_context_failed');
      // Re-read the account/origin after the async device SDK completed.
      return again;
    }
    if (!carrier) return wait;
    if (Date.now() >= deadline) fail('login_device_context_timeout');
    if (observationError) fail(observationError);
    result = { credentials: { ...credentials, ...verifyDeviceCapture(capturedDevice, carrier, credentials.accountInfo, userAgent) } };
    return result;
  }
  return {
    budget,
    timedOut: () => deadline !== undefined && (bounded || Date.now() >= deadline),
    observeRequest(rawURL, headers) {
      let url;
      try { url = new URL(rawURL); } catch { return; }
      if (url.origin !== IMA_ORIGIN || url.username || url.password || !url.pathname.startsWith('/cgi-bin/')) return;
      if (url.pathname === '/cgi-bin/assistant/qa') { observationError = 'login_unexpected_qa'; return; }
      try { const observed = observedClientCarrier(headers); if (observed) carrier = observed; }
      catch { observationError = 'login_capture_conflict'; }
    },
    // Returns { credentials } when complete, with deviceContextMissing on an opt-in login-only result.
    async next() {
      if (result) return result;
      try { return await advance(); }
      catch (error) {
        const timedOut = allowDeviceTimeout && error.code === 'login_device_context_timeout';
        const missing = allowDeviceFailure && ['login_device_context_failed', 'login_device_setup_failed'].includes(error.code);
        if (!initialAccount || (!timedOut && !missing)) throw error;
        const snapshot = await evaluate(LOGIN_SNAPSHOT_EXPRESSION, { timeoutMs: 10000 });
        if (snapshot?.origin !== IMA_ORIGIN) fail('login_device_origin_changed');
        const credentials = await readCredentials(snapshot, 10000);
        if (observationError) fail(observationError);
        if (!Array.isArray(snapshot.modules) || snapshot.modules.length > 1) fail('login_device_resource_ambiguous');
        if (snapshot.modules.length) assertDeviceModuleURL(snapshot.modules[0]);
        if (carrier && !sameAccount(carrier.account, credentials.accountInfo)) fail('login_device_identity_unproved');
        if (capturedDevice && carrier) verifyDeviceCapture(capturedDevice, carrier, credentials.accountInfo, userAgent);
        result = { credentials, deviceContextMissing: true, deviceContextIssue: error.code };
        return result;
      }
    },
  };
}
