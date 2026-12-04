import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const os = process.platform === 'win32' ? 'windows' : process.platform;
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const digest = {
  linux_amd64: 'e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c',
  windows_amd64: 'bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f',
  darwin_arm64: '28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5',
  darwin_amd64: '5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd'
}[os + '_' + arch];
assert(digest);
const tmp = mkdtempSync(join(tmpdir(), 'l105-vpn-'));
let processHandle;
const peer = 'demo.wireguard.com';
try {
  const response = await fetch('https://github.com/whyvl/wireproxy/releases/download/v1.1.3/wireproxy_' + os + '_' + arch + '.tar.gz');
  assert(response.ok);
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha256').update(archive).digest('hex'), digest);
  const archivePath = join(tmp, 'client.tar.gz');
  writeFileSync(archivePath, archive);
  execFileSync('tar', ['-xf', archivePath, '-C', tmp]);
  const binary = readdirSync(tmp).find(name => /^wireproxy(?:\.exe)?$/i.test(name));
  assert(binary, 'VPN client archive layout');
  const pair = generateKeyPairSync('x25519');
  const toBase64 = v => Buffer.from(v, 'base64url').toString('base64');
  const pub = toBase64(pair.publicKey.export({ format: 'jwk' }).x);
  const priv = toBase64(pair.privateKey.export({ format: 'jwk' }).d);
  const reply = await new Promise((resolve, reject) => {
    let data = '';
    const socket = connect(42912, peer, () => socket.write(pub + '\n'));
    socket.setTimeout(12000, () => socket.destroy(Error('VPN rendezvous timed out')));
    socket.on('error', reject);
    socket.on('data', chunk => { data += chunk; if (data.includes('\n')) socket.end(); });
    socket.on('close', () => resolve(data.trim()));
  });
  const [ok, key, port, ip] = reply.split(':');
  assert(ok === 'OK' && /^[A-Za-z0-9+/]{43}=$/.test(key) && isIPv4(ip) && /^\d{1,5}$/.test(port), 'Invalid test peer');
  const conf = join(tmp, 'client.conf');
  writeFileSync(conf, ['[Interface]', 'Address = ' + ip + '/32', 'PrivateKey = ' + priv,
    'DNS = 1.1.1.1', '[Peer]', 'PublicKey = ' + key, 'Endpoint = ' + peer + ':' + port,
    'AllowedIPs = 0.0.0.0/0', 'PersistentKeepalive = 15', '[http]', 'BindAddress = 127.0.0.1:25345'].join('\n'), {mode: 0o600});
  processHandle = spawn(join(tmp, binary), ['-c', conf], {stdio: 'ignore'});
  const proxy = 'http://127.0.0.1:25345';
  const ipUrl = 'https://www.cloudflare.com/cdn-cgi/trace';
  const curl = os === 'windows' ? 'curl.exe' : 'curl';
  const getIP = args => execFileSync(curl, ['-4', '-fsS', '--max-time', '12', ...args, ipUrl], {encoding:'utf8'}).match(/^ip=(.+)$/m)?.[1].trim();
  const direct = getIP(['--noproxy', '*']);
  let vpn;
  for (let attempt = 0; attempt < 3 && !vpn; attempt++) {
    await delay(1000);
    try { vpn = getIP(['--noproxy', '', '-x', proxy]); } catch { /* Allow time for initial handshake. */ }
  }
  assert(direct && vpn && direct !== vpn, 'Could not verify a different VPN egress');
  console.log('Verified distinct direct and WireGuard public egress');
  const safari = process.argv[2] === 'safari';
  const result = spawn(safari ? 'python3' : process.execPath, safari ? ['tests/native-safari.py'] : [process.argv[2] === 'android-system' ? 'tests/android-system.mjs' : 'tests/live-check.mjs', process.argv[2]], {
    env: { ...process.env, BOOKING_TEST_PROXY: proxy }, stdio: 'inherit'
  });
  const code = await new Promise((resolve, reject) => { result.on('exit', resolve); result.on('error', reject); });
  assert.equal(code, 0, 'Live browser test over VPN');
} finally {
  if (processHandle && processHandle.exitCode === null) {
    const closed = new Promise(resolve => processHandle.once('close', resolve));
    processHandle.kill(); await closed;
  }
  rmSync(tmp, {recursive:true, force:true});
}
