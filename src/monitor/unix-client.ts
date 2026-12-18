import http from 'node:http';
import type { IncomingMessage } from 'node:http';

const MAX_RESPONSE_BYTES = 1024 * 1024;

export class UnixHttpError extends Error {}

export function requestUnixJson(
  socketPath: string,
  path: string,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    const request = http.request(
      { socketPath, path, method: 'GET', headers: { accept: 'application/json' } },
      (response: IncomingMessage) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish(new UnixHttpError(`unexpected status ${response.statusCode ?? 0}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy();
            finish(new UnixHttpError('response too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
          } catch {
            finish(new UnixHttpError('invalid JSON'));
          }
        });
        response.on('error', () => finish(new UnixHttpError('response failed')));
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish(new UnixHttpError('timeout'));
    });
    request.on('error', () => finish(new UnixHttpError('unavailable')));
    request.end();
  });
}
