const crypto = require('node:crypto');
const path = require('node:path');

function createSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

function buildProviderAEnv(options = {}) {
  const sharedKnowledgeBaseId = cleanRequired(
    options.sharedKnowledgeBaseId,
    'IMA Web 共享知识库 ID',
  );
  const adminToken = cleanRequired(options.adminToken || createSecret(), 'IMA_QA_ADMIN_TOKEN');
  const allowedOrigins = cleanSingleLine(options.allowedOrigins || '');
  const port = cleanPort(options.port || '3000', 'PORT');
  const hostPort = cleanPort(options.hostPort || '3117', 'HOST_PORT');
  // Default is the container's fixed volume path; native installs pass their own directory.
  const stateDirectory = cleanSingleLine(options.stateDirectory || '/app/runtime');
  if (!path.posix.isAbsolute(stateDirectory) && !path.win32.isAbsolute(stateDirectory)) throw new Error('数据目录必须是绝对路径');
  // Forward slashes also work on Windows, and dotenv would misread backslashes.
  const state = name => escapeEnvValue(`${stateDirectory.startsWith('/') ? stateDirectory : stateDirectory.replaceAll('\\', '/')}/${name}`.replace(/\/{2,}(?=[^/]*$)/, '/'));

  const lines = [
    '# IMA QA Provider A deployment configuration.',
    '# This file is private. Do not commit it or send it to anyone.',
    'IMA_QA_PROVIDER=ima-web-agent',
    `PORT=${port}`,
    `HOST_PORT=${hostPort}`,
    'HOST_BIND=127.0.0.1',
    // Not for containers: port mapping cannot reach a loopback listener.
    ...(options.listenAddress ? ['# Remove this line to listen on every network interface.', `IMA_QA_LISTEN_ADDRESS=${cleanSingleLine(options.listenAddress)}`] : []),
    '',
    '# IMA Web shared knowledge base numeric ID. This is not the OpenAPI base64 ID.',
    `IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=${escapeEnvValue(sharedKnowledgeBaseId)}`,
    'IMA_WEB_AGENT_MODEL_ID=official_3',
    'IMA_WEB_AGENT_MODEL_TYPE=3',
    '',
    '# Private persisted state, always absolute. Back up the whole directory with mode 700.',
    `IMA_WEB_AGENT_ACCOUNT_STORE_PATH=${state('ima-web-agent-accounts.json')}`,
    `IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH=${state('ima-web-agent-accounts.key')}`,
    `IMA_QA_CONVERSATION_STORE_PATH=${state('ima-qa-conversations.json')}`,
    '# 仅为回退到旧版保留。当前版问答服务不使用此设置。',
    // Older releases require this path at startup after rollback.
    `IMA_QA_EXERCISE_REPORT_STORE_PATH=${state('ima-qa-account-pool-exercises.json')}`,
    'IMA_QA_CONVERSATION_TTL_MS=604800000',
    '',
    '# The admin token protects account enrolment and account operations.',
    `IMA_QA_ADMIN_TOKEN=${escapeEnvValue(adminToken)}`,
    '# Keep IMA_QA_API_TOKEN empty when using the bundled same-origin chat page.',
    '# IMA_QA_API_TOKEN=',
    '# Leave empty for the bundled same-origin chat page. Add exact origins to allow an external iframe or API call.',
    `ALLOWED_ORIGINS=${escapeEnvValue(allowedOrigins)}`,
    'TRUST_PROXY=false',
    'IMA_QA_HEALTH_DETAILS=basic',
    '',
    '# Public traffic controls. One active ask per IMA account is the stable baseline.',
    '# Auto mode follows the number of enabled accounts without restarting the service.',
    'IMA_QA_ACCOUNT_POOL_CAPACITY_MODE=auto',
    'IMA_QA_MAX_CONCURRENT_ASK=auto',
    'IMA_QA_QUEUE_LIMIT=30',
    'IMA_QA_REQUEST_TIMEOUT_MS=180000',
    'IMA_QA_RATE_LIMIT_WINDOW_MS=60000',
    'IMA_QA_RATE_LIMIT_MAX=20',
    '',
    '# IMA refreshes web auth with the saved refresh token before it expires.',
    '# Admin refresh and check use a bounded init_session probe only; no knowledge-base question is sent.',
    'IMA_WEB_AGENT_HEALTH_CHECK_TIMEOUT_MS=15000',
    'IMA_WEB_AGENT_REFRESH_SKEW_MS=600000',
    'IMA_WEB_AGENT_REFRESH_INTERVAL_MS=60000',
  ];
  return `${lines.join('\n')}\n`;
}

function cleanRequired(value, name) {
  const text = cleanSingleLine(value);
  if (!text) {
    throw new Error(`${name}不能为空`);
  }
  return text;
}

function cleanSingleLine(value) {
  return String(value || '').replace(/[\r\n]+/g, '').trim();
}

function cleanPort(value, name) {
  const port = Number(cleanSingleLine(value));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name}必须是 1 到 65535 之间的端口`);
  }
  return String(port);
}

function escapeEnvValue(value) {
  const text = cleanSingleLine(value);
  if (!/[\s#'"\\]/.test(text)) {
    return text;
  }
  return JSON.stringify(text);
}

module.exports = {
  buildProviderAEnv,
  createSecret,
};
