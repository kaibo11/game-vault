// Run on the Windows release machine only. No network access required.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { versionOf, verifyRelease, digest, keyFile, prefix } = require('../src/main/release');
const privateFile = path.join(process.env.LOCALAPPDATA, 'GameVault', 'release-keys', 'signing.dpapi');
const powerShell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function dpapi(action, bytes) {
  const code = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$out=[Security.Cryptography.ProtectedData]::' + action + '($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Write([Convert]::ToBase64String($out))'
  ].join(';');
  return Buffer.from(execFileSync(powerShell, ['-NoProfile', '-NonInteractive', '-Command', code],
    { input: bytes.toString('base64'), windowsHide: true, encoding: 'ascii' }), 'base64');
}

async function main() {
  const [input, arg] = process.argv.slice(2);
  if (input === '--init') {
    if (fs.existsSync(keyFile) || fs.existsSync(privateFile)) throw new Error('密钥已存在，禁止覆盖');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(privateFile), { recursive: true });
    fs.writeFileSync(privateFile, dpapi('Protect', privateKey.export({ format: 'der', type: 'pkcs8' })), { flag: 'wx' });
    fs.writeFileSync(keyFile, publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
    console.log('发布密钥已创建，私钥受当前 Windows 用户保护。');
    return;
  }
  const version = versionOf(arg || require('../package.json').version);
  if (!version || !input || !/\.zip$/i.test(input)) throw new Error('用法：node tools/sign-update.cjs <未签名.zip> [版本号]');
  const key = crypto.createPrivateKey({ key: dpapi('Unprotect', fs.readFileSync(privateFile)), format: 'der', type: 'pkcs8' });
  const { data, offset } = await digest(input, version, false);
  const comment = Buffer.from(prefix + crypto.sign(null, data, key).toString('base64'));
  const size = Buffer.alloc(2);
  size.writeUInt16LE(comment.length);
  const output = path.join(path.dirname(input), 'GameVault-v' + version + '-win-x64-portable.zip');
  fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
  try {
    const fd = fs.openSync(output, 'r+');
    try { fs.writeSync(fd, Buffer.concat([size, comment]), 0, size.length + comment.length, offset + 20); }
    finally { fs.closeSync(fd); }
    await verifyRelease(output, version);
  } catch (error) {
    fs.unlinkSync(output);
    throw error;
  }
  console.log('签名验证通过', output);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
