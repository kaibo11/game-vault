const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function versionOf(value) {
  const match = /^v?((?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2})$/i.exec(String(value || '').trim());
  return match ? match[1] : null;
}

function newer(a, b) {
  if (!versionOf(a) || !versionOf(b)) return false;
  const parts = versionOf(a).split('.').map(Number);
  const base = versionOf(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== base[i]) return parts[i] > base[i];
  }
  return false;
}

// The release signature occupies the standard ZIP end-of-directory comment.
// Hash exactly the original ZIP, restoring the empty two-byte comment length.
const prefix = 'GameVault-Ed25519-v1:';
const commentSize = prefix.length + 88;
const keyFile = path.join(__dirname, 'update-public.pem');

async function digest(file, version, signed) {
  const length = (await fs.promises.stat(file)).size;
  const offset = length - (signed ? commentSize : 0) - 22;
  const invalid = () => new Error('更新包未签名或 ZIP 格式不正确');
  if (offset < 0) throw invalid();
  const tail = Buffer.alloc(length - offset);
  const fd = await fs.promises.open(file, 'r');
  try {
    await fd.read(tail, 0, tail.length, offset);
  } finally {
    await fd.close();
  }
  if (tail.readUInt32LE(0) !== 0x06054b50 || tail.readUInt16LE(20) !== tail.length - 22) throw invalid();
  const hash = crypto.createHash('sha256').update('game-vault/win-x64/' + version + '\n');
  for await (const chunk of fs.createReadStream(file, { end: offset + 19 })) hash.update(chunk);
  const data = hash.update(Buffer.alloc(2)).digest();
  return { offset, data, comment: tail.subarray(22).toString('utf8') };
}

async function verifyRelease(file, version) {
  const { data, comment } = await digest(file, version, true);
  if (!comment.startsWith(prefix) || !crypto.verify(null, data, fs.readFileSync(keyFile),
    Buffer.from(comment.slice(prefix.length), 'base64'))) {
    throw new Error('更新包签名或版本不匹配，已停止安装');
  }
}

module.exports = { versionOf, newer, verifyRelease, digest, keyFile, prefix };
