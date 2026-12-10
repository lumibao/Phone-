#!/usr/bin/env node
'use strict';

/**
 * Cross-version test runner: `node --test` did not accept globs before Node 21,
 * so resolve the test files here and pass them through. Skips the opt-in KVM
 * integration suite unless PHONE_TEST_KVM=1 (it is `npm run test:kvm`).
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const testDir = path.resolve(__dirname, '..', 'server', 'test');
const files = fs
  .readdirSync(testDir)
  .filter((f) => f.endsWith('.test.js'))
  .filter((f) => process.env.PHONE_TEST_KVM === '1' || !f.includes('integration'))
  .sort()
  .map((f) => path.join(testDir, f));

if (!files.length) {
  console.error('No test files found in', testDir);
  process.exit(1);
}

console.log(`[tests] node ${process.version} — ${files.length} files`);
const child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit' });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
