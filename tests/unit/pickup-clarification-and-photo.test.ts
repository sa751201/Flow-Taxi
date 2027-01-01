import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockPushMessage = vi.fn().mockResolvedValue({});

vi.mock('../../src/services/line-client.js', () => ({
  getLineClient: vi.fn(() => ({
    pushMessage: mockPushMessage,
  })),
  getLineBlobClient: vi.fn(() => ({
    getMessageContent: vi.fn(),
  })),
}));

import {
  detectAmbiguousPickupLandmark,
  hasSpecificPickupDetail,
  createPickupClarificationMessage,
  mergePickupWithClarification,
  setPendingClarification,
  getPendingClarification,
  clearPendingClarification,
  upsertPermanentLandmark,
  listAllLandmarks,
  deletePermanentLandmark,
  clearPermanentLandmarkMemoryCache,
} from '../../src/services/pickup-clarification.js';
import {
  storeTripPhotoBuffer,
  getStoredTripPhoto,
  clearTripPhotoStore,
  forwardTripPhotoToPassenger,
  forwardTripPhotoToDriver,
} from '../../src/services/trip-photo.js';
import { upsertDriver } from '../../src/db/queries/drivers.js';
import { isCustomerInChatSession, endCustomerChatSession } from '../../src/services/order-chat.js';

describe('大地標上車點追問與雙向現場照片轉傳', () => {
  beforeEach(() => {
    mockPushMessage.mockClear();
    clearTripPhotoStore();
    clearPendingClarification('U_cust_clarify');
    clearPermanentLandmarkMemoryCache();
    endCustomerChatSession('U_photo_cust');
  });

  describe('pickup-clarification 大型上車地點偵測與 Quick Reply', () => {
    it('大安森林公園、台北車站等大型地標（無門牌/側門）應觸發追問並帶出周圍路名選項', async () => {
      const daan = await detectAmbiguousPickupLandmark('大安森林公園');
      expect(daan).not.toBeNull();
      expect(daan!.landmarkName).toBe('大安森林公園');
      expect(daan!.options).toContain('新生南路側');
      expect(daan!.options).toContain('信義路側(捷運站)');

      const tpe = await detectAmbiguousPickupLandmark('台北車站');
      expect(tpe).not.toBeNull();
      expect(tpe!.options).toContain('東三門');

      const genericPark = await detectAmbiguousPickupLandmark('青年公園');
      expect(genericPark).not.toBeNull();
      expect(genericPark!.options.length).toBeGreaterThanOrEqual(2);
    });

    it('已有明確門牌、側門、出口或超商之上車點不應重複追問', async () => {
      expect(hasSpecificPickupDetail('台北市信義路五段7號')).toBe(true);
      expect(await detectAmbiguousPickupLandmark('台北市信義路五段7號')).toBeNull();
      expect(await detectAmbiguousPickupLandmark('台北車站東三門')).toBeNull();
      expect(await detectAmbiguousPickupLandmark('大安森林公園信義路側')).toBeNull();
      expect(await detectAmbiguousPickupLandmark('板橋民生路三段323號')).toBeNull();
    });

    it('追問訊息應包含周圍路名按鈕、傳送目前位置、打字拉起鍵盤與略過直接叫車', () => {
      const msg = createPickupClarificationMessage('大安森林公園', [
        '信義路側(捷運站)',
        '新生南路側',
        '建國南路側',
        '和平東路側',
      ]);
      expect(msg.type).toBe('text');
      expect(msg.text).toContain('大安森林公園');

      const items = msg.quickReply?.items || [];
      const labels = items.map((i: any) => i.action.label);
      expect(labels).toContain('信義路側(捷運站)');
      expect(labels).toContain('📍 傳送目前位置');
      expect(labels).toContain('✍️ 打字詳細說明');
      expect(labels).toContain('⚡ 略過直接叫車');

      const locationItem: any = items.find((i: any) => i.action.type === 'location');
      expect(locationItem).toBeDefined();
      const keyboardItem: any = items.find((i: any) => i.action.label === '✍️ 打字詳細說明');
      expect(keyboardItem.action.inputOption).toBe('openKeyboard');
    });

    it('草稿暫存、合併細部位置與逾時清除應正常運作', () => {
      setPendingClarification('U_cust_clarify', {
        customerId: 'U_cust_clarify',
        rawText: '上車：大安森林公園\n下車：台北101',
        parsedOrder: {
          serviceType: 'city',
          pickupAddress: '大安森林公園',
          dropoffAddress: '台北101',
          passengerCount: 1,
          isOrderTemplate: true,
        },
        landmarkName: '大安森林公園',
        options: ['信義路側(捷運站)'],
      });

      const active = getPendingClarification('U_cust_clarify');
      expect(active).not.toBeNull();
      expect(mergePickupWithClarification(active!.parsedOrder.pickupAddress, '新生南路側')).toBe(
        '大安森林公園（新生南路側）'
      );

      // 6 分鐘後應逾時失效
      expect(getPendingClarification('U_cust_clarify', Date.now() + 6 * 60 * 1000)).toBeNull();
    });

    it('永久地標庫應支援新增、覆寫、重複命中計數與刪除還原', async () => {
      await upsertPermanentLandmark('青年公園', ['水源路側', '青年路側', '國興路側'], 'custom');

      const matched = await detectAmbiguousPickupLandmark('青年公園');
      expect(matched).not.toBeNull();
      expect(matched!.source).toBe('custom');
      expect(matched!.options).toEqual(['水源路側', '青年路側', '國興路側']);

      const all = await listAllLandmarks();
      const qn = all.find((x) => x.landmarkName === '青年公園');
      expect(qn).toBeDefined();
      expect(qn!.hitCount).toBe(1);

      const deleted = await deletePermanentLandmark('青年公園');
      expect(deleted).toBe(true);
    });
  });

  describe('trip-photo 雙向現場照片暫存與轉傳', () => {
    it('應可暫存圖片並透過隨機 Token 取出，逾時後回傳 null', () => {
      const sampleBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
      const { token, url } = storeTripPhotoBuffer(sampleBuf, 'image/jpeg');
      expect(token).toHaveLength(40);
      expect(url).toContain(`/api/media/trip-photo/${token}`);

      const loaded = getStoredTripPhoto(token);
      expect(loaded).not.toBeNull();
      expect(loaded!.buffer.equals(sampleBuf)).toBe(true);

      // 超過 2 小時後自動失效
      expect(getStoredTripPhoto(token, Date.now() + 3 * 60 * 60 * 1000)).toBeNull();
    });

    it('forwardTripPhotoToPassenger 應推送司機現場照片給乘客並開啟溝通 session，且略過 mock 乘客', async () => {
      await upsertDriver({
        line_user_id: 'U_driver_photo_1',
        display_name: '阿明',
        plate_number: 'TDC-8888',
        car_color: '白色',
        car_brand: 'Toyota CC',
        registered: true,
      });

      const order: any = {
        id: 'ord-photo-1234',
        customer_id: 'U_photo_cust',
        driver_id: 'U_driver_photo_1',
        pickup_address: '大安森林公園（信義路側）',
        status: 'arrived',
      };

      const ok = await forwardTripPhotoToPassenger(
        order,
        'U_driver_photo_1',
        'https://example.com/api/media/trip-photo/abc'
      );
      expect(ok).toBe(true);
      expect(mockPushMessage).toHaveBeenCalledWith({
        to: 'U_photo_cust',
        messages: [
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('阿明（白色 Toyota CC TDC-8888）'),
          }),
          {
            type: 'image',
            originalContentUrl: 'https://example.com/api/media/trip-photo/abc',
            previewImageUrl: 'https://example.com/api/media/trip-photo/abc',
          },
        ],
      });
      expect(isCustomerInChatSession('U_photo_cust')).toBe(true);

      // mock 乘客應直接跳過不呼叫 pushMessage
      mockPushMessage.mockClear();
      const skipped = await forwardTripPhotoToPassenger(
        { ...order, customer_id: 'mock_customer_1' },
        'U_driver_photo_1',
        'https://example.com/api/media/trip-photo/abc'
      );
      expect(skipped).toBe(false);
      expect(mockPushMessage).not.toHaveBeenCalled();
    });

    it('forwardTripPhotoToDriver 應將乘客現場照片雙向轉傳給接單司機', async () => {
      const order: any = {
        id: 'ord-photo-5678',
        customer_id: 'U_photo_cust',
        driver_id: 'U_driver_photo_1',
        pickup_address: '台北車站（東三門）',
        status: 'accepted',
      };

      const ok = await forwardTripPhotoToDriver(
        order,
        'https://example.com/api/media/trip-photo/xyz'
      );
      expect(ok).toBe(true);
      expect(mockPushMessage).toHaveBeenCalledWith({
        to: 'U_driver_photo_1',
        messages: [
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('乘客現場照片'),
          }),
          {
            type: 'image',
            originalContentUrl: 'https://example.com/api/media/trip-photo/xyz',
            previewImageUrl: 'https://example.com/api/media/trip-photo/xyz',
          },
        ],
      });
    });
  });
});
