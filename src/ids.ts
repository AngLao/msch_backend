import { randomBytes } from 'node:crypto';

export const TAIBAN_USER_ID = '000000000000000000000001';

export function newId(): string {
  return randomBytes(12).toString('hex');
}
