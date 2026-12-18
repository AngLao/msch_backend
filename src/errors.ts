export class BizError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'BizError';
    this.code = code;
  }
}

export function fail(code: number, message: string): never {
  throw new BizError(code, message);
}

export const CODE_OK = 200;
export const CODE_BUSINESS = 201;
export const CODE_AUTH = 202;
export const CODE_UNREGISTERED = 203;
export const CODE_GONE = 205;
export const CODE_REJECTED = 206;
