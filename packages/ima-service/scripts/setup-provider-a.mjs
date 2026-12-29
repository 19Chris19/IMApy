#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import providerAReleaseModule from '../src/provider-a-release.js';
import startupStateGuard from '../src/startup-state-guard.js';
import knowledge from '../src/ops/knowledge-target.js';

const { buildProviderAEnv } = providerAReleaseModule;
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envPath = path.resolve(appDir, args.env || '.env');
  const deployment = args.deployment || 'docker';
  if (!['docker', 'node'].includes(deployment)) throw new Error('--deployment 只能是 docker 或 node');
  // compose.yaml mounts ./runtime at /app/runtime, so Docker cannot use another host directory here.
  if (args.stateDir && deployment !== 'node') throw new Error('--state-dir 只用于 --deployment node');
  const hostStateDir = path.resolve(appDir, args.stateDir || 'runtime');
  if (fs.existsSync(envPath) && !args.force) {
    throw new Error(`${envPath} 已存在。确认覆盖后使用 --force。`);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const input = cleanRequired(
      args.kb || args.knowledgeBaseId || (await rl.question('IMA Web 共享知识库 ID 或链接：')),
      '共享知识库 ID',
    );
    const target = knowledge.knowledgeTarget(input);
    const sharedKnowledgeBaseId = target instanceof URL ? await knowledge.resolveKnowledgeTarget(target) : target ?? input;
    const allowedOrigins = cleanSingleLine(
      args.allowedOrigins ?? (await rl.question('允许嵌入或直调的网页域名，多个用逗号分隔（可直接回车）: ')),
    );
    const content = buildProviderAEnv({
      sharedKnowledgeBaseId,
      allowedOrigins,
      port: args.port || '3000',
      hostPort: args.hostPort || '3117',
      stateDirectory: deployment === 'node' ? hostStateDir : '/app/runtime',
    });
    const accountStore = path.join(hostStateDir, 'ima-web-agent-accounts.json');
    // Rewriting the configuration of an existing installation must keep its data as it is.
    if (!fs.existsSync(accountStore)) {
      startupStateGuard.authorizeNewInstall({
        IMA_WEB_AGENT_ACCOUNT_STORE_PATH: accountStore,
        IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: path.join(hostStateDir, 'ima-web-agent-accounts.key'),
        IMA_QA_CONVERSATION_STORE_PATH: path.join(hostStateDir, 'ima-qa-conversations.json'),
      });
    }
    fs.writeFileSync(envPath, content, { mode: 0o600, flag: args.force ? 'w' : 'wx' });
    try {
      fs.chmodSync(envPath, 0o600);
    } catch {
      // The create mode is the primary protection on platforms without chmod.
    }

    console.log(`\n已创建私有配置：${envPath}`);
    console.log('下一步：');
    console.log(deployment === 'node' ? '1. 启动服务：npm start。' : '1. 启动服务：docker compose up -d --build。直接用 Node 运行时，请改用 --deployment node 重新生成配置。');
    console.log(`2. Docker 接入首个账号：npm run admin:enroll -- --name account-a --server-url http://127.0.0.1:${args.hostPort || '3117'}`);
    console.log(`   npm start 直接运行时使用容器内服务端口：http://127.0.0.1:${args.port || '3000'}`);
    console.log('扫码完成后，浏览器会自动关闭；凭证只会写入私有数据目录。');
  } finally {
    rl.close();
  }
}

function parseArgs(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith('--')) {
      continue;
    }
    const equals = value.indexOf('=');
    const rawKey = value.slice(2, equals < 0 ? undefined : equals);
    const inlineValue = equals < 0 ? undefined : value.slice(equals + 1);
    const key = rawKey.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    if (inlineValue !== undefined) {
      result[key] = inlineValue;
      continue;
    }
    const next = values[index + 1];
    if (next === undefined || next.startsWith('--')) {
      result[key] = true;
      continue;
    }
    result[key] = next;
    index += 1;
  }
  return result;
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

main().catch((error) => {
  console.error(`Provider A 初始化失败：${error.message}`);
  process.exit(1);
});
