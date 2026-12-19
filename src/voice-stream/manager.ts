import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config.js';
import { pool } from '../db.js';
import { sanitizeVoiceNickname } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_REJECTED } from '../errors.js';
import { TAIBAN_USER_ID } from '../ids.js';
import { requireUser } from '../services/common.js';
import { scheduleScoreVoiceClips, scheduleUserVoice } from '../services/voice.js';
import { voiceClipPath, voiceNameHash, voiceScoreClipPath } from '../tts/cache.js';
import {
  isVoiceDialect,
  isVoiceVariant,
  type VoiceDialect,
  type VoiceVariant,
} from '../tts/voices.js';
import type {
  MemberKind,
  MemberState,
  UserVoiceClipRow,
  VoiceScoreClipRow,
} from '../types.js';
import {
  assetFailureReason,
  loadFixedAssets,
  type FixedAssets,
} from './assets.js';
import { loadValidatedVoiceClip, MP3_FRAME_MS } from './mp3.js';

export interface VoiceAnnouncementMember {
  memberId: string;
  userId: string | null;
  name: string;
  kind: MemberKind;
  state: MemberState;
}

export interface VoiceAnnouncementSource {
  gameId: string;
  revision: string;
  eventId: string;
  amount: number;
  from: VoiceAnnouncementMember;
  to: VoiceAnnouncementMember;
}

export interface VoiceStreamStartInput {
  dialect: string;
  voiceVariant?: string | undefined;
  mode: string;
  preview?: boolean | undefined;
}

export interface VoiceStreamStartResult {
  streamId: string;
  url: string;
  expiresAt: string;
  mode: 'broadcast' | 'preview';
}

export type VoiceStreamMode = 'broadcast' | 'preview';

type AnnounceRole = 'give' | 'receive';

interface PhraseTarget {
  memberId: string;
  userId: string | null;
  name: string;
  kind: MemberKind;
  state: MemberState;
}

interface PhraseRequest {
  role: AnnounceRole;
  target: PhraseTarget;
  amount: number;
  gameId: string;
  revision: string;
  eventId: string;
}

interface ResolvedPhrase {
  frames: Buffer[] | null;
  reason?: string;
}

interface QueuedPhrase {
  gameId: string;
  eventId: string;
  enqueuedAt: number;
  resolved: ResolvedPhrase | null;
  dropped: boolean;
}

interface ActiveClip {
  frames: Buffer[];
  index: number;
}

interface StreamConnection {
  id: number;
  req: IncomingMessage;
  res: ServerResponse;
  closed: boolean;
  waitingDrain: boolean;
  waitingSince: number;
  wallStart: number;
  audioMs: number;
  silenceIndex: number;
  current: ActiveClip | null;
  framesWritten: number;
  bytesWritten: number;
}

interface VoiceStream {
  streamId: string;
  ticketHash: string;
  userId: string;
  mode: VoiceStreamMode;
  dialect: VoiceDialect;
  voiceVariant: VoiceVariant;
  previewOnOpen: boolean;
  pendingPreview: Buffer[] | null;
  createdAt: number;
  expiresAt: number;
  disconnectedSince: number | null;
  connection: StreamConnection | null;
  queue: QueuedPhrase[];
  revoked: boolean;
  bytesWritten: number;
  framesWritten: number;
  drops: number;
}

export type TicketLookupResult =
  | { ok: true; stream: VoiceStream }
  | { ok: false; status: 404 | 410 | 429 };

export interface VoiceStreamMetrics {
  streamsStarted: number;
  streamsRevoked: number;
  connectionsOpened: number;
  connectionsReplaced: number;
  connectionsRejected: number;
  unknownTicketRejected: number;
  eventsEnqueued: number;
  eventsDropped: number;
  eventsExpired: number;
  sentencesSkipped: number;
  nicknameFallbacks: number;
  resolutionTimeouts: number;
  resolutionErrors: number;
  silenceFramesSkipped: number;
  bytesWritten: number;
  framesWritten: number;
}

const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }> = [];

  constructor(private readonly limit: number) {}

  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new AbortedError());
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new AbortedError());
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (!waiter) break;
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(new AbortedError());
        continue;
      }
      this.active += 1;
      waiter.resolve();
      return;
    }
  }
}

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(private readonly windowMs = 60_000) {}

  allow(key: string, limit: number, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = [];
      this.buckets.set(key, bucket);
    }
    let index = 0;
    while (index < bucket.length && (bucket[index] ?? 0) <= cutoff) index += 1;
    if (index > 0) bucket.splice(0, index);
    if (bucket.length >= limit) return false;
    bucket.push(now);
    if (this.buckets.size > 20_000) this.prune(cutoff, 5_000);
    return true;
  }

  private prune(cutoff: number, maxKeys: number): void {
    for (const [key, bucket] of [...this.buckets.entries()]) {
      if (this.buckets.size <= maxKeys) break;
      const last = bucket[bucket.length - 1];
      if (last === undefined || last <= cutoff) this.buckets.delete(key);
    }
    if (this.buckets.size > maxKeys) {
      const removable = [...this.buckets.keys()].slice(0, this.buckets.size - maxKeys);
      for (const key of removable) this.buckets.delete(key);
    }
  }
}

function withDeadline<T>(
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(value);
    };
    timer = setTimeout(() => {
      controller.abort();
      finish(fallback);
    }, timeoutMs);
    timer.unref?.();
    task(controller.signal).then(
      (value) => finish(value),
      () => finish(fallback),
    );
  });
}

function removeFromSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function memberSnapshot(member: VoiceAnnouncementMember): PhraseTarget {
  return {
    memberId: member.memberId,
    userId: member.userId,
    name: member.name,
    kind: member.kind,
    state: member.state,
  };
}

export class VoiceStreamManager {
  private readonly streamsById = new Map<string, VoiceStream>();
  private readonly streamsByHash = new Map<string, VoiceStream>();
  private readonly userBroadcast = new Map<string, Set<string>>();
  private readonly userPreview = new Map<string, Set<string>>();
  private readonly seenEventIds = new Map<string, number>();
  private readonly sessionRevisions = new Map<string, bigint>();
  private readonly rebuildMarks = new Map<string, number>();
  private readonly userRateLimiter = new SlidingWindowLimiter();
  private readonly ipRateLimiter = new SlidingWindowLimiter();
  private readonly unknownTicketLimiter = new SlidingWindowLimiter();
  private readonly resolveSemaphore = new Semaphore(config.voiceStream.resolveConcurrency);
  private readonly pendingReconcile = new Set<string>();
  private assets: FixedAssets | null = null;
  private assetsState: 'unloaded' | 'ok' | 'invalid' = 'unloaded';
  private assetsReason: string | null = null;
  private assetsLoading: Promise<void> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private connectionCounter = 0;
  private activeConnections = 0;
  private reconcileRunning = false;
  private readonly metrics: VoiceStreamMetrics = {
    streamsStarted: 0,
    streamsRevoked: 0,
    connectionsOpened: 0,
    connectionsReplaced: 0,
    connectionsRejected: 0,
    unknownTicketRejected: 0,
    eventsEnqueued: 0,
    eventsDropped: 0,
    eventsExpired: 0,
    sentencesSkipped: 0,
    nicknameFallbacks: 0,
    resolutionTimeouts: 0,
    resolutionErrors: 0,
    silenceFramesSkipped: 0,
    bytesWritten: 0,
    framesWritten: 0,
  };

  metricsSnapshot(): VoiceStreamMetrics {
    return { ...this.metrics };
  }

  async init(): Promise<void> {
    if (!config.voiceStream.enabled) return;
    await this.ensureAssets();
    if (this.assetsState === 'invalid') {
      console.error('[voice-stream] disabled: assets invalid', { reason: this.assetsReason });
    }
  }

  private async ensureAssets(): Promise<boolean> {
    if (this.assetsState === 'ok' && this.assets) return true;
    if (this.assetsState === 'invalid') return false;
    if (!this.assetsLoading) {
      this.assetsLoading = (async () => {
        try {
          const assets = await loadFixedAssets();
          this.assets = assets;
          this.assetsState = 'ok';
        } catch (error) {
          this.assets = null;
          this.assetsState = 'invalid';
          this.assetsReason = assetFailureReason(error);
        } finally {
          this.assetsLoading = null;
        }
      })();
    }
    await this.assetsLoading;
    return this.assetsState === 'ok' && this.assets !== null;
  }

  private ensureTimers(): void {
    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => this.tick(), config.voiceStream.tickMs);
      this.tickTimer.unref?.();
    }
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(
        () => this.periodicReconcile(),
        config.voiceStream.reconcileIntervalMs,
      );
      this.reconcileTimer.unref?.();
    }
  }

  private stopTimers(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  async startStream(
    userId: string,
    input: VoiceStreamStartInput,
    clientIp: string | null,
  ): Promise<VoiceStreamStartResult> {
    if (input.mode !== 'broadcast' && input.mode !== 'preview') {
      throw new BizError(CODE_BUSINESS, '模式参数无效');
    }
    const mode: VoiceStreamMode = input.mode;
    if (mode === 'preview' && input.preview === true) {
      throw new BizError(CODE_BUSINESS, '参数无效');
    }
    if (!config.voiceStream.enabled) {
      throw new BizError(CODE_BUSINESS, '语音播报暂不可用');
    }
    const dialectText = input.dialect.trim();
    if (!isVoiceDialect(dialectText)) throw new BizError(CODE_BUSINESS, '方言参数无效');
    const variantText = (input.voiceVariant ?? 'female').trim();
    if (!isVoiceVariant(variantText)) throw new BizError(CODE_BUSINESS, '音色方案无效');
    if (!(await this.ensureAssets())) {
      throw new BizError(CODE_BUSINESS, '语音播报暂不可用');
    }
    const now = Date.now();
    if (!this.userRateLimiter.allow(`user:${userId}`, config.voiceStream.startRateUserPerMinute, now)) {
      throw new BizError(CODE_REJECTED, '操作过于频繁，请稍后再试');
    }
    if (
      clientIp &&
      !this.ipRateLimiter.allow(`ip:${clientIp}`, config.voiceStream.startRatePerIpPerMinute, now)
    ) {
      throw new BizError(CODE_REJECTED, '操作过于频繁，请稍后再试');
    }
    await requireUser(pool, userId);
    if (mode === 'broadcast') {
      const eligible = await pool.query(
        `SELECT 1
         FROM desk.session_members m
         JOIN desk.sessions s ON s.id = m.session_id
         WHERE m.user_id = $1
           AND m.state = 'active'
           AND m.kind = 'player'
           AND s.status = 1
         LIMIT 1`,
        [userId],
      );
      if ((eligible.rowCount ?? 0) === 0) {
        throw new BizError(CODE_BUSINESS, '当前没有可播报的对局');
      }
    }
    this.revokeExpired(now);
    if (mode === 'preview') {
      this.evictForPreviewQuota(userId);
      if (this.streamsById.size >= config.voiceStream.maxStreams) {
        throw new BizError(CODE_REJECTED, '语音播报暂时不可用');
      }
    } else {
      this.evictForBroadcastQuota(userId);
      if (this.streamsById.size >= config.voiceStream.maxStreams) {
        throw new BizError(CODE_REJECTED, '语音播报暂时不可用');
      }
    }

    const createdAt = Date.now();
    const ticket = randomBytes(32).toString('base64url');
    const ticketHash = createHash('sha256').update(ticket).digest('hex');
    const streamId = randomBytes(12).toString('hex');
    const expiresAt =
      createdAt +
      (mode === 'preview' ? config.voiceStream.previewTtlMs : config.voiceStream.maxLifetimeMs);
    const stream: VoiceStream = {
      streamId,
      ticketHash,
      userId,
      mode,
      dialect: dialectText,
      voiceVariant: variantText,
      previewOnOpen: mode === 'broadcast' && input.preview === true,
      pendingPreview: null,
      createdAt,
      expiresAt,
      disconnectedSince: createdAt,
      connection: null,
      queue: [],
      revoked: false,
      bytesWritten: 0,
      framesWritten: 0,
      drops: 0,
    };
    this.streamsById.set(streamId, stream);
    this.streamsByHash.set(ticketHash, stream);
    addToSetMap(mode === 'preview' ? this.userPreview : this.userBroadcast, userId, streamId);
    this.metrics.streamsStarted += 1;
    this.ensureTimers();
    return {
      streamId,
      url: `${config.publicBaseUrl}/voice/stream/${ticket}`,
      expiresAt: new Date(expiresAt).toISOString(),
      mode,
    };
  }

  stopStream(userId: string, streamId: string): Record<string, never> {
    const stream = this.streamsById.get(streamId);
    if (stream && stream.userId === userId) {
      this.revokeStream(stream, 'stopped');
    }
    return {};
  }

  closeUser(userId: string): void {
    for (const map of [this.userBroadcast, this.userPreview]) {
      const ids = map.get(userId);
      if (!ids) continue;
      for (const streamId of [...ids]) {
        const stream = this.streamsById.get(streamId);
        if (stream) this.revokeStream(stream, 'user-logoff');
      }
    }
  }

  closeAll(): void {
    this.stopTimers();
    this.pendingReconcile.clear();
    for (const stream of [...this.streamsById.values()]) {
      this.revokeStream(stream, 'shutdown');
    }
    this.streamsById.clear();
    this.streamsByHash.clear();
    this.userBroadcast.clear();
    this.userPreview.clear();
  }

  onGive(source: VoiceAnnouncementSource): void {
    if (!config.voiceStream.enabled) return;
    try {
      if (
        !source ||
        typeof source.eventId !== 'string' ||
        source.eventId.length === 0 ||
        typeof source.gameId !== 'string' ||
        source.gameId.length === 0 ||
        typeof source.revision !== 'string' ||
        !Number.isInteger(source.amount) ||
        source.amount < 1 ||
        source.amount > 99
      ) {
        return;
      }
      if (this.seenEventIds.has(source.eventId)) return;
      let revision: bigint;
      try {
        revision = BigInt(source.revision);
      } catch {
        return;
      }
      const previous = this.sessionRevisions.get(source.gameId);
      if (previous !== undefined && revision <= previous) return;
      this.sessionRevisions.set(source.gameId, revision);
      this.seenEventIds.set(source.eventId, Date.now());
      if (this.seenEventIds.size > 20_000) {
        const removable = [...this.seenEventIds.keys()].slice(0, this.seenEventIds.size - 10_000);
        for (const key of removable) this.seenEventIds.delete(key);
      }
      if (this.sessionRevisions.size > 20_000) {
        const removable = [...this.sessionRevisions.keys()].slice(
          0,
          this.sessionRevisions.size - 10_000,
        );
        for (const key of removable) this.sessionRevisions.delete(key);
      }
      const base = {
        amount: source.amount,
        gameId: source.gameId,
        revision: source.revision,
        eventId: source.eventId,
      };
      if (source.from.userId) {
        this.enqueueForUser(source.from.userId, {
          ...base,
          role: 'give',
          target: memberSnapshot(source.to),
        });
      }
      if (source.to.userId) {
        this.enqueueForUser(source.to.userId, {
          ...base,
          role: 'receive',
          target: memberSnapshot(source.from),
        });
      }
    } catch (error) {
      console.error(
        '[voice-stream] enqueue failed',
        error instanceof Error ? error.message : 'error',
      );
    }
  }

  onSessionMembershipChanged(gameId: string, userIds: string[]): void {
    if (!config.voiceStream.enabled || this.streamsById.size === 0) return;
    const affected = userIds.filter((id) => typeof id === 'string' && id.length > 0);
    if (affected.length === 0) return;
    const affectedSet = new Set(affected);
    for (const stream of this.streamsById.values()) {
      if (stream.revoked) continue;
      if (affectedSet.has(stream.userId)) this.removeQueueForGame(stream, gameId);
    }
    this.queueReconcile(affected);
  }

  onSessionEnded(gameId: string, userIds: string[]): void {
    if (!config.voiceStream.enabled || this.streamsById.size === 0) return;
    for (const stream of this.streamsById.values()) {
      if (stream.revoked) continue;
      this.removeQueueForGame(stream, gameId);
    }
    const affected = userIds.filter((id) => typeof id === 'string' && id.length > 0);
    if (affected.length > 0) this.queueReconcile(affected);
  }

  resolveTicket(ticket: string, clientIp: string | null): TicketLookupResult {
    if (!TICKET_PATTERN.test(ticket)) {
      return this.rejectUnknownTicket(clientIp);
    }
    const hash = createHash('sha256').update(ticket).digest('hex');
    const stream = this.streamsByHash.get(hash);
    if (!stream || stream.revoked) return this.rejectUnknownTicket(clientIp);
    if (Date.now() >= stream.expiresAt) {
      this.revokeStream(stream, 'expired');
      return { ok: false, status: 410 };
    }
    return { ok: true, stream };
  }

  canAcceptConnection(stream: VoiceStream): boolean {
    if (stream.connection) return true;
    return this.activeConnections < config.voiceStream.maxConnections;
  }

  startConnection(stream: VoiceStream, req: IncomingMessage, res: ServerResponse): void {
    const existing = stream.connection;
    if (existing) {
      existing.closed = true;
      existing.current = null;
      stream.connection = null;
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      try {
        existing.res.destroy();
      } catch {
        // 旧连接已断开
      }
      this.metrics.connectionsReplaced += 1;
    }
    const now = Date.now();
    const conn: StreamConnection = {
      id: (this.connectionCounter += 1),
      req,
      res,
      closed: false,
      waitingDrain: false,
      waitingSince: 0,
      wallStart: now,
      audioMs: 0,
      silenceIndex: 0,
      current: null,
      framesWritten: 0,
      bytesWritten: 0,
    };
    stream.connection = conn;
    stream.disconnectedSince = null;
    this.activeConnections += 1;
    this.metrics.connectionsOpened += 1;

    res.statusCode = 200;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'none');
    res.setHeader('X-Accel-Buffering', 'no');
    const socket = res.socket;
    if (socket) {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30_000);
    }
    const onClose = (): void => {
      this.detachConnection(stream, conn);
    };
    const onError = (): void => {
      this.closeConnection(stream, conn);
    };
    res.on('close', onClose);
    res.on('error', onError);
    res.on('drain', () => {
      if (stream.connection !== conn || conn.closed) return;
      conn.waitingDrain = false;
      conn.waitingSince = 0;
      if (stream.mode === 'preview') this.pumpPreview(stream, conn);
      else this.pumpBroadcast(stream);
    });
    req.on('error', onError);
    req.on('aborted', onClose);
    if (socket) socket.on('error', onError);
    try {
      res.flushHeaders();
    } catch {
      this.closeConnection(stream, conn);
      return;
    }
    if (stream.mode === 'preview') {
      const assets = this.assets;
      const frames = assets?.byDialect[stream.dialect].previewReceive5;
      if (!frames || frames.length === 0) {
        this.revokeStream(stream, 'assets-missing', false);
        return;
      }
      conn.current = { frames, index: 0 };
      this.pumpPreview(stream, conn);
      return;
    }
    if (stream.previewOnOpen) {
      stream.previewOnOpen = false;
      const frames = this.assets?.byDialect[stream.dialect].previewReceive5;
      if (frames && frames.length > 0) {
        stream.pendingPreview = frames;
      }
    }
    this.pumpBroadcast(stream);
  }

  private rejectUnknownTicket(clientIp: string | null): TicketLookupResult {
    const key = `unknown:${clientIp ?? 'unknown'}`;
    if (!this.unknownTicketLimiter.allow(key, config.voiceStream.unknownTicketRatePerIpPerMinute)) {
      this.metrics.unknownTicketRejected += 1;
      return { ok: false, status: 429 };
    }
    this.metrics.unknownTicketRejected += 1;
    return { ok: false, status: 404 };
  }

  private detachConnection(stream: VoiceStream, conn: StreamConnection): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.current = null;
    if (stream.connection === conn) {
      stream.connection = null;
      stream.disconnectedSince = Date.now();
      this.activeConnections = Math.max(0, this.activeConnections - 1);
    }
  }

  private closeConnection(stream: VoiceStream, conn: StreamConnection): void {
    this.detachConnection(stream, conn);
    try {
      conn.res.destroy();
    } catch {
      // 连接已关闭
    }
  }

  private revokeStream(
    stream: VoiceStream,
    reason: string,
    destroyConnection = true,
  ): void {
    void reason;
    if (stream.revoked) return;
    stream.revoked = true;
    for (const item of stream.queue) item.dropped = true;
    stream.queue = [];
    stream.pendingPreview = null;
    const conn = stream.connection;
    stream.connection = null;
    if (conn) {
      conn.closed = true;
      conn.current = null;
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      try {
        if (destroyConnection) conn.res.destroy();
        else conn.res.end();
      } catch {
        // 连接已关闭
      }
    }
    this.streamsById.delete(stream.streamId);
    this.streamsByHash.delete(stream.ticketHash);
    removeFromSetMap(this.userBroadcast, stream.userId, stream.streamId);
    removeFromSetMap(this.userPreview, stream.userId, stream.streamId);
    this.metrics.streamsRevoked += 1;
    if (this.streamsById.size === 0) this.stopTimers();
  }

  private revokeUserModeStreams(userId: string, mode: VoiceStreamMode, reason: string): void {
    const map = mode === 'preview' ? this.userPreview : this.userBroadcast;
    const ids = map.get(userId);
    if (!ids) return;
    for (const streamId of [...ids]) {
      const stream = this.streamsById.get(streamId);
      if (stream) this.revokeStream(stream, reason);
    }
  }

  private revokeUserAll(userId: string, reason: string): void {
    this.revokeUserModeStreams(userId, 'broadcast', reason);
    this.revokeUserModeStreams(userId, 'preview', reason);
  }

  private evictForBroadcastQuota(userId: string): void {
    const limit = config.voiceStream.maxBroadcastStreamsPerUser;
    const ids = this.userBroadcast.get(userId);
    if (!ids) return;
    const list = [...ids]
      .map((id) => this.streamsById.get(id))
      .filter((stream): stream is VoiceStream => stream !== undefined && !stream.revoked);
    if (list.length < limit) return;
    const idle = list
      .filter((stream) => stream.connection === null)
      .sort((left, right) => left.createdAt - right.createdAt);
    while ((this.userBroadcast.get(userId)?.size ?? 0) >= limit && idle.length > 0) {
      const candidate = idle.shift();
      if (candidate) this.revokeStream(candidate, 'replaced');
    }
    if ((this.userBroadcast.get(userId)?.size ?? 0) >= limit) {
      throw new BizError(CODE_REJECTED, '语音播报设备数已达上限');
    }
  }

  private evictForPreviewQuota(userId: string): void {
    const limit = config.voiceStream.maxPreviewStreamsPerUser;
    const ids = this.userPreview.get(userId);
    if (!ids) return;
    const list = [...ids]
      .map((id) => this.streamsById.get(id))
      .filter((stream): stream is VoiceStream => stream !== undefined && !stream.revoked)
      .sort((left, right) => {
        const leftConnected = left.connection === null ? 0 : 1;
        const rightConnected = right.connection === null ? 0 : 1;
        return leftConnected - rightConnected || left.createdAt - right.createdAt;
      });
    while ((this.userPreview.get(userId)?.size ?? 0) >= limit && list.length > 0) {
      const candidate = list.shift();
      if (candidate) this.revokeStream(candidate, 'replaced');
    }
  }

  private removeQueueForGame(stream: VoiceStream, gameId: string): void {
    if (stream.queue.length === 0) return;
    let removed = 0;
    stream.queue = stream.queue.filter((item) => {
      if (item.gameId !== gameId) return true;
      item.dropped = true;
      removed += 1;
      return false;
    });
    if (removed > 0) {
      stream.drops += removed;
      this.metrics.eventsDropped += removed;
    }
  }

  private enqueueForUser(userId: string, phrase: PhraseRequest): void {
    const ids = this.userBroadcast.get(userId);
    if (!ids) return;
    for (const streamId of [...ids]) {
      const stream = this.streamsById.get(streamId);
      if (stream) this.enqueuePhrase(stream, phrase);
    }
  }

  private enqueuePhrase(stream: VoiceStream, phrase: PhraseRequest): void {
    if (stream.revoked || stream.mode !== 'broadcast') return;
    const now = Date.now();
    if (stream.queue.length > 0) {
      const maxAge = config.voiceStream.queueMaxAgeMs;
      const kept: QueuedPhrase[] = [];
      for (const item of stream.queue) {
        if (now - item.enqueuedAt > maxAge) {
          item.dropped = true;
          stream.drops += 1;
          this.metrics.eventsExpired += 1;
        } else {
          kept.push(item);
        }
      }
      stream.queue = kept;
    }
    while (stream.queue.length >= config.voiceStream.queueMax) {
      const dropped = stream.queue.shift();
      if (dropped) {
        dropped.dropped = true;
        stream.drops += 1;
        this.metrics.eventsDropped += 1;
      }
    }
    const item: QueuedPhrase = {
      gameId: phrase.gameId,
      eventId: phrase.eventId,
      enqueuedAt: now,
      resolved: null,
      dropped: false,
    };
    stream.queue.push(item);
    this.metrics.eventsEnqueued += 1;
    void this.resolvePhrase(stream, phrase).then((resolved) => {
      if (item.dropped || stream.revoked) return;
      item.resolved = resolved;
      if (resolved.reason === 'timeout') this.metrics.resolutionTimeouts += 1;
      this.pumpBroadcast(stream);
    }, () => {
      if (item.dropped || stream.revoked) return;
      item.resolved = { frames: null, reason: 'error' };
      this.metrics.resolutionErrors += 1;
      this.pumpBroadcast(stream);
    });
  }

  private async resolvePhrase(stream: VoiceStream, phrase: PhraseRequest): Promise<ResolvedPhrase> {
    const assets = this.assets;
    if (!assets) return { frames: null, reason: 'assets' };
    const fallback: ResolvedPhrase = { frames: null, reason: 'timeout' };
    return withDeadline(
      async (signal) => {
        try {
          await this.resolveSemaphore.acquire(signal);
        } catch {
          return fallback;
        }
        try {
          if (signal.aborted) return fallback;
          return await this.resolvePhraseWork(stream, phrase, assets, signal);
        } finally {
          this.resolveSemaphore.release();
        }
      },
      config.voiceStream.resolveTimeoutMs,
      fallback,
    );
  }

  private async resolvePhraseWork(
    stream: VoiceStream,
    phrase: PhraseRequest,
    assets: FixedAssets,
    signal: AbortSignal,
  ): Promise<ResolvedPhrase> {
    const dialect = stream.dialect;
    const variant = stream.voiceVariant;
    const dialectAssets = assets.byDialect[dialect];

    const scorePath = voiceScoreClipPath(config.staticDir, dialect, variant, phrase.amount);
    let scoreRow: VoiceScoreClipRow | undefined;
    try {
      const scoreRes = await pool.query<VoiceScoreClipRow>(
        `SELECT * FROM desk.voice_score_clips
         WHERE dialect = $1 AND voice_variant = $2 AND score = $3`,
        [dialect, variant, phrase.amount],
      );
      scoreRow = scoreRes.rows[0];
    } catch {
      return { frames: null, reason: 'db_error' };
    }
    if (signal.aborted) return { frames: null, reason: 'timeout' };
    const scoreFrames = await this.loadScoreFrames(scoreRow, scorePath);
    if (!scoreFrames) {
      this.maybeRebuild(`score:${dialect}:${variant}`, () => scheduleScoreVoiceClips());
      return { frames: null, reason: 'score_missing' };
    }

    let nicknameFrames: Buffer[] | null = null;
    const target = phrase.target;
    if (target.userId !== null) {
      const sanitized = sanitizeVoiceNickname(target.name);
      if (sanitized.length > 0) {
        const expectedHash = voiceNameHash(
          config.tts.voiceVersion,
          dialect,
          variant,
          sanitized,
        );
        const expectedPath = voiceClipPath(
          config.staticDir,
          target.userId,
          dialect,
          variant,
          phrase.role,
        );
        let clipRow: UserVoiceClipRow | undefined;
        try {
          const clipRes = await pool.query<UserVoiceClipRow>(
            `SELECT * FROM desk.user_voice_clips
             WHERE user_id = $1 AND dialect = $2 AND voice_variant = $3 AND kind = $4`,
            [target.userId, dialect, variant, phrase.role],
          );
          clipRow = clipRes.rows[0];
        } catch {
          clipRow = undefined;
        }
        if (signal.aborted) return { frames: null, reason: 'timeout' };
        nicknameFrames = await this.loadUserClipFrames(
          clipRow,
          expectedPath,
          sanitized,
          expectedHash,
        );
        if (!nicknameFrames) {
          this.maybeRebuild(`user:${target.userId}`, () => scheduleUserVoice(target.userId as string));
        }
      }
    }
    if (!nicknameFrames) {
      const isTaiBan = target.userId === TAIBAN_USER_ID;
      nicknameFrames =
        phrase.role === 'give'
          ? isTaiBan
            ? dialectAssets.giveTaiban
            : dialectAssets.give
          : isTaiBan
            ? dialectAssets.receiveTaiban
            : dialectAssets.receive;
      this.metrics.nicknameFallbacks += 1;
    }
    if (signal.aborted) return { frames: null, reason: 'timeout' };
    return { frames: [...nicknameFrames, ...scoreFrames] };
  }

  private async loadScoreFrames(
    row: VoiceScoreClipRow | undefined,
    expectedPath: string,
  ): Promise<Buffer[] | null> {
    if (
      !row ||
      row.status !== 'ready' ||
      row.voice_version !== config.tts.voiceVersion ||
      row.path !== expectedPath ||
      row.bytes <= 0
    ) {
      return null;
    }
    try {
      const clip = await loadValidatedVoiceClip(expectedPath);
      if (clip.bytes !== row.bytes) return null;
      return clip.frames;
    } catch {
      return null;
    }
  }

  private async loadUserClipFrames(
    row: UserVoiceClipRow | undefined,
    expectedPath: string,
    sanitized: string,
    expectedHash: string,
  ): Promise<Buffer[] | null> {
    if (
      !row ||
      row.status !== 'ready' ||
      row.voice_version !== config.tts.voiceVersion ||
      row.sanitized_name !== sanitized ||
      row.name_hash !== expectedHash ||
      row.path !== expectedPath ||
      row.bytes <= 0
    ) {
      return null;
    }
    try {
      const clip = await loadValidatedVoiceClip(expectedPath);
      if (clip.bytes !== row.bytes) return null;
      return clip.frames;
    } catch {
      return null;
    }
  }

  private maybeRebuild(key: string, schedule: () => void): void {
    const now = Date.now();
    const last = this.rebuildMarks.get(key);
    if (last !== undefined && now - last < config.voiceStream.rebuildThrottleMs) return;
    this.rebuildMarks.set(key, now);
    if (this.rebuildMarks.size > 2000) {
      const cutoff = now - config.voiceStream.rebuildThrottleMs;
      for (const [entryKey, at] of [...this.rebuildMarks.entries()]) {
        if (this.rebuildMarks.size <= 1000) break;
        if (at <= cutoff) this.rebuildMarks.delete(entryKey);
      }
    }
    try {
      schedule();
    } catch (error) {
      console.error(
        '[voice-stream] rebuild schedule failed',
        error instanceof Error ? error.message : 'error',
      );
    }
  }

  private pumpPreview(stream: VoiceStream, conn: StreamConnection): void {
    if (stream.revoked || conn.closed || conn.waitingDrain) return;
    const res = conn.res;
    if (res.destroyed || res.writableEnded) {
      this.detachConnection(stream, conn);
      return;
    }
    const current = conn.current;
    if (!current) {
      this.revokeStream(stream, 'preview-completed', false);
      return;
    }
    while (current.index < current.frames.length && !conn.closed && !conn.waitingDrain) {
      if (res.destroyed || res.writableEnded) {
        this.detachConnection(stream, conn);
        return;
      }
      const remaining = current.frames.length - current.index;
      const count = Math.min(remaining, config.voiceStream.chunkFrames);
      const chunk = Buffer.concat(current.frames.slice(current.index, current.index + count));
      current.index += count;
      if (!this.writeChunk(stream, conn, chunk, count)) return;
    }
    if (current.index >= current.frames.length && !conn.waitingDrain && !conn.closed) {
      conn.current = null;
      this.revokeStream(stream, 'preview-completed', false);
    }
  }

  private pumpBroadcast(stream: VoiceStream): void {
    const assets = this.assets;
    const conn = stream.connection;
    if (!assets || !conn || stream.revoked || conn.closed || conn.waitingDrain) return;
    if (stream.mode !== 'broadcast') return;
    const res = conn.res;
    if (res.destroyed || res.writableEnded) {
      this.detachConnection(stream, conn);
      return;
    }
    const now = Date.now();
    const frameMs = MP3_FRAME_MS;
    const chunkFrames = config.voiceStream.chunkFrames;
    const chunkMs = chunkFrames * frameMs;

    if (stream.queue.length > 0) {
      const maxAge = config.voiceStream.queueMaxAgeMs;
      const kept: QueuedPhrase[] = [];
      for (const item of stream.queue) {
        if (now - item.enqueuedAt > maxAge) {
          item.dropped = true;
          stream.drops += 1;
          this.metrics.eventsExpired += 1;
        } else {
          kept.push(item);
        }
      }
      stream.queue = kept;
    }

    let hasReadySpeech = conn.current !== null || Boolean(stream.pendingPreview);
    if (!hasReadySpeech) {
      while (stream.queue.length > 0) {
        const front = stream.queue[0];
        if (!front) break;
        if (front.resolved === null) break;
        if (front.resolved.frames === null) {
          stream.queue.shift();
          front.dropped = true;
          stream.drops += 1;
          this.metrics.sentencesSkipped += 1;
          continue;
        }
        hasReadySpeech = true;
        break;
      }
    }

    const target = now - conn.wallStart + config.voiceStream.leadMs;
    let budget = target - conn.audioMs;
    if (budget <= 0) return;
    if (!hasReadySpeech && budget > config.voiceStream.maxLeadMs) {
      const skipFrames = Math.floor(budget / frameMs);
      if (skipFrames > 0) {
        conn.audioMs += skipFrames * frameMs;
        this.metrics.silenceFramesSkipped += skipFrames;
        budget = target - conn.audioMs;
      }
      if (budget < frameMs) return;
    }
    const availableFrames = Math.floor(budget / frameMs);
    if (availableFrames < 1) return;
    if (!(budget >= chunkMs || (hasReadySpeech && budget >= frameMs))) return;
    const framesToWrite = Math.min(availableFrames, chunkFrames);

    const frames: Buffer[] = [];
    while (frames.length < framesToWrite) {
      if (!conn.current && stream.pendingPreview) {
        conn.current = { frames: stream.pendingPreview, index: 0 };
        stream.pendingPreview = null;
      }
      const current = conn.current;
      if (current) {
        const frame = current.frames[current.index];
        if (!frame) {
          conn.current = null;
          continue;
        }
        frames.push(frame);
        current.index += 1;
        if (current.index >= current.frames.length) conn.current = null;
        continue;
      }
      let started = false;
      while (stream.queue.length > 0) {
        const front = stream.queue[0];
        if (!front) break;
        if (front.resolved === null) break;
        stream.queue.shift();
        front.dropped = true;
        if (front.resolved.frames === null) {
          stream.drops += 1;
          this.metrics.sentencesSkipped += 1;
          continue;
        }
        conn.current = { frames: front.resolved.frames, index: 0 };
        started = true;
        break;
      }
      if (started) continue;
      const silence = assets.silence;
      if (silence.length === 0) break;
      const silenceFrame = silence[conn.silenceIndex % silence.length];
      if (!silenceFrame) break;
      frames.push(silenceFrame);
      conn.silenceIndex = (conn.silenceIndex + 1) % silence.length;
    }
    if (frames.length === 0) return;
    const chunk = Buffer.concat(frames);
    if (this.writeChunk(stream, conn, chunk, frames.length)) {
      conn.audioMs += frames.length * frameMs;
    }
  }

  private writeChunk(
    stream: VoiceStream,
    conn: StreamConnection,
    chunk: Buffer,
    frameCount: number,
  ): boolean {
    if (stream.revoked || conn.closed) return false;
    if (
      stream.bytesWritten + chunk.length > config.voiceStream.maxStreamBytes ||
      stream.framesWritten + frameCount > config.voiceStream.maxStreamFrames
    ) {
      this.revokeStream(stream, 'stream-limit');
      return false;
    }
    const res = conn.res;
    if (res.destroyed || res.writableEnded) {
      this.detachConnection(stream, conn);
      return false;
    }
    let writable: boolean;
    try {
      writable = res.write(chunk);
    } catch {
      this.closeConnection(stream, conn);
      return false;
    }
    stream.bytesWritten += chunk.length;
    stream.framesWritten += frameCount;
    conn.bytesWritten += chunk.length;
    conn.framesWritten += frameCount;
    this.metrics.bytesWritten += chunk.length;
    this.metrics.framesWritten += frameCount;
    if (!writable) {
      conn.waitingDrain = true;
      conn.waitingSince = Date.now();
    }
    return true;
  }

  private tick(): void {
    const now = Date.now();
    for (const stream of [...this.streamsById.values()]) {
      if (stream.revoked) continue;
      if (now >= stream.expiresAt) {
        this.revokeStream(stream, 'expired');
        continue;
      }
      const conn = stream.connection;
      if (!conn) {
        const since = stream.disconnectedSince ?? stream.createdAt;
        if (now - since >= config.voiceStream.idleTimeoutMs) {
          this.revokeStream(stream, 'idle');
        }
        continue;
      }
      if (conn.closed) continue;
      if (
        conn.waitingDrain &&
        now - conn.waitingSince >= config.voiceStream.slowClientTimeoutMs
      ) {
        this.closeConnection(stream, conn);
        continue;
      }
      if (stream.mode === 'preview') this.pumpPreview(stream, conn);
      else this.pumpBroadcast(stream);
    }
    if (this.streamsById.size === 0) this.stopTimers();
  }

  private revokeExpired(now: number): void {
    for (const stream of [...this.streamsById.values()]) {
      if (stream.revoked) continue;
      if (now >= stream.expiresAt) {
        this.revokeStream(stream, 'expired');
        continue;
      }
      if (!stream.connection) {
        const since = stream.disconnectedSince ?? stream.createdAt;
        if (now - since >= config.voiceStream.idleTimeoutMs) {
          this.revokeStream(stream, 'idle');
        }
      }
    }
  }

  private periodicReconcile(): void {
    const now = Date.now();
    this.revokeExpired(now);
    if (this.streamsById.size === 0) return;
    const userIds = [...new Set([...this.streamsById.values()].map((stream) => stream.userId))];
    this.queueReconcile(userIds);
  }

  private queueReconcile(userIds: string[]): void {
    for (const userId of userIds) {
      if (typeof userId === 'string' && userId.length > 0) this.pendingReconcile.add(userId);
    }
    if (!this.reconcileRunning && this.pendingReconcile.size > 0) {
      void this.runReconcile();
    }
  }

  private async runReconcile(): Promise<void> {
    if (this.reconcileRunning) return;
    this.reconcileRunning = true;
    try {
      while (this.pendingReconcile.size > 0) {
        const ids = [...this.pendingReconcile].slice(0, 500);
        for (const id of ids) this.pendingReconcile.delete(id);
        await this.applyReconcile(ids);
      }
    } catch (error) {
      console.error(
        '[voice-stream] reconcile failed',
        error instanceof Error ? error.message : 'error',
      );
    } finally {
      this.reconcileRunning = false;
      if (this.pendingReconcile.size > 0) void this.runReconcile();
    }
  }

  private async applyReconcile(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    const res = await pool.query<{ id: string; eligible: boolean }>(
      `SELECT u.id,
              EXISTS (
                SELECT 1
                FROM desk.session_members m
                JOIN desk.sessions s ON s.id = m.session_id
                WHERE m.user_id = u.id
                  AND m.kind = 'player'
                  AND m.state = 'active'
                  AND s.status = 1
              ) AS eligible
       FROM desk.users u
       WHERE u.id = ANY($1::varchar[]) AND u.deleted_at IS NULL`,
      [userIds],
    );
    const eligibility = new Map(res.rows.map((row) => [row.id, row.eligible]));
    for (const userId of userIds) {
      const eligible = eligibility.get(userId);
      if (eligible === undefined) {
        this.revokeUserAll(userId, 'user-unavailable');
      } else if (!eligible) {
        this.revokeUserModeStreams(userId, 'broadcast', 'no-active-room');
      }
    }
  }
}

export const voiceStream = new VoiceStreamManager();
