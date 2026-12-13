import fs from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';

const [portalRootArg, apkArg, version = '1.3.0'] = process.argv.slice(2);
if (!portalRootArg || !apkArg) throw new Error('Usage: node publish-apk-to-homepage.mjs <portal-source> <apk>');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const passwordInput = JSON.parse(input).password;
if (typeof passwordInput !== 'string' || !passwordInput) throw new Error('Password missing from stdin');
const password = Buffer.from(passwordInput, 'utf8');
const portalRoot = path.resolve(portalRootArg);
const apk = await fs.readFile(path.resolve(apkArg));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = sha256(apk);
const salt = randomBytes(32);
const id = `bike-route-0-${digest.slice(0, 12)}-${randomBytes(6).toString('hex')}`;
const key = pbkdf2Sync(password, salt, 600000, 32, 'sha256');
password.fill(0);

function seal(bytes, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(ciphertext.subarray(-16));
  if (!Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).equals(bytes)) throw new Error('AES-GCM round trip failed');
  return { iv: iv.toString('base64'), ciphertext };
}

const probe = seal(Buffer.from('Kirik APK download v1'), `${id}:check`);
const part = seal(apk, `${id}:0`);
const relative = `protected-apks/${id}/part-0.bin`;
await fs.mkdir(path.join(portalRoot, 'public', path.dirname(relative)), { recursive: true });
await fs.writeFile(path.join(portalRoot, 'public', relative), part.ciphertext);

const appsPath = path.join(portalRoot, 'apps.json');
const apps = JSON.parse(await fs.readFile(appsPath, 'utf8'));
const app = apps.find(item => item.id === 'bike-route');
if (!app) throw new Error('bike-route app card is missing from apps.json');
app.description = '한국 주소 검색과 자전거 전용 최단거리·도로 선호·신호등 비용 우선 경로를 제공합니다. API 키 없이 무료로 사용할 수 있어요. © Kimkirik';
app.download_note = '신호등 우선은 OSM에 등록된 신호등에 추가 비용을 주는 자전거 프로필로 계산합니다. 신호등 정보가 빠진 곳은 피하지 못할 수 있어요. 세 가지 무료 지도 스타일을 고를 수 있습니다.';
app.apk_version = version;
app.apk_sha256 = digest;
app.apk_filename = `bike-route-${version}-debug.apk`;
app.encrypted_downloads = [{
  id, version: 1, algorithm: 'AES-GCM', kdf: 'PBKDF2-SHA256', iterations: 600000,
  salt: salt.toString('base64'), check: { iv: probe.iv, ciphertext: probe.ciphertext.toString('base64') },
  filename: `bike-route-${version}-debug.apk`, label: 'Android APK 다운로드', platform: 'Android 8.0 이상',
  app_version: version, size_bytes: apk.length, sha256: digest,
  parts: [{ url: `/${relative}`, iv: part.iv, size_bytes: apk.length, sha256: digest }],
}];
await fs.writeFile(appsPath, JSON.stringify(apps, null, 2) + '\n');
key.fill(0);
console.log(JSON.stringify({ id, filename: `bike-route-${version}-debug.apk`, apk_bytes: apk.length, sha256: digest, encrypted_bytes: part.ciphertext.length, roundtrip_verified: true }));
