import { hashPassword } from '../src/admin/password.js';

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => {
      let value = Buffer.concat(chunks).toString('utf8');
      if (value.endsWith('\n')) value = value.slice(0, -1);
      if (value.endsWith('\r')) value = value.slice(0, -1);
      resolve(value);
    });
    process.stdin.on('error', reject);
  });
}

function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return readStdin();
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve) => {
    let value = '';
    const cleanup = (): void => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (character === '\r' || character === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (character === '\u007f' || character === '\b') {
          value = Array.from(value).slice(0, -1).join('');
          continue;
        }
        if (character >= ' ') value += character;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  let password = await readHidden('管理台密码：');
  if (process.stdin.isTTY) {
    const confirmation = await readHidden('再次输入密码：');
    if (confirmation !== password) throw new Error('两次输入的密码不一致');
  }
  const hash = await hashPassword(password);
  process.stderr.write('将以下哈希写入 .env 的 ADMIN_PASSWORD_HASH，不要把明文密码写入环境文件：\n');
  process.stdout.write(`${hash}\n`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : '生成失败');
  process.exit(1);
});
