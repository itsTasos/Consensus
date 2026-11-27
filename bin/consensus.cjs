#!/usr/bin/env node
const { spawnSync } = require('node:child_process');

if (typeof process.versions.node !== 'string' || Number(process.versions.node.split('.')[0]) < 22) {
  console.error('Consensus requires Node.js 22.11 or newer.');
  process.exitCode = 1;
} else {
  try {
    require('node:sqlite');
    launch();
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    const child = spawnSync(process.execPath, ['--experimental-sqlite', __filename, ...process.argv.slice(2)], { stdio: 'inherit' });
    process.exitCode = child.status ?? 1;
  }
}

function launch() {
  import('../dist/bridge/cli.js').then(({ main }) => main(process.argv.slice(2))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
