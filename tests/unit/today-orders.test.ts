import { describe, it, expect, beforeEach } from 'vitest';
import { memoryOrders, getTodayOrders, getTaipeiDateKey } from '../../src/db/queries/orders.js';
import { createTodayOrdersFlexMessage } from '../../src/services/daily-reporter.js';
import { canRunAdminCommandInGroup } from '../../src/services/group-whitelist.js';
import { env } from '../../src/config/env.js';

describe('管理員「當日訂單」查詢與 Flex Message 產生', () => {
  beforeEach(() => {
    memoryOrders.clear();
  });

  it('應依台北時區篩選今日建立之訂單及預約時間落在今日的訂單', async () => {
    const now = new Date('2026-12-30T12:30:00.000Z'); // 台北時間 2026-12-30 20:30
    expect(getTaipeiDateKey(now)).toBe('2026-12-30');

    // 今日即時單
    memoryOrders.set('ord-today-1', {
      id: 'ord-today-1',
      customer_id: 'U_c1',
      service_type: 'city',
      pickup_address: '台北101',
      dropoff_address: '台北車站',
      passenger_count: 1,
      status: 'pending',
      fare: 250,
      created_at: new Date('2026-12-30T10:00:00.000Z'),
    });

    // 昨日建單但預約時間在今日的預約單
    memoryOrders.set('ord-res-today', {
      id: 'ord-res-today',
      customer_id: 'U_c2',
      service_type: 'airport',
      pickup_address: '台北晶華酒店',
      dropoff_address: '桃園機場第二航廈',
      passenger_count: 2,
      status: 'accepted',
      driver_id: 'D_test_1',
      fare: 1200,
      scheduled_time: new Date('2026-12-30T14:00:00.000Z'),
      note: '預約時間: 2026/12/30 22:00',
      created_at: new Date('2026-12-29T06:00:00.000Z'),
    });

    // 昨日即時單（不應出現在今日）
    memoryOrders.set('ord-yesterday', {
      id: 'ord-yesterday',
      customer_id: 'U_c3',
      service_type: 'city',
      pickup_address: '板橋車站',
      dropoff_address: '淡水老街',
      passenger_count: 1,
      status: 'done',
      fare: 600,
      created_at: new Date('2026-12-29T08:00:00.000Z'),
    });

    const list = await getTodayOrders(now);
    expect(list.map((o) => o.id)).toEqual(['ord-today-1', 'ord-res-today']);

    const flex = createTodayOrdersFlexMessage(list, now);
    expect(flex.type).toBe('flex');
    expect(flex.altText).toContain('共 2 筆');
    expect(flex.contents.type).toBe('bubble');
  });

  it('當日訂單超過 8 筆時應自動切分為 Carousel 多頁卡片，且 0 筆時顯示空狀態', () => {
    const now = new Date('2026-12-30T12:30:00.000Z');
    const emptyFlex = createTodayOrdersFlexMessage([], now);
    expect(emptyFlex.altText).toContain('共 0 筆');

    const manyOrders = Array.from({ length: 12 }, (_, idx) => ({
      id: `ord-many-${idx + 1}`,
      customer_id: `U_c${idx}`,
      service_type: 'city' as const,
      pickup_address: `上車地點 ${idx + 1}`,
      dropoff_address: `下車地點 ${idx + 1}`,
      passenger_count: 1,
      status: idx % 2 === 0 ? ('done' as const) : ('pending' as const),
      fare: 200,
      created_at: new Date('2026-12-30T10:00:00.000Z'),
    }));

    const multiFlex = createTodayOrdersFlexMessage(manyOrders, now);
    expect(multiFlex.contents.type).toBe('carousel');
    if (multiFlex.contents.type === 'carousel') {
      expect(multiFlex.contents.contents).toHaveLength(2);
    }
  });

  it('權限檢查：未設獨立幹部群時預設測試群可使用；設定 ADMIN_USER_IDS 時僅限名單內管理員', () => {
    const origAdminGroup = env.ADMIN_GROUP_ID;
    const origAdminUsers = env.ADMIN_USER_IDS;

    try {
      env.ADMIN_GROUP_ID = '';
      env.ADMIN_USER_IDS = '';
      expect(canRunAdminCommandInGroup(env.DRIVER_GROUP_ID, 'U_any')).toBe(true);

      env.ADMIN_USER_IDS = 'U_admin_boss,U_admin_2';
      expect(canRunAdminCommandInGroup(env.DRIVER_GROUP_ID, 'U_admin_boss')).toBe(true);
      expect(canRunAdminCommandInGroup(env.DRIVER_GROUP_ID, 'U_normal_driver')).toBe(false);

      env.ADMIN_GROUP_ID = 'C_dedicated_admin_group';
      env.ADMIN_USER_IDS = '';
      expect(canRunAdminCommandInGroup('C_dedicated_admin_group', 'U_any_admin')).toBe(true);
      expect(canRunAdminCommandInGroup(env.DRIVER_GROUP_ID, 'U_normal_driver')).toBe(false);
    } finally {
      env.ADMIN_GROUP_ID = origAdminGroup;
      env.ADMIN_USER_IDS = origAdminUsers;
    }
  });
});
