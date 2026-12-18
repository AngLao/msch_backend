import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canRefundRecord,
  charLength,
  detectImageType,
  isFixedRoomNo,
  normalizeAvatarUrl,
  parseOrder,
  requireDeskName,
  requireGiveScore,
  requireNickname,
  roomLabelOf,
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

test('头像地址只接受默认路径、HTTP(S) 与本服务静态路径', () => {
  assert.equal(normalizeAvatarUrl('/images/my132.jpg'), '/images/my132.jpg');
  assert.equal(normalizeAvatarUrl('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(
    normalizeAvatarUrl('/static/avatars/0123456789abcdef01234567.png'),
    '/static/avatars/0123456789abcdef01234567.png',
  );
  assert.equal(normalizeAvatarUrl(''), null);
  expectBizError(() => normalizeAvatarUrl('javascript:alert(1)'));
  expectBizError(() => normalizeAvatarUrl('/static/avatars/../secret.png'));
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

test('退分权限：仅管理员可退还进行中且未退的流水', () => {
  assert.equal(canRefundRecord({ deskStatus: 1, isRefunded: false, isAdmin: true }), true);
  assert.equal(canRefundRecord({ deskStatus: 1, isRefunded: false, isAdmin: false }), false);
  assert.equal(canRefundRecord({ deskStatus: 2, isRefunded: false, isAdmin: true }), false);
  assert.equal(canRefundRecord({ deskStatus: 1, isRefunded: true, isAdmin: true }), false);
});

test('固定房间编号只允许 1 到 3', () => {
  assert.equal(isFixedRoomNo(1), true);
  assert.equal(isFixedRoomNo(3), true);
  assert.equal(isFixedRoomNo(0), false);
  assert.equal(isFixedRoomNo(4), false);
  assert.equal(roomLabelOf(1), '大房');
  assert.equal(roomLabelOf(2), '小房');
  assert.equal(roomLabelOf(3), '四楼');
});

test('排序参数只允许 ASC/DESC', () => {
  assert.equal(parseOrder('ASC'), 'ASC');
  assert.equal(parseOrder('DESC'), 'DESC');
  assert.equal(parseOrder('drop table'), 'DESC');
});
