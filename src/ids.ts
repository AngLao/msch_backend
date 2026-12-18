import { randomBytes } from 'node:crypto';

export const TAIBAN_ID = '888888888888888888888888';

export function newId(): string {
  for (;;) {
    const id = randomBytes(12).toString('hex');
    if (id !== TAIBAN_ID) return id;
  }
}
