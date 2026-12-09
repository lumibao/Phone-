#!/usr/bin/env node
'use strict';

/**
 * Preflight check — run this on the server BEFORE installing anything.
 * Fails fast with a clear explanation instead of deploying a broken VM.
 *
 *   node scripts/preflight.js
 *   exit 0 = ready, exit 1 = not ready (see printed reasons)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const results = [];
function check(name, fn, { required = true } = {}) {
  let ok = false;
  let detail = '';
  try {
    const r = fn();
    ok = r === true || (r && r.ok !== false);
    detail = (r && r.detail) || '';
  } catch (err) {
    ok = false;
    detail = err.message;
  }
  results.push({ name, ok, detail, required });
  const icon = ok ? (required ? '\x1b[32mPASS\x1b[0m' : '\x1b[32m OK \x1b[0m') : required ? '\x1b[31mFAIL\x1b[0m' : '\x1b[33mWARN\x1b[0m';
  console.log(`  [${icon}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function sh(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

console.log('\nCloud Phone preflight\n=====================');

console.log('\nHost:');
check('x86_64 CPU', () => {
  const arch = os.arch();
  return { ok: arch === 'x64', detail: `${arch} (${os.cpus()[0]?.model || 'unknown'})` };
});
check('CPU cores >= 2', () => {
  const n = os.cpus().length;
  return { ok: n >= 2, detail: `${n} cores` };
});
check('RAM >= 4 GB (8 GB recommended)', () => {
  const gb = os.totalmem() / 1024 ** 3;
  return { ok: gb >= 4, detail: `${gb.toFixed(1)} GB` };
});
check('Disk >= 20 GB free on data dir', () => {
  const target = path.resolve(process.env.PHONE_DATA_DIR || './data');
  let base = target;
  while (!fs.existsSync(base)) base = path.dirname(base);
  const df = sh('df', ['-Pk', base]).split('\n')[1].split(/\s+/);
  const freeGb = Number(df[3]) / 1024 ** 2;
  return { ok: freeGb >= 20, detail: `${freeGb.toFixed(1)} GB free at ${target}` };
});
check('Ubuntu 22.04/24.04 x86_64', () => {
  const rel = fs.existsSync('/etc/os-release') ? fs.readFileSync('/etc/os-release', 'utf8') : '';
  const id = /^ID=(.*)$/m.exec(rel)?.[1]?.replace(/"/g, '');
  const ver = /^VERSION_ID=(.*)$/m.exec(rel)?.[1]?.replace(/"/g, '');
  return { ok: id === 'ubuntu' && (ver === '22.04' || ver === '24.04'), detail: `${id || '?'} ${ver || ''}` };
});

console.log('\nVirtualization (the part most VPS get wrong):');
check('/dev/kvm exists', () => {
  fs.accessSync('/dev/kvm', fs.constants.R_OK);
  return { ok: true, detail: 'present' };
});
check('/dev/kvm readable and writable by this user', () => {
  fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
  const st = fs.statSync('/dev/kvm');
  return { ok: true, detail: `uid ${st.uid}, gid ${st.gid}` };
});
check('KVM module loaded', () => {
  if (!fs.existsSync('/proc/modules')) return { ok: false, detail: '/proc/modules unavailable (container?)' };
  const modules = fs.readFileSync('/proc/modules', 'utf8');
  const which = /\bkvm_intel\b/.test(modules) ? 'kvm_intel' : /\bkvm_amd\b/.test(modules) ? 'kvm_amd' : /\bkvm\b/.test(modules) ? 'kvm' : '';
  return { ok: Boolean(which), detail: which || 'not loaded' };
});
check('CPU virtualization flags (vmx/svm)', () => {
  if (!fs.existsSync('/proc/cpuinfo')) return { ok: false, detail: '/proc/cpuinfo unavailable' };
  const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
  const flag = /\bvmx\b/.test(cpuinfo) ? 'vmx (Intel VT-x)' : /\bsvm\b/.test(cpuinfo) ? 'svm (AMD-V)' : '';
  return { ok: Boolean(flag), detail: flag };
});
check('virtualisation type', () => {
  try {
    const r = sh('systemd-detect-virt', []).trim();
    return { ok: true, detail: r === 'none' ? 'bare metal' : r };
  } catch {
    return { ok: true, detail: 'unknown (systemd-detect-virt unavailable)' };
  }
}, { required: false });

console.log('\nTooling:');
for (const tool of ['node', 'npm', 'java', 'ffmpeg']) {
  check(`\`${tool}\` available`, () => {
    try {
      return { ok: true, detail: sh('bash', ['-lc', `command -v ${tool}`]) };
    } catch {
      return { ok: false, detail: 'not found' };
    }
  }, { required: ['node', 'npm', 'java'].includes(tool) });
}
check('node >= 20', () => {
  const v = Number(process.versions.node.split('.')[0]);
  return { ok: v >= 20, detail: process.version };
});

const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || '';
check('ANDROID_SDK_ROOT set', () => ({ ok: Boolean(sdk), detail: sdk || 'unset' }), { required: false });
check('Android SDK platform-tools (adb)', () => {
  const adb = process.env.PHONE_ADB || (sdk && path.join(sdk, 'platform-tools', 'adb'));
  if (adb && fs.existsSync(adb)) return { ok: true, detail: adb };
  try {
    return { ok: true, detail: sh('bash', ['-lc', 'command -v adb']) };
  } catch {
    return { ok: false, detail: 'adb not found (install the Android SDK)' };
  }
}, { required: false });
check('Android emulator binary', () => {
  const emu = process.env.PHONE_EMULATOR || (sdk && path.join(sdk, 'emulator', 'emulator'));
  if (emu && fs.existsSync(emu)) return { ok: true, detail: emu };
  try {
    return { ok: true, detail: sh('bash', ['-lc', 'command -v emulator']) };
  } catch {
    return { ok: false, detail: 'emulator not found (sdkmanager "emulator")' };
  }
}, { required: false });

console.log('\nNetwork:');
const port = Number(process.env.PHONE_PORT || 8080);
check(`port ${port} free`, () => {
  const out = sh('bash', ['-lc', `(ss -ltn 2>/dev/null || netstat -ltn) | grep -c ':${port} ' || true`]);
  return { ok: Number(out) === 0, detail: Number(out) === 0 ? 'free' : 'in use' };
}, { required: false });

// ---- Summary ----
const requiredFails = results.filter((r) => r.required && !r.ok);
const warnings = results.filter((r) => !r.required && !r.ok);

console.log('\n=====================');
if (requiredFails.length === 0) {
  console.log('\x1b[32mHost is ready for the cloud phone.\x1b[0m');
  if (warnings.length) {
    console.log('\nWarnings (fix before enabling the real emulator):');
    for (const w of warnings) console.log(`  - ${w.name}: ${w.detail}`);
  }
  console.log('\nNext: configure .env, accept SDK licenses, then deploy (see README).\n');
  process.exit(0);
}

console.log('\x1b[31mHost is NOT ready.\x1b[0m Problems:');
for (const f of requiredFails) console.log(`  - ${f.name}: ${f.detail}`);
console.log(`
Most common cause on a VPS: /dev/kvm is missing or not permitted.

  * Rented VPS: you need a plan that explicitly offers KVM / nested
    virtualization (e.g. KVM-enabled hosts, not OpenVZ/LXC containers).
    Software emulation (-accel off) is NOT supported for production here —
    it is roughly 10-50x slower and unstable.
  * Bare metal: enable VT-x/AMD-V in the BIOS and make sure the kvm module
    is loaded (intel) or kvm_amd:
        sudo modprobe kvm_intel   # or kvm_amd
        sudo usermod -aG kvm $USER && newgrp kvm
  * Check: ls -l /dev/kvm ; kvm-ok (from the cpu-checker package)

No KVM? The dashboard will refuse to start, because there is no simulated
device in this project. Provision a KVM-capable host (or enable virtualization
on bare metal) and run this check again.
`);
process.exit(1);
