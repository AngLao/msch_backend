import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LineFramer } from '../src/realtime/framing.js';

test('LineFramer 处理任意分片、粘包、CRLF、空行与多字节 UTF-8', () => {
  const lines: string[] = [];
  const framer = new LineFramer();
  const payload = Buffer.from(
    '\r\n{"type":"ping","msg":"你好"}\r\n\n{"type":"pong"}\n{"partial":',
    'utf8',
  );
  for (let i = 0; i < payload.length; i += 3) {
    assert.equal(framer.push(payload.subarray(i, i + 3), (line) => lines.push(line)), true);
  }
  assert.deepEqual(lines, [
    '{"type":"ping","msg":"你好"}',
    '{"type":"pong"}',
  ]);
  assert.equal(
    framer.push(Buffer.from('true}\n', 'utf8'), (line) => lines.push(line)),
    true,
  );
  assert.deepEqual(lines[2], '{"partial":true}');
});

test('LineFramer 拒绝超过单帧上限的内容', () => {
  const framer = new LineFramer(10);
  const lines: string[] = [];
  assert.equal(
    framer.push(Buffer.from('0123456789\n', 'utf8'), (line) => lines.push(line)),
    true,
  );
  assert.deepEqual(lines, ['0123456789']);
  assert.equal(
    framer.push(Buffer.from('01234567890\n', 'utf8'), (line) => lines.push(line)),
    false,
  );
  assert.equal(
    new LineFramer(10).push(Buffer.from('012345678901', 'utf8'), (line) => lines.push(line)),
    false,
  );
});
