import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonicalJson, compareDecimal, isCanonicalDecimal } from '../src/domain/canonical.js';
import {
  hashHistoryContent,
  validateHistoryDetail,
} from '../src/domain/history.js';
import { sha256Hex } from '../src/domain/sha256.js';
import { buildHistoryDetail } from '../src/services/history-core.js';
import type { HistoryDetail } from '../src/types.js';

interface VectorFile {
  detail: Omit<HistoryDetail, 'contentHash'>;
  contentHash: string;
}

const fixture = JSON.parse(
  readFileSync(new URL('../test-vectors/history-detail.json', import.meta.url), 'utf8'),
) as VectorFile;

test('SHA-256 固定向量', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('canonical JSON 按键排序并拒绝非法值', () => {
  assert.equal(
    canonicalJson({ b: 1, a: ['茶', true, null, { z: 'last', y: 'first' }] }),
    '{"a":["茶",true,null,{"y":"first","z":"last"}],"b":1}',
  );
  assert.throws(() => canonicalJson({ a: undefined }));
  assert.throws(() => canonicalJson({ a: 1.5 }));
  assert.throws(() => canonicalJson({ a: Number.MAX_SAFE_INTEGER + 1 }));
  assert.throws(() => canonicalJson({ a: Number.NaN }));
  assert.throws(() => canonicalJson({ 中文: 1 }));
});

test('十进制序比较不依赖浮点或大小写', () => {
  assert.equal(isCanonicalDecimal('0'), true);
  assert.equal(isCanonicalDecimal('00'), false);
  assert.equal(isCanonicalDecimal('-1'), false);
  assert.equal(compareDecimal('9', '10'), -1);
  assert.equal(compareDecimal('9007199254740993', '9007199254740992'), 1);
  assert.equal(compareDecimal('42', '42'), 0);
});

test('前后端共同历史向量：规范化、排序与 contentHash 一致', () => {
  const built = buildHistoryDetail(fixture.detail);
  assert.equal(built.contentHash, fixture.contentHash);
  assert.deepEqual(
    built.members.map((member) => member.userId),
    ['888888888888888888888888', 'u1', 'u2', 'u3'],
  );
  assert.deepEqual(
    built.records.map((record) => record.recordId),
    ['rec-a', 'rec-b'],
  );
  assert.deepEqual(validateHistoryDetail(built), []);
  assert.equal(hashHistoryContent(built), fixture.contentHash);
});

test('历史完整性校验能识别账本、哈希、排序与参与者数量错误', () => {
  const good = buildHistoryDetail(fixture.detail);
  assert.deepEqual(validateHistoryDetail(good), []);

  const badHash = { ...good, contentHash: '0'.repeat(64) };
  assert.ok(validateHistoryDetail(badHash).some((issue) => issue.includes('contentHash')));

  const badLedger = {
    ...good,
    members: good.members.map((member) =>
      member.userId === 'u1' ? { ...member, finalScore: 31 } : member,
    ),
  };
  assert.ok(validateHistoryDetail(badLedger).some((issue) => issue.includes('ledger')));
  assert.ok(validateHistoryDetail(badLedger).some((issue) => issue.includes('sum')));

  const wrongOrder = { ...good, records: good.records.slice().reverse() };
  assert.ok(validateHistoryDetail(wrongOrder).some((issue) => issue.includes('sorted')));

  const wrongCount = { ...good, participantCount: 4 };
  assert.ok(validateHistoryDetail(wrongCount).some((issue) => issue.includes('participantCount')));

  const badRefund = {
    ...good,
    records: good.records.map((record) =>
      record.recordId === 'rec-a' ? { ...record, isRefunded: false, refundedAt: null } : record,
    ),
  };
  assert.ok(validateHistoryDetail(badRefund).length > 0);

  const duplicateRecord = { ...good, records: [good.records[0]!, good.records[0]!] };
  assert.ok(validateHistoryDetail(duplicateRecord).some((issue) => issue.includes('duplicate')));
});
