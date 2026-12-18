const DEFAULT_MAX_FRAMES_PER_USER = 500;

export interface PollEventsResult {
  cursor: string;
  frames: Record<string, unknown>[];
  reset: boolean;
}

interface StoredFrame {
  seq: bigint;
  frame: Record<string, unknown>;
}

interface UserEventStream {
  frames: StoredFrame[];
  minCursor: bigint;
  lastAccess: number;
}

const CURSOR_PATTERN = /^(0|[1-9][0-9]{0,30})$/;

/**
 * 按用户缓存 HTTP 事件轮询需要回放的推送帧。
 *
 * 游标为进程内单调递增的十进制序列号。缓冲溢出、用户重新认证或游标不可延续时，
 * 消费端会收到 reset: true 和新的可用游标，随后自行拉取全量快照。
 */
export class EventStreamStore {
  private seq = 0n;
  private readonly streams = new Map<string, UserEventStream>();

  constructor(private readonly maxFramesPerUser = DEFAULT_MAX_FRAMES_PER_USER) {}

  append(userId: string, frame: Record<string, unknown>): void {
    this.seq += 1n;
    const stream = this.getOrCreate(userId);
    stream.frames.push({ seq: this.seq, frame });
    if (stream.frames.length > this.maxFramesPerUser) {
      const dropped = stream.frames.splice(
        0,
        stream.frames.length - this.maxFramesPerUser,
      );
      const lastDropped = dropped[dropped.length - 1];
      if (lastDropped && lastDropped.seq > stream.minCursor) {
        stream.minCursor = lastDropped.seq;
      }
    }
  }

  /** 用户重新认证时清空旧缓冲并推进游标，使旧游标失效。 */
  resetUser(userId: string): void {
    this.seq += 1n;
    const stream = this.getOrCreate(userId);
    stream.frames = [];
    stream.minCursor = this.seq;
  }

  poll(userId: string, rawCursor: string): PollEventsResult {
    const stream = this.getOrCreate(userId);
    if (rawCursor === '') {
      return { cursor: this.seq.toString(), frames: [], reset: false };
    }
    if (!CURSOR_PATTERN.test(rawCursor)) return this.resetStream(stream);
    const cursor = BigInt(rawCursor);
    if (cursor < stream.minCursor || cursor > this.seq) {
      return this.resetStream(stream);
    }
    const frames = stream.frames
      .filter((item) => item.seq > cursor)
      .map((item) => item.frame);
    return { cursor: this.seq.toString(), frames, reset: false };
  }

  private getOrCreate(userId: string): UserEventStream {
    let stream = this.streams.get(userId);
    if (!stream) {
      stream = { frames: [], minCursor: 0n, lastAccess: Date.now() };
      this.streams.set(userId, stream);
    }
    stream.lastAccess = Date.now();
    return stream;
  }

  private resetStream(stream: UserEventStream): PollEventsResult {
    this.seq += 1n;
    stream.frames = [];
    stream.minCursor = this.seq;
    stream.lastAccess = Date.now();
    return { cursor: this.seq.toString(), frames: [], reset: true };
  }
}

export const eventStreams = new EventStreamStore();
