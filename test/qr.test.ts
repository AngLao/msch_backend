import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRoomQr,
  JOIN_PAGE_PATH,
  renderStandardQr,
  roomQrPayload,
  roomQrScene,
} from '../src/qr.js';

test('固定房间二维码 scene 与标准二维码内容使用房间编号', () => {
  assert.equal(JOIN_PAGE_PATH, 'pages/home/index');
  assert.equal(roomQrScene(2), '2');
  assert.equal(roomQrPayload(2), 'pages/home/index?scene=2');
});

test('标准二维码返回有效 PNG', async () => {
  const buffer = await renderStandardQr(roomQrPayload(1));
  assert.deepEqual(
    [...buffer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.ok(buffer.byteLength > 100);
});

test('官方小程序码可用时优先返回官方码', async () => {
  const official = Buffer.from('official-qr');
  const buffer = await buildRoomQr(1, async (scene) => {
    assert.equal(scene, '1');
    return official;
  });
  assert.equal(buffer, official);
});

test('官方小程序码接口失败时降级为标准二维码', async () => {
  const buffer = await buildRoomQr(3, async () => {
    throw new Error('personal entity not verified');
  });
  assert.deepEqual(
    [...buffer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.ok(buffer.byteLength > 100);
});
