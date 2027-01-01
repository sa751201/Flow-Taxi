import crypto from 'node:crypto';
import { getAppBaseUrl } from '../config/env.js';
import { getLineClient, getLineBlobClient } from './line-client.js';
import { getDriverById } from '../db/queries/drivers.js';
import { isReservationOrder } from './reservation.js';
import { startCustomerChatSession } from './order-chat.js';
import type { Order } from '../types/dispatch.js';

export interface StoredTripPhoto {
  buffer: Buffer;
  contentType: string;
  createdAt: number;
  expiresAt: number;
}

const PHOTO_TTL_MS = 2 * 60 * 60 * 1000; // 2 小時自動失效
const MAX_STORED_PHOTOS = 80;
const photoStore = new Map<string, StoredTripPhoto>();

function pruneExpiredPhotos(nowMs: number = Date.now()): void {
  for (const [token, item] of photoStore.entries()) {
    if (nowMs >= item.expiresAt) {
      photoStore.delete(token);
    }
  }
  while (photoStore.size > MAX_STORED_PHOTOS) {
    const oldestKey = photoStore.keys().next().value;
    if (!oldestKey) break;
    photoStore.delete(oldestKey);
  }
}

/**
 * 將圖片 Buffer 暫存於記憶體並回傳帶隨機 Token 的短效公開 HTTPS 網址（供 LINE ImageMessage 讀取）
 */
export function storeTripPhotoBuffer(
  buffer: Buffer,
  contentType: string = 'image/jpeg'
): { token: string; url: string } {
  const now = Date.now();
  pruneExpiredPhotos(now);

  const token = crypto.randomBytes(20).toString('hex');
  photoStore.set(token, {
    buffer,
    contentType,
    createdAt: now,
    expiresAt: now + PHOTO_TTL_MS,
  });

  const url = `${getAppBaseUrl()}/api/media/trip-photo/${token}`;
  return { token, url };
}

/**
 * 依隨機 Token 取出尚未過期的現場照片
 */
export function getStoredTripPhoto(token: string, nowMs: number = Date.now()): StoredTripPhoto | null {
  if (!token) return null;
  const item = photoStore.get(token);
  if (!item) return null;
  if (nowMs >= item.expiresAt) {
    photoStore.delete(token);
    return null;
  }
  return item;
}

export function clearTripPhotoStore(): void {
  photoStore.clear();
}

/**
 * 從 LINE Content API 下載使用者剛上傳的圖片並轉為短效公開 HTTPS 連結
 */
export async function downloadAndStoreLineImage(messageId: string): Promise<{ token: string; url: string }> {
  const blobClient = getLineBlobClient();
  const stream: any = await blobClient.getMessageContent(messageId);
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) {
    throw new Error('下載的 LINE 圖片內容為空');
  }

  // 簡易魔術位元判斷 PNG / JPEG
  const isPng = buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const contentType = isPng ? 'image/png' : 'image/jpeg';

  return storeTripPhotoBuffer(buffer, contentType);
}

/**
 * 將司機拍攝的現場抵達照片轉傳給乘客 1:1 OA
 */
export async function forwardTripPhotoToPassenger(
  order: Order,
  driverId: string,
  imageUrl: string
): Promise<boolean> {
  const customerId = order.customer_id;
  if (
    !customerId ||
    customerId === 'UNKNOWN_CUSTOMER' ||
    customerId.startsWith('mock_') ||
    customerId.startsWith('DEV_')
  ) {
    return false;
  }

  const lineClient = getLineClient();
  const driver = await getDriverById(driverId);
  const driverName = driver?.display_name || '接單司機';
  const carDesc = [driver?.car_color, driver?.car_brand, driver?.plate_number].filter(Boolean).join(' ');
  const headerLine = carDesc
    ? `📸【司機現場照片】${driverName}（${carDesc}）`
    : `📸【司機現場照片】${driverName}`;

  try {
    await lineClient.pushMessage({
      to: customerId,
      messages: [
        {
          type: 'text',
          text: `${headerLine}\n已抵達上車地點附近，請參考下方現場照片！`,
        },
        {
          type: 'image',
          originalContentUrl: imageUrl,
          previewImageUrl: imageUrl,
        },
      ],
    });
    startCustomerChatSession(customerId, order.id);
    return true;
  } catch (err: any) {
    console.error(`[Trip Photo] 轉傳司機現場照片至乘客 ${customerId} 失敗:`, err.message);
    return false;
  }
}

/**
 * 將乘客拍攝的現場位置照片轉傳給接單司機 1:1 OA
 */
export async function forwardTripPhotoToDriver(
  order: Order,
  imageUrl: string
): Promise<boolean> {
  const driverId = order.driver_id;
  if (
    !driverId ||
    driverId === 'driver_guest' ||
    driverId.startsWith('mock_') ||
    driverId.startsWith('DEV_')
  ) {
    return false;
  }

  const lineClient = getLineClient();
  const isRes = isReservationOrder(order);
  const orderType = isRes ? '📅 預約單' : '⚡ 即時單';

  try {
    await lineClient.pushMessage({
      to: driverId,
      messages: [
        {
          type: 'text',
          text: `📸【乘客現場照片】\n${orderType}｜${order.pickup_address}\n乘客已傳送現場環境照片供您參考！`,
        },
        {
          type: 'image',
          originalContentUrl: imageUrl,
          previewImageUrl: imageUrl,
        },
      ],
    });
    return true;
  } catch (err: any) {
    console.error(`[Trip Photo] 轉傳乘客現場照片至司機 ${driverId} 失敗:`, err.message);
    return false;
  }
}
