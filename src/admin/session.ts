import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;

export interface AdminSession {
  username: string;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
}

export interface CreatedSession {
  token: string;
  session: AdminSession;
}

export class SessionStore {
  private readonly sessions = new Map<string, AdminSession>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (now >= session.absoluteExpiresAt || now - session.lastSeenAt >= SESSION_IDLE_MS) {
        this.sessions.delete(id);
      }
    }
  }

  create(username: string): CreatedSession {
    this.pruneExpired();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort(
        (left, right) => left[1].lastSeenAt - right[1].lastSeenAt,
      )[0];
      if (oldest) this.sessions.delete(oldest[0]);
    }
    const now = this.now();
    const token = randomBytes(32).toString('base64url');
    const session: AdminSession = {
      username,
      csrfToken: randomBytes(32).toString('base64url'),
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: now + SESSION_ABSOLUTE_MS,
    };
    this.sessions.set(this.idOf(token), session);
    return { token, session };
  }

  get(token: string): AdminSession | null {
    const id = this.idOf(token);
    const session = this.sessions.get(id);
    if (!session) return null;
    const now = this.now();
    if (now >= session.absoluteExpiresAt || now - session.lastSeenAt >= SESSION_IDLE_MS) {
      this.sessions.delete(id);
      return null;
    }
    session.lastSeenAt = now;
    return session;
  }

  destroy(token: string): void {
    this.sessions.delete(this.idOf(token));
  }

  clear(): void {
    this.sessions.clear();
  }

  private idOf(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}

export function csrfMatches(expected: string, provided: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
