export const MAX_FRAME_BYTES = 12 * 1024 * 1024;

export class LineFramer {
  private chunks: Buffer[] = [];
  private total = 0;

  constructor(private readonly maxFrameBytes = MAX_FRAME_BYTES) {}

  push(chunk: Buffer, onLine: (line: string) => void): boolean {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      if (newline === -1) {
        const rest = chunk.subarray(offset);
        if (rest.length > 0) {
          if (this.total + rest.length > this.maxFrameBytes + 1) return false;
          this.chunks.push(rest);
          this.total += rest.length;
        }
        return true;
      }

      const part = chunk.subarray(offset, newline);
      const total = this.total + part.length;
      if (total > this.maxFrameBytes + 1) return false;

      let line: Buffer;
      if (this.chunks.length === 0) {
        line = part;
      } else {
        this.chunks.push(part);
        line = Buffer.concat(this.chunks, total);
        this.chunks = [];
      }
      this.total = 0;

      let length = line.length;
      if (length > 0 && line[length - 1] === 0x0d) length -= 1;
      if (length > this.maxFrameBytes) return false;
      if (length > 0) onLine(line.toString('utf8', 0, length));
      offset = newline + 1;
    }
    return true;
  }
}
