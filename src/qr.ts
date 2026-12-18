import QRCode from 'qrcode';
import { BizError, CODE_BUSINESS } from './errors.js';

export const JOIN_PAGE_PATH = 'pages/multi-person/join/join';

export function roomQrScene(roomNo: number): string {
  return String(roomNo);
}

export function roomQrPayload(roomNo: number): string {
  return `${JOIN_PAGE_PATH}?scene=${roomNo}`;
}

export function renderStandardQr(content: string): Promise<Buffer> {
  return QRCode.toBuffer(content, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 430,
  }).catch(() => {
    throw new BizError(CODE_BUSINESS, '二维码生成失败，请稍后重试');
  });
}

export async function buildRoomQr(
  roomNo: number,
  officialQr: (scene: string) => Promise<Buffer>,
): Promise<Buffer> {
  try {
    return await officialQr(roomQrScene(roomNo));
  } catch {
    return renderStandardQr(roomQrPayload(roomNo));
  }
}
