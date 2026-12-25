// Kept from the retired OpenAPI client (src/ima-client.js in the source project).
// app.js applies this classification to every provider's errors, including IMA Web Agent.
const IMA_OPENAPI_QUOTA_EXCEEDED_CODE = 200005;

class IMAOpenAPIQuotaExceededError extends Error {
  constructor(message = 'IMA OpenAPI 请求超量，请明日再试', options = {}) {
    super(message);
    this.name = 'IMAOpenAPIQuotaExceededError';
    this.code = IMA_OPENAPI_QUOTA_EXCEEDED_CODE;
    this.imaMessage = message;
    this.exceededAt = options.exceededAt || new Date().toISOString();
    this.reason = 'openapi_quota_exceeded';
  }
}

function isOpenAPIQuotaExceededError(error) {
  if (!error) {
    return false;
  }
  return (
    error instanceof IMAOpenAPIQuotaExceededError ||
    Number(error.code) === IMA_OPENAPI_QUOTA_EXCEEDED_CODE ||
    /请求超量|明日再试/.test(`${error.message || ''} ${error.imaMessage || ''}`)
  );
}

module.exports = { IMAOpenAPIQuotaExceededError, isOpenAPIQuotaExceededError };
