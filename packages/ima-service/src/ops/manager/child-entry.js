'use strict';

// The parent must acknowledge our recorded identity before any service command starts.
// A parent killed before this handoff can leave a file, but cannot leave an untracked service.
const { self } = require('../lock-owner');
const { writeDurably } = require('../service-config');

const [, , record, cli, ...args] = process.argv;
const orphaned = () => process.exit(0);
process.once('disconnect', orphaned);
process.once('message', message => {
  if (message !== 'start') return process.exit(1);
  process.off('disconnect', orphaned);
  if (process.connected) process.disconnect();
  process.stdout.on('error', () => {});
  process.argv = [process.execPath, cli, ...args];
  void require(cli).run(args);
});
const owner = self();
if (!owner || !process.connected) process.exit(1);
writeDurably(record, JSON.stringify(owner));
process.send('recorded');
