import { pool } from '../db.js';
import { notifyGameEnded } from '../realtime/notify.js';
import type { OutboxMessageRow } from '../types.js';

export const OUTBOX_LEASE_MS = 30_000;
export const OUTBOX_MAX_ATTEMPTS = 8;
const DEFAULT_BATCH_SIZE = 20;

export type OutboxDeliver = (message: OutboxMessageRow) => void;

function defaultDeliver(message: OutboxMessageRow): void {
  if (message.topic !== 'live.gameEnded') {
    throw new Error(`unsupported outbox topic ${message.topic}`);
  }
  const payload = message.payload;
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('outbox payload is invalid');
  }
  const revision = (payload as { revision?: unknown }).revision;
  if (typeof revision !== 'string' || revision === '') {
    throw new Error('outbox payload revision is invalid');
  }
  notifyGameEnded(
    message.recipient_user_id,
    message.session_id,
    revision,
    message.completion_seq,
  );
}

export async function claimOutboxBatch(
  limit = DEFAULT_BATCH_SIZE,
): Promise<OutboxMessageRow[]> {
  const res = await pool.query<OutboxMessageRow>(
    `WITH claim AS (
       SELECT id FROM desk.outbox_messages
       WHERE delivered_at IS NULL
         AND failed_at IS NULL
         AND available_at <= now()
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE desk.outbox_messages o
     SET locked_until = now() + ($2::text || ' milliseconds')::interval,
         attempts = o.attempts + 1
     FROM claim
     WHERE o.id = claim.id
     RETURNING o.*`,
    [limit, OUTBOX_LEASE_MS],
  );
  return res.rows;
}

export async function markOutboxDelivered(id: string): Promise<void> {
  await pool.query(
    `UPDATE desk.outbox_messages
     SET delivered_at = now(), locked_until = NULL, last_error = NULL
     WHERE id = $1 AND delivered_at IS NULL`,
    [id],
  );
}

export async function markOutboxAttemptFailed(
  id: string,
  attempts: number,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await pool.query(
    `UPDATE desk.outbox_messages
     SET failed_at = CASE WHEN attempts >= $2 THEN now() ELSE failed_at END,
         available_at = CASE
           WHEN attempts >= $2 THEN available_at
           ELSE now() + (LEAST(60, (1 << LEAST(attempts, 6))) || ' seconds')::interval
         END,
         locked_until = NULL,
         last_error = left($3, 500)
     WHERE id = $1 AND delivered_at IS NULL`,
    [id, OUTBOX_MAX_ATTEMPTS, message],
  );
}

export async function processOutboxOnce(
  limit = DEFAULT_BATCH_SIZE,
  deliver: OutboxDeliver = defaultDeliver,
): Promise<number> {
  const messages = await claimOutboxBatch(limit);
  for (const message of messages) {
    try {
      deliver(message);
      await markOutboxDelivered(message.id);
    } catch (error) {
      await markOutboxAttemptFailed(message.id, message.attempts, error).catch(
        (markError: unknown) => {
          console.error('[outbox] failed to record attempt', markError);
        },
      );
    }
  }
  return messages.length;
}

export interface OutboxWorkerHandle {
  stop(): Promise<void>;
}

export function startOutboxWorker(pollMs = 500): OutboxWorkerHandle {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const schedule = (): void => {
    if (!active) return;
    timer = setTimeout(() => {
      timer = null;
      inFlight = (async () => {
        try {
          await processOutboxOnce();
        } catch (error) {
          console.error('[outbox] poll failed', error);
        }
      })().finally(() => {
        inFlight = null;
        schedule();
      });
    }, pollMs);
  };
  schedule();

  return {
    stop: async () => {
      active = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) await inFlight;
    },
  };
}
