import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { frozenPluginMigrations, legacyMigrations } from '../src/storage/legacy-migrations.ts';
import { legacyMigrations as serverLegacyMigrations } from '../src/server.ts';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// Exact SHA-256 digests captured from commit 2ed987f for both branches of `bb.storage.migrate`.
const EXPECTED_WITHOUT_STRICT_RUNS = [
  'f72ff04005fc0a1b20fe3b7a1682e9678320a4db5ce11363ab8db2b461c771af',
  'b8bcf1d7605847110cf6a44f8dcd8db0cdf3e4b78c7d3e601118782bea8720c9',
  '54ec5612f353527c0aea5c4456d85cc4a9f8ec37b7a27860974061cdf810e2bb',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  'e004ebd5b5532a4b85984a62f8ad48a81aa3460c1ca07701f386135d72cdecf5',
  '095d13fcd52adef6a23ab00ac336e7356a7efc9c0fdc3f8c26fc3d83f7bcdad5',
  'fd7ef60c2d67b7a8da439f6f5e113840bb0218cd3c45eae1555702b53e910691',
  'cbe71b914976b7ad04f91deec6aacce7aeef31f4eae7928082ec6e663b522c12',
  'ad8b6d72f95a39ff5d138d650a1316c07252f1cf7266e4e9f672d548f18845df',
  'd9aeb5181cfb041e34f062ee3b38c2abd4bbcbeace45c96ad45217c8ad5d0e71',
  'ea966e6cc4cbe2e2e58b0123d138754ba3bc956b5bd7a75aca30addcd8ef1a43',
];

const EXPECTED_WITH_STRICT_RUNS = [
  'f72ff04005fc0a1b20fe3b7a1682e9678320a4db5ce11363ab8db2b461c771af',
  'b8bcf1d7605847110cf6a44f8dcd8db0cdf3e4b78c7d3e601118782bea8720c9',
  '54ec5612f353527c0aea5c4456d85cc4a9f8ec37b7a27860974061cdf810e2bb',
  '4ccda08acc680f0d6eec26032588e2fe99b7aff7855883530d2ba1221da4a4d5',
  'bb00150fe7056964dc1ca20a7623244229000eb8620e7c79fc6086c195f334d8',
  'fe9db2526a16730a224467f1fbba17340737444b2cb6e96ce956ba861363d588',
  'f75ee5b6755fcd132ea849a6f19b5dd7b05ab055eb791567f83457c62c9f6a96',
  'e2ec91c14c370cadf70fcf5a9cbf6230892f9bc48d48384dcc87d15e2fb5031d',
  '241cb31fb77a22f9dbcb076898474424dda920b4ecf3e785cc57c9c72fc5c2aa',
  '0013e2d763fed12d7a57b28c3b18790256953ac2fba4fcc5103b228055281037',
  '37b988a4d8b087715de5aba9560ecf2c7752669cd3042770e490e6f5d8e95b8d',
  '48a87e1b3ec0cb5930fe848fef32fdeba643a1f5ed71a4b56633ee2b05c07fbe',
  '5f7622098cbf03fe81afc384c00a37478ed3d861a7cd5c1da6f36ff26c7b25bd',
  'bef07205703a4840de64e11b1e8835bf94ee71cb63fcf6d2888bb8dfb2fb8e63',
  '095d13fcd52adef6a23ab00ac336e7356a7efc9c0fdc3f8c26fc3d83f7bcdad5',
  'fd7ef60c2d67b7a8da439f6f5e113840bb0218cd3c45eae1555702b53e910691',
  'cbe71b914976b7ad04f91deec6aacce7aeef31f4eae7928082ec6e663b522c12',
  'ad8b6d72f95a39ff5d138d650a1316c07252f1cf7266e4e9f672d548f18845df',
  'd9aeb5181cfb041e34f062ee3b38c2abd4bbcbeace45c96ad45217c8ad5d0e71',
  'ea966e6cc4cbe2e2e58b0123d138754ba3bc956b5bd7a75aca30addcd8ef1a43',
];

test('frozenPluginMigrations matches all 20 byte-for-byte SHA-256 digests from 2ed987f', () => {
  const withoutStrict = frozenPluginMigrations(false);
  assert.equal(withoutStrict.length, 20);
  assert.deepEqual(withoutStrict.map(sha256), EXPECTED_WITHOUT_STRICT_RUNS);

  const withStrict = frozenPluginMigrations(true);
  assert.equal(withStrict.length, 20);
  assert.deepEqual(withStrict.map(sha256), EXPECTED_WITH_STRICT_RUNS);
});

test('legacyMigrations exports the 14 base statements and is re-exported by server.ts', () => {
  assert.equal(legacyMigrations.length, 14);
  assert.strictEqual(serverLegacyMigrations, legacyMigrations);
});
