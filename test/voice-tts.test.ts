import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

function sampleMp3(): Buffer {
  const frameLength = 144;
  const buffer = Buffer.alloc(frameLength * 2);
  for (let i = 0; i < 2; i += 1) {
    buffer.set([0xff, 0xf3, 0x64, 0xc4], i * frameLength);
  }
  return buffer;
}

test('Edge TTS provider 提交固定模板参数并返回 mp3', async () => {
  const raw = sampleMp3();
  const received: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      received.push(parsed);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ audio: raw.toString('base64'), format: 'mp3' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'voice-tts-test-secret-that-is-long-enough';
  process.env.TTS_ENABLED = '1';
  process.env.TTS_MOCK = '0';
  process.env.TTS_TIMEOUT_MS = '5000';
  process.env.TTS_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.FFMPEG_PATH = 'ffmpeg-not-installed-for-test';

  try {
    const edge = await import('../src/tts/edge.js');
    const result = await edge.synthesizeClip('张三', 'zh-CN-YunxiNeural');
    assert.deepEqual(result, raw);
    assert.deepEqual(received[0], {
      text: '张三',
      voice: 'zh-CN-YunxiNeural',
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
    });
    const mock = edge.mockMp3();
    assert.equal(mock[0], 0xff);
    assert.equal(mock.length, 288);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
