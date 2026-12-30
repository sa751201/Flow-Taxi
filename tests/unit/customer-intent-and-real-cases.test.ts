import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseCustomerOrderMessage } from '../../src/services/order-parser.js';
import { parseScheduledTimeString } from '../../src/services/reservation.js';
import {
  SERVICE_AREA_LABEL,
  classifyCancelIntent,
  isPoliteAckMessage,
  isSecondCarRequest,
  isDuplicateOrderAddress,
  detectOutOfAreaInquiry,
  recordOutOfAreaReply,
  getRecentOutOfAreaReply,
  recordOrderUrge,
  resetCustomerIntentState,
} from '../../src/services/customer-intent.js';
import { handleLineEvents } from '../../src/handlers/line-webhook.js';
import { getLineClient } from '../../src/services/line-client.js';
import { memoryOrders } from '../../src/db/queries/orders.js';
import { env } from '../../src/config/env.js';

function makeUserTextEvent(userId: string, text: string) {
  return {
    type: 'message' as const,
    replyToken: 'mock-reply-token',
    timestamp: Date.now(),
    mode: 'active' as const,
    source: {
      type: 'user' as const,
      userId,
    },
    webhookEventId: 'evt-' + Math.random().toString(36).slice(2),
    deliveryContext: { isRedelivery: false },
    message: {
      id: 'msg-' + Math.random().toString(36).slice(2),
      type: 'text' as const,
      text,
      quoteToken: 'qt',
    },
  };
}

describe('Real-World LINE OA Customer Scenarios (7 Screenshots)', () => {
  const createdOrderIds: string[] = [];
  let origAdminGroupId: string;
  let origDriverGroupId: string;

  beforeEach(() => {
    resetCustomerIntentState();
    origAdminGroupId = env.ADMIN_GROUP_ID;
    origDriverGroupId = env.DRIVER_GROUP_ID;
    env.ADMIN_GROUP_ID = 'C_TEST_ADMIN_GROUP';
    env.DRIVER_GROUP_ID = 'C_TEST_DRIVER_GROUP';
  });

  afterEach(() => {
    env.ADMIN_GROUP_ID = origAdminGroupId;
    env.DRIVER_GROUP_ID = origDriverGroupId;
    for (const id of createdOrderIds) {
      memoryOrders.delete(id);
    }
    createdOrderIds.length = 0;
    vi.restoreAllMocks();
  });

  describe('叫車解析器實戰案例（截圖 1, 2, 4, 5, 6）', () => {
    it('截圖 1（廖東星）：換行地址＋無標籤備註「不要改裝車」與「來回來回」', () => {
      const msg1 = `給我一台車
上車地點
板橋民生路三段323號
下車地點
板橋南雅夜市
不要改裝車`;
      const p1 = parseCustomerOrderMessage(msg1);
      expect(p1.isOrderTemplate).toBe(true);
      expect(p1.pickupAddress).toBe('板橋民生路三段323號');
      expect(p1.dropoffAddress).toBe('板橋南雅夜市');
      expect(p1.note).toContain('不要改裝車');

      const msg2 = `我要一台車
上車地點民生路三段323號
下車地點
新莊民安路
來回來回`;
      const p2 = parseCustomerOrderMessage(msg2);
      expect(p2.pickupAddress).toBe('民生路三段323號');
      expect(p2.dropoffAddress).toBe('新莊民安路');
      expect(p2.note).toContain('來回來回');
    });

    it('截圖 2（Don）：口語兩行「在台北市敬業三路11號上車\\n到天母」', () => {
      const p = parseCustomerOrderMessage('在台北市敬業三路11號上車\n到天母');
      expect(p.isOrderTemplate).toBe(true);
      expect(p.pickupAddress).toBe('台北市敬業三路11號');
      expect(p.dropoffAddress).toBe('天母');
    });

    it('截圖 4（蔡雪紅）：語音開頭逗號「，林森北路147號全家，到新莊區福德二街45號。」', () => {
      const p = parseCustomerOrderMessage('，林森北路147號全家，到新莊區福德二街45號。');
      expect(p.isOrderTemplate).toBe(true);
      expect(p.pickupAddress).toBe('林森北路147號全家');
      expect(p.dropoffAddress).toBe('新莊區福德二街45號');
    });

    it('截圖 5（妮）：「上車地址 / 下車地址 / 乘坐人數 / 其他備註 / 當日免填」且空行李不誤判為機場單', () => {
      const msg = `日期：當日免填
時間：12:00
上車地址：238新北市樹林區圳民里中正路248巷7號
下車地址：10491臺北市中山區朱馥里長春路187號
乘坐人數：1
手機號碼：0922919255
行李數量：
其他備註：可電子煙 可轉帳`;
      const p = parseCustomerOrderMessage(msg);
      expect(p.isOrderTemplate).toBe(true);
      expect(p.serviceType).toBe('city');
      expect(p.pickupAddress).toBe('238新北市樹林區圳民里中正路248巷7號');
      expect(p.dropoffAddress).toBe('10491臺北市中山區朱馥里長春路187號');
      expect(p.passengerCount).toBe(1);
      expect(p.phone).toBe('0922919255');
      expect(p.note).toBe('可電子煙 可轉帳');
      expect(p.scheduledTimeText).toBe('12:00');
    });

    it('截圖 6（黃燕兒）：民國年「115/12/20」正確轉西元 2026，且「時間：現在」強制判定為即時單', () => {
      const msg = `暱稱：范日輝
日期：115/12/20
時間：現在
上車：泰山區明志路一段492巷7號
下車：新北市鶯歌區國際二路6巷15號
人數：1
備註：司機不抽煙`;
      const p = parseCustomerOrderMessage(msg);
      expect(p.customerName).toBe('范日輝');
      expect(p.pickupAddress).toBe('泰山區明志路一段492巷7號');
      expect(p.dropoffAddress).toBe('新北市鶯歌區國際二路6巷15號');
      expect(p.note).toBe('司機不抽煙');
      // 因為時間寫「現在」，必須視為即時單（scheduledTimeText 為 undefined）
      expect(p.scheduledTimeText).toBeUndefined();

      // 若是未來民國年預約時間，應正確換算西元年 2026
      const mockNow = new Date('2026-12-19T10:00:00+08:00');
      const rocRes = parseScheduledTimeString('115/12/20 14:30', mockNow);
      expect(rocRes).not.toBeNull();
      expect(rocRes?.isReservation).toBe(true);
      expect(rocRes?.formattedText).toBe('2026/12/20 14:30');
    });
  });

  describe('取消、隱含取消、禮貌短詞、跨區與重貼防呆單元規則', () => {
    it('明確取消（「消」「不好意思取消」）、隱含取消（「已經搭到車了」「算了」）、曖昧數字（「2」）與負向排除（「不要取消」）', () => {
      expect(classifyCancelIntent('消', { hasActiveOrder: true, hasWaitingOrder: true })).toBe('explicit_cancel');
      expect(classifyCancelIntent('不好意思取消', { hasActiveOrder: true })).toBe('explicit_cancel');
      expect(classifyCancelIntent('不要取消', { hasActiveOrder: true })).toBe('none');
      expect(classifyCancelIntent('已經搭到車了', { hasActiveOrder: true })).toBe('implicit_cancel');
      expect(classifyCancelIntent('算了', { hasActiveOrder: true })).toBe('implicit_cancel');
      expect(classifyCancelIntent('等太久了不等了', { hasActiveOrder: true })).toBe('implicit_cancel');
      expect(classifyCancelIntent('2', { hasActiveOrder: true, hasWaitingOrder: true })).toBe('ambiguous_number');
      // 無進行中訂單時，「消」與「2」不誤觸取消
      expect(classifyCancelIntent('消', { hasActiveOrder: false })).toBe('none');
      expect(classifyCancelIntent('2', { hasActiveOrder: false, hasWaitingOrder: false })).toBe('none');
    });

    it('Ok / 好 / 謝謝 等簡短確認詞辨識', () => {
      expect(isPoliteAckMessage('Ok')).toBe(true);
      expect(isPoliteAckMessage('好')).toBe(true);
      expect(isPoliteAckMessage('謝謝！')).toBe(true);
      expect(isPoliteAckMessage('我在門口沒有看到。')).toBe(false);
    });

    it('加叫第二台車與重複重貼地址比對', () => {
      expect(isSecondCarRequest('有別台車到三重嗎')).toBe(true);
      expect(
        isDuplicateOrderAddress(
          '新北市三重區水漾路二段35號',
          '241新北市三重區水漾路二段35號',
          '台北市內湖區大湖街131巷18弄18號',
          '臺北市內湖區大湖街131巷18弄18號'
        )
      ).toBe(true);
    });

    it('服務範圍（基隆、雙北、桃園、新竹）與超出範圍（花蓮、台中）偵測', () => {
      expect(SERVICE_AREA_LABEL).toContain('新竹');
      expect(detectOutOfAreaInquiry('請問花蓮有車嗎')).toEqual({ isOutOfArea: true, region: '花蓮' });
      expect(detectOutOfAreaInquiry('新竹有車嗎')).toEqual({ isOutOfArea: false });
      recordOutOfAreaReply('U_hualien', '花蓮');
      expect(getRecentOutOfAreaReply('U_hualien')?.region).toBe('花蓮');
    });

    it('催單次數：第 1 次通知司機群組，第 2 次起只通知幹部群組', () => {
      expect(recordOrderUrge('ord-urge-1')).toEqual({ urgeNumber: 1, action: 'notify_driver_group' });
      expect(recordOrderUrge('ord-urge-1')).toEqual({ urgeNumber: 2, action: 'notify_admin_only' });
      expect(recordOrderUrge('ord-urge-1')).toEqual({ urgeNumber: 3, action: 'notify_admin_only' });
    });
  });

  describe('Webhook 端到端互動驗證（完全攔截 LINE API）', () => {
    it('截圖 5 跨區兩輪對話：第 1 次回覆服務範圍（含新竹），第 2 次客人再問自動靜默並轉真人幹部群組', async () => {
      const lineClient = getLineClient();
      const replySpy = vi.spyOn(lineClient, 'replyMessage').mockResolvedValue({ sentMessages: [] } as any);
      const pushSpy = vi.spyOn(lineClient, 'pushMessage').mockResolvedValue({ sentMessages: [] } as any);
      vi.spyOn(lineClient, 'getProfile').mockResolvedValue({ displayName: '妮' } as any);

      // 第 1 次：請問花蓮有車嗎 ➔ 回覆服務範圍
      await handleLineEvents([makeUserTextEvent('U_cust_ni', '請問花蓮有車嗎')]);
      expect(replySpy).toHaveBeenCalledTimes(1);
      const firstReplyText = (replySpy.mock.calls[0][0].messages[0] as any).text as string;
      expect(firstReplyText).toContain('基隆、雙北、桃園（含桃園機場接送）、新竹');
      expect(firstReplyText).toContain('花蓮');
      expect(pushSpy).not.toHaveBeenCalled();

      // 第 2 次：客人繼續追問「那包車過去可以嗎？」➔ 靜默不回 + 推播幹部群組轉真人
      replySpy.mockClear();
      await handleLineEvents([makeUserTextEvent('U_cust_ni', '那包車過去可以嗎？')]);
      expect(replySpy).not.toHaveBeenCalled();
      expect(pushSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy.mock.calls[0][0].to).toBe('C_TEST_ADMIN_GROUP');
    });

    it('截圖 3 防重複建單：已有司機抵達時客人重貼上下車地址 ➔ 轉達現任司機，不重複建單', async () => {
      const orderId = 'ord-dup-guard-' + Date.now();
      createdOrderIds.push(orderId);
      memoryOrders.set(orderId, {
        id: orderId,
        customer_id: 'U_cust_cheng',
        driver_id: 'D_driver_01',
        service_type: 'city',
        pickup_address: '新北市三重區水漾路二段35號',
        dropoff_address: '台北市內湖區大湖街131巷18弄18號',
        passenger_count: 1,
        status: 'accepted',
        created_at: new Date(),
      });

      const lineClient = getLineClient();
      const replySpy = vi.spyOn(lineClient, 'replyMessage').mockResolvedValue({ sentMessages: [] } as any);
      const pushSpy = vi.spyOn(lineClient, 'pushMessage').mockResolvedValue({ sentMessages: [] } as any);

      const initialCount = memoryOrders.size;
      await handleLineEvents([
        makeUserTextEvent(
          'U_cust_cheng',
          '上車地址：新北市三重區水漾路二段35號。\n下車地址：台北市內湖區大湖街131巷18弄18號。'
        ),
      ]);

      // 不得新建第二張單
      expect(memoryOrders.size).toBe(initialCount);
      // 應轉發給原接單司機
      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'D_driver_01',
        })
      );
      // 回覆乘客已轉達並提供「另外再叫一台車」按鈕
      const replyMsg = replySpy.mock.calls[0][0].messages[0] as any;
      expect(replyMsg.text).toContain('轉達給目前接單的司機');
      expect(replyMsg.quickReply.items[0].action.text).toBe('另外再叫一台車');
    });

    it('截圖 7 催單流程：尋車中打「你幫忙一下囉」不彈選單；第 1 次催單推司機群組，第 2 次催單只推幹部群組', async () => {
      const orderId = 'ord-wait-urge-' + Date.now();
      createdOrderIds.push(orderId);
      memoryOrders.set(orderId, {
        id: orderId,
        customer_id: 'U_cust_wait',
        service_type: 'city',
        pickup_address: '台北市中山區南京東路二段100號',
        dropoff_address: '三重區正義北路',
        passenger_count: 1,
        status: 'dispatching',
        created_at: new Date(Date.now() - 4 * 60000),
      });

      const lineClient = getLineClient();
      const replySpy = vi.spyOn(lineClient, 'replyMessage').mockResolvedValue({ sentMessages: [] } as any);
      const pushSpy = vi.spyOn(lineClient, 'pushMessage').mockResolvedValue({ sentMessages: [] } as any);
      vi.spyOn(lineClient, 'getProfile').mockResolvedValue({ displayName: '等待客人' } as any);

      // 1. 客人催問「你幫忙一下囉」➔ 回報進度與催單按鈕（不彈歡迎選單）
      await handleLineEvents([makeUserTextEvent('U_cust_wait', '你幫忙一下囉')]);
      const waitReply = replySpy.mock.calls[0][0].messages[0] as any;
      expect(waitReply.text).toContain('全力為您尋車中');
      expect(waitReply.quickReply.items.some((i: any) => i.action.text === '催單加急')).toBe(true);

      // 2. 第 1 次按「催單加急」➔ 推播 1 則催單 Flex Message（「🔥 客人急需」+ 接單按鈕）到司機群組
      replySpy.mockClear();
      pushSpy.mockClear();
      await handleLineEvents([makeUserTextEvent('U_cust_wait', '催單加急')]);
      expect(pushSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy.mock.calls[0][0].to).toBe('C_TEST_DRIVER_GROUP');
      const pushedUrgeMsg = pushSpy.mock.calls[0][0].messages[0] as any;
      expect(pushedUrgeMsg.type).toBe('flex');
      expect(pushedUrgeMsg.altText).toContain('🔥 客人急需');
      expect(JSON.stringify(pushedUrgeMsg.contents)).toContain('🔥 客人急需');
      expect(JSON.stringify(pushedUrgeMsg.contents)).toContain('⚡ 立刻接單');

      // 3. 第 2 次按「催單加急」➔ 不再推司機群組，改為只通知幹部群組
      replySpy.mockClear();
      pushSpy.mockClear();
      await handleLineEvents([makeUserTextEvent('U_cust_wait', '催單加急')]);
      expect(pushSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy.mock.calls[0][0].to).toBe('C_TEST_ADMIN_GROUP');
      expect((replySpy.mock.calls[0][0].messages[0] as any).text).toContain('車隊幹部專員');
    });

    it('截圖 4 禮貌確認詞「Ok」保持靜默，不轉發干擾司機亦不彈歡迎選單', async () => {
      const orderId = 'ord-ack-ok-' + Date.now();
      createdOrderIds.push(orderId);
      memoryOrders.set(orderId, {
        id: orderId,
        customer_id: 'U_cust_tsai',
        driver_id: 'D_driver_02',
        service_type: 'city',
        pickup_address: '林森北路147號全家',
        dropoff_address: '新莊區福德二街45號',
        passenger_count: 1,
        status: 'accepted',
        created_at: new Date(),
      });

      const lineClient = getLineClient();
      const replySpy = vi.spyOn(lineClient, 'replyMessage').mockResolvedValue({ sentMessages: [] } as any);
      const pushSpy = vi.spyOn(lineClient, 'pushMessage').mockResolvedValue({ sentMessages: [] } as any);

      await handleLineEvents([makeUserTextEvent('U_cust_tsai', 'Ok')]);
      expect(replySpy).not.toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
    });
  });
});
