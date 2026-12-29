#!/usr/bin/env node
import path from 'node:path';
import { homedir } from 'node:os';

const help = `IMApy

直接用：imapy init | login | ask | models | libraries | mcp | doctor | status | capabilities
        imapy auth | task | recover-task | cancel-task | conversation | export | upload | setup | skill
网页和后台：imapy start [--config 文件] | stop | drain | adopt | backup | restore
            imapy service init | status
更新：imapy manager setup | run | status | check | update | rollback
      imapy version | --version；imapy upgrade --check | rollback --check
`;

const [command, ...args] = process.argv.slice(2);
const serviceCommands = ['start', 'stop', 'drain', 'adopt', 'backup', 'restore', 'version', 'upgrade', 'rollback'];
if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error('node_22_required');
  process.exitCode = 2;
} else if (command === undefined || command === '--help' || command === '-h') {
  process.stdout.write(help);
} else if (command === 'manager') {
  const { main } = await import('../packages/ima-service/bin/imapy-manager.js');
  await main(args);
} else if (command === 'service' || serviceCommands.includes(command)) {
  const { run, runDefaultStart } = await import('../packages/ima-service/bin/imapy-service.js');
  if (command === 'start' && args.length === 0) {
    const base = process.env.IMA_STANDALONE_HOME ?? path.join(homedir(), '.local', 'share', 'ima-standalone-local');
    await runDefaultStart(path.resolve(base, 'service'));
  } else await run(command === 'service' ? args : [command, ...args], { modern: command === 'service' });
} else {
  const { main } = await import('../dist/cli.mjs');
  process.exitCode = await main([command, ...args]);
}
