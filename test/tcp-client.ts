import net from 'node:net';

export class TcpFrameClient {
  readonly socket: net.Socket;
  readonly closed: Promise<void>;
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private pending = Buffer.alloc(0);

  constructor(host: string, port: number) {
    this.socket = net.createConnection({ host, port });
    this.socket.on('error', () => {});
    this.closed = new Promise((resolve) => {
      this.socket.on('close', () => resolve());
    });
    this.socket.on('data', (chunk: Buffer) => {
      this.pending = Buffer.concat([this.pending, chunk]);
      let newline = this.pending.indexOf(0x0a);
      while (newline >= 0) {
        let line = this.pending.subarray(0, newline);
        this.pending = this.pending.subarray(newline + 1);
        let length = line.length;
        if (length > 0 && line[length - 1] === 0x0d) length -= 1;
        const text = length === 0 ? '' : line.toString('utf8', 0, length);
        line = Buffer.alloc(0);
        if (text.length > 0) {
          let frame: unknown;
          try {
            frame = JSON.parse(text);
          } catch {
            frame = null;
          }
          if (typeof frame === 'object' && frame !== null && !Array.isArray(frame)) {
            const record = frame as Record<string, unknown>;
            this.frames.push(record);
            this.flush();
          }
        }
        newline = this.pending.indexOf(0x0a);
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once('connect', () => resolve());
      this.socket.once('error', reject);
    });
  }

  send(frame: unknown): void {
    this.sendRaw(Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8'));
  }

  sendRaw(chunk: string | Buffer): void {
    this.socket.write(chunk);
  }

  next(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 3000,
  ): Promise<Record<string, unknown>> {
    const index = this.frames.findIndex(predicate);
    if (index >= 0) {
      const [frame] = this.frames.splice(index, 1);
      if (frame) return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const pos = this.waiters.indexOf(waiter);
          if (pos >= 0) this.waiters.splice(pos, 1);
          reject(new Error('timed out waiting for TCP frame'));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  hasFrame(predicate: (frame: Record<string, unknown>) => boolean): boolean {
    return this.frames.some(predicate);
  }

  waitForClose(timeoutMs = 3000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for TCP close')), timeoutMs);
      void this.closed.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close(): void {
    for (const waiter of this.waiters.splice(0)) clearTimeout(waiter.timer);
    try {
      this.socket.destroy();
    } catch {
      // 已关闭
    }
  }

  private flush(): void {
    for (let i = 0; i < this.frames.length; i += 1) {
      const frame = this.frames[i];
      if (!frame) continue;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(frame));
      if (waiterIndex < 0) continue;
      this.frames.splice(i, 1);
      i -= 1;
      const [waiter] = this.waiters.splice(waiterIndex, 1);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      }
    }
  }
}
