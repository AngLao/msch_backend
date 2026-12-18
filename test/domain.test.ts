import assert from 'node:assert/strict';
import test from 'node:test';
import {
  charLength,
  detectImageType,
  requireDeskName,
  requireGiveScore,
  requireNickname,
  sanitizeVoiceNickname,
} from '../src/domain.js';
import { BizError } from '../src/errors.js';

function expectBizError(fn: () => unknown, code = 201): void {
  assert.throws(fn, (error: unknown) => error instanceof BizError && error.code === code);
}

test('昵称去空白并按字符长度校验', () => {
  assert.equal(requireNickname('  茶友  '), '茶友');
  expectBizError(() => requireNickname('   '));
  expectBizError(() => requireNickname('茶'.repeat(16)));
  assert.equal(requireNickname('茶'.repeat(15)), '茶'.repeat(15));
  assert.equal(charLength('😀'), 1);
});

test('牌桌名称与给分范围校验', () => {
  assert.equal(requireDeskName(' 周末牌局 '), '周末牌局');
  expectBizError(() => requireDeskName(''));
  expectBizError(() => requireDeskName('桌'.repeat(21)));
  assert.equal(requireGiveScore(1), 1);
  assert.equal(requireGiveScore(99), 99);
  expectBizError(() => requireGiveScore(0));
  expectBizError(() => requireGiveScore(100));
  expectBizError(() => requireGiveScore(1.5));
});

test('TTS 昵称只保留中文、英文、数字', () => {
  assert.equal(sanitizeVoiceNickname(' 张三😀-abc_123 '), '张三abc123');
  assert.equal(sanitizeVoiceNickname('ＡＢＣ１２３'), '');
  assert.equal(sanitizeVoiceNickname('！@#￥%……'), '');
  assert.equal(sanitizeVoiceNickname('茶'.repeat(15)), '茶'.repeat(15));
  assert.equal(Array.from(sanitizeVoiceNickname('茶'.repeat(20))).length, 15);
});

test('按魔数识别图片类型', () => {
  assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
  assert.equal(
    detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'png',
  );
  assert.equal(detectImageType(Buffer.from('GIF89a')), 'gif');
  assert.equal(
    detectImageType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])),
    'webp',
  );
  assert.equal(detectImageType(Buffer.from('not-an-image')), null);
});
