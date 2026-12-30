import { query } from '../db/index.js';
import { memoryOrders, Order } from '../db/queries/orders.js';
import { env } from '../config/env.js';
import { getLineClient } from './line-client.js';
import { createGroupDispatchOrderFlexMessage, createGroupOrderCancelledFlexMessage } from './flex-messages.js';
import { parseCustomerOrderMessage } from './order-parser.js';
import { classifyCancelIntent, recordOrderUrge, clearOrderUrge } from './customer-intent.js';

export const MOCK_ORDER_TAG = '[MOCK_SIMULATION_TEST]';
export const LEGACY_MOCK_TAG = '[MOCK_SIMULATION_20261112]';

export interface MockOrderDefinition {
  id: string;
  customer_id: string;
  service_type: 'city' | 'airport' | 'charter';
  pickup_address: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_address: string | null;
  dropoff_lat?: number;
  dropoff_lng?: number;
  passenger_count: number;
  distance_km: number | null;
  fare: number | null;
  scheduled_time: Date | null;
  note: string;
}

/**
 * 5 筆測試用模擬訂單（涵蓋範圍：基隆 ↔ 新北 ↔ 台北 ↔ 桃園）
 * - 2 筆即時單
 * - 1 筆一般預約單
 * - 2 筆機場預約單（含送機 / 接機、航班、行李件數與尺寸備註）
 */
export const MOCK_ORDERS_DATA: MockOrderDefinition[] = [
  // 1. 即時單：基隆廟口夜市 ➔ 下車地點未填（測試未填下車與無預估金額狀態）
  {
    id: 'mock-test-01',
    customer_id: 'mock_cust_01',
    service_type: 'city',
    pickup_address: '基隆廟口夜市 (基隆市仁愛區仁三路20號)',
    pickup_lat: 25.1282,
    pickup_lng: 121.7436,
    dropoff_address: null,
    passenger_count: 1,
    distance_km: null,
    fare: null,
    scheduled_time: null,
    note: `⚡ 即時 · 夜市入口處招手等候 · 無大行李 ${MOCK_ORDER_TAG}`,
  },
  // 2. 即時單：純地址 ➔ 區域名稱（無括號細地址，測試直接粗體呈現）
  {
    id: 'mock-test-02',
    customer_id: 'mock_cust_02',
    service_type: 'city',
    pickup_address: '台北市敬業三路11號',
    pickup_lat: 25.0830,
    pickup_lng: 121.5563,
    dropoff_address: '士林',
    dropoff_lat: 25.0928,
    dropoff_lng: 121.5250,
    passenger_count: 2,
    distance_km: 6.5,
    fare: 260,
    scheduled_time: null,
    note: `⚡ 即時 · 路邊等候 · 全車禁菸 ${MOCK_ORDER_TAG}`,
  },
  // 3. 一般預約單：新北汐止遠雄廣場 ➔ 基隆長庚紀念醫院
  {
    id: 'mock-test-03',
    customer_id: 'mock_cust_03',
    service_type: 'city',
    pickup_address: '汐止遠雄廣場 (新北市汐止區新台五路一段99號)',
    pickup_lat: 25.0616,
    pickup_lng: 121.6476,
    dropoff_address: '基隆長庚紀念醫院',
    dropoff_lat: 25.1211,
    dropoff_lng: 121.7186,
    passenger_count: 2,
    distance_km: 11.8,
    fare: 410,
    scheduled_time: new Date('2026-12-20T15:30:00+08:00'),
    note: `📅 預約: 2026/12/20 15:30 · 陪同長輩就醫 · 請停一樓大門 ${MOCK_ORDER_TAG}`,
  },
  // 4. 機場預約單 (送機)：台北晶華酒店 ➔ 桃園國際機場 第二航廈（含行李件數）
  {
    id: 'mock-test-04',
    customer_id: 'mock_cust_04',
    service_type: 'airport',
    pickup_address: '台北晶華酒店 (台北市中山區中山北路二段39巷3號)',
    pickup_lat: 25.0537,
    pickup_lng: 121.5245,
    dropoff_address: '桃園國際機場 第二航廈 (桃園市大園區航站南路9號出境大廳)',
    dropoff_lat: 25.0797,
    dropoff_lng: 121.2342,
    passenger_count: 3,
    distance_km: 41.5,
    fare: 1200,
    scheduled_time: new Date('2026-12-20T18:00:00+08:00'),
    note: `✈️ 機場預約(送機) · 📅 預約: 2026/12/20 18:00 · 🧳 行李: 3件 (2件29吋+1件20吋登機箱) · 請協助搬運 ${MOCK_ORDER_TAG}`,
  },
  // 5. 機場預約單 (接機)：桃園國際機場 第一航廈 ➔ 桃園中壢火車站（含航班與行李件數）
  {
    id: 'mock-test-05',
    customer_id: 'mock_cust_05',
    service_type: 'airport',
    pickup_address: '桃園國際機場 第一航廈 (桃園市大園區航站南路15號入境接機區)',
    pickup_lat: 25.0815,
    pickup_lng: 121.2386,
    dropoff_address: '中壢火車站 (桃園市中壢區中和路139號前站)',
    dropoff_lat: 24.9537,
    dropoff_lng: 121.2257,
    passenger_count: 2,
    distance_km: 19.2,
    fare: 750,
    scheduled_time: new Date('2026-12-20T21:30:00+08:00'),
    note: `✈️ 機場預約(接機) · 航班: BR197 · 📅 預約: 2026/12/20 21:30 · 🧳 行李: 4件 (2件28吋+2件手提行李) ${MOCK_ORDER_TAG}`,
  },
];

/**
 * 測試模擬單目前不自動過期，待手動清理
 */
export function isMockOrderExpired(): boolean {
  return false;
}

/**
 * 初始化並注入 5 筆測試用模擬訂單至 DB 與記憶體
 */
export async function seedMockOrders(): Promise<void> {
  console.log('[Mock Manager] 正在注入 5 筆測試模擬訂單 (2 即時 / 1 一般預約 / 2 機場預約，範圍基隆至桃園)...');

  // 先清除記憶體中舊的模擬單
  for (const [id, ord] of memoryOrders.entries()) {
    if (
      ord.note?.includes(MOCK_ORDER_TAG) ||
      ord.note?.includes(LEGACY_MOCK_TAG) ||
      id.startsWith('mock-261112-') ||
      id.startsWith('mock-test-')
    ) {
      memoryOrders.delete(id);
    }
  }

  const nowMs = Date.now();
  const buildFreshSeedOrders = (): MockOrderDefinition[] => {
    const t3 = new Date(nowMs + 4 * 60 * 60 * 1000);
    t3.setMinutes(30, 0, 0);
    const t4 = new Date(nowMs + 7 * 60 * 60 * 1000);
    t4.setMinutes(0, 0, 0);
    const t5 = new Date(nowMs + 10 * 60 * 60 * 1000);
    t5.setMinutes(30, 0, 0);

    const timeMap: Record<string, Date> = {
      'mock-test-03': t3,
      'mock-test-04': t4,
      'mock-test-05': t5,
    };

    return MOCK_ORDERS_DATA.map((ord) => {
      const freshTime = timeMap[ord.id];
      if (!freshTime) return ord;
      const freshStr = formatTaipeiDateTime(freshTime);
      return {
        ...ord,
        scheduled_time: freshTime,
        note: ord.note.replace(/\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}/, freshStr),
      };
    });
  };

  const freshSeedOrders = buildFreshSeedOrders();

  // 1. 同步寫入記憶體快取 (確保即便無 DB 也能在網頁端正常運作)
  for (const ord of freshSeedOrders) {
    const memoryObj: Order = {
      id: ord.id,
      customer_id: ord.customer_id,
      service_type: ord.service_type,
      pickup_address: ord.pickup_address,
      pickup_lat: ord.pickup_lat,
      pickup_lng: ord.pickup_lng,
      dropoff_address: ord.dropoff_address || undefined,
      dropoff_lat: ord.dropoff_lat,
      dropoff_lng: ord.dropoff_lng,
      passenger_count: ord.passenger_count,
      distance_km: ord.distance_km || undefined,
      fare: ord.fare || undefined,
      scheduled_time: ord.scheduled_time,
      note: ord.note,
      status: 'dispatching',
      created_at: new Date(),
    };
    memoryOrders.set(ord.id, memoryObj);
  }

  // 2. 若有 DATABASE_URL，寫入 PostgreSQL 資料庫
  if (env.DATABASE_URL) {
    try {
      await query(
        "DELETE FROM orders WHERE note LIKE '%[MOCK_SIMULATION_20261112]%' OR note LIKE '%[MOCK_SIMULATION_TEST]%' OR id LIKE 'mock-261112-%' OR id LIKE 'mock-test-%';"
      );

      for (const ord of freshSeedOrders) {
        const sql = `
          INSERT INTO orders (
            id,
            customer_id,
            service_type,
            pickup_address,
            pickup_geog,
            dropoff_address,
            dropoff_geog,
            passenger_count,
            distance_km,
            fare,
            scheduled_time,
            note,
            status,
            created_at
          ) VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7,
            CASE WHEN $8::float IS NOT NULL AND $9::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography ELSE NULL END,
            $10, $11, $12, $13, $14,
            'dispatching',
            NOW()
          );
        `;
        const values = [
          ord.id,
          ord.customer_id,
          ord.service_type,
          ord.pickup_address,
          ord.pickup_lng,
          ord.pickup_lat,
          ord.dropoff_address,
          ord.dropoff_lng ?? null,
          ord.dropoff_lat ?? null,
          ord.passenger_count,
          ord.distance_km,
          ord.fare,
          ord.scheduled_time,
          ord.note,
        ];
        await query(sql, values);
      }
      console.log('[Mock Manager] ✅ 5 筆測試模擬訂單已成功寫入 PostgreSQL！');
    } catch (e: any) {
      console.warn('[Mock Manager] 寫入 PostgreSQL 失敗，使用記憶體備援模式:', e.message);
    }
  }

  console.log('[Mock Manager] ✅ 5 筆測試模擬訂單載入完成！');
}

/**
 * 清除所有模擬訂單 (手動觸發)
 */
export async function purgeMockOrders(force: boolean = true): Promise<number> {
  if (!force && !isMockOrderExpired()) {
    return 0;
  }

  let count = 0;
  // 1. 清理記憶體
  for (const [id, ord] of memoryOrders.entries()) {
    if (
      ord.note?.includes(MOCK_ORDER_TAG) ||
      ord.note?.includes(LEGACY_MOCK_TAG) ||
      id.startsWith('mock-261112-') ||
      id.startsWith('mock-test-') ||
      id.startsWith('mock-instant-') ||
      id.startsWith('mock-mix-')
    ) {
      memoryOrders.delete(id);
      count++;
    }
  }

  // 2. 清理 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      const res = await query(
        "DELETE FROM orders WHERE note LIKE '%[MOCK_SIMULATION_20261112]%' OR note LIKE '%[MOCK_SIMULATION_TEST]%' OR id LIKE 'mock-261112-%' OR id LIKE 'mock-test-%' OR id LIKE 'mock-instant-%' OR id LIKE 'mock-mix-%' RETURNING id;"
      );
      if (res.rowCount) count = Math.max(count, res.rowCount);
    } catch (e: any) {
      console.warn('[Mock Manager] 清理 DB 模擬訂單失敗:', e.message);
    }
  }

  console.log(`[Mock Manager] 🧹 已成功清理 ${count} 筆模擬訂單！`);
  return count;
}

/**
 * 模擬 3 筆全新即時單（寫入 DB + 記憶體，並立即推送 LINE 司機群組 Flex Message）
 */
export async function simulateThreeInstantOrders(pushToLine: boolean = true): Promise<{
  orders: Array<{ id: string; pickup: string; dropoff: string | null; fare: number | null }>;
  pushedToLine: boolean;
}> {
  const suffix = Date.now().toString().slice(-4);
  const instantDefs: Array<MockOrderDefinition & { cleanNote?: string }> = [
    {
      id: `mock-instant-${suffix}-1`,
      customer_id: 'mock_instant_cust_1',
      service_type: 'city',
      pickup_address: '台北101 (台北市信義區信義路五段7號大門)',
      pickup_lat: 25.0339,
      pickup_lng: 121.5644,
      dropoff_address: '台北車站 (台北市中正區北平西路3號東三門)',
      dropoff_lat: 25.0478,
      dropoff_lng: 121.5170,
      passenger_count: 2,
      distance_km: 6.2,
      fare: 250,
      scheduled_time: null,
      note: `⚡ 即時 · 大門車道口招手等候 ${MOCK_ORDER_TAG}`,
      cleanNote: '大門車道口招手等候',
    },
    {
      id: `mock-instant-${suffix}-2`,
      customer_id: 'mock_instant_cust_2',
      service_type: 'city',
      pickup_address: '板橋區文化路一段188號',
      pickup_lat: 25.0155,
      pickup_lng: 121.4648,
      dropoff_address: '西門町',
      dropoff_lat: 25.0422,
      dropoff_lng: 121.5080,
      passenger_count: 3,
      distance_km: 7.4,
      fare: 280,
      scheduled_time: null,
      note: `⚡ 即時 · 全車禁菸 ${MOCK_ORDER_TAG}`,
      cleanNote: '全車禁菸',
    },
    {
      id: `mock-instant-${suffix}-3`,
      customer_id: 'mock_instant_cust_3',
      service_type: 'city',
      pickup_address: '內湖高中 (台北市內湖區文德路218號校門口)',
      pickup_lat: 25.0833,
      pickup_lng: 121.5901,
      dropoff_address: null,
      passenger_count: 1,
      distance_km: null,
      fare: null,
      scheduled_time: null,
      note: `⚡ 即時 · 門口等候中，上車再告知目的地 ${MOCK_ORDER_TAG}`,
      cleanNote: '門口等候中，上車再告知目的地',
    },
  ];

  // 1. 寫入記憶體
  for (const ord of instantDefs) {
    memoryOrders.set(ord.id, {
      id: ord.id,
      customer_id: ord.customer_id,
      service_type: ord.service_type,
      pickup_address: ord.pickup_address,
      pickup_lat: ord.pickup_lat,
      pickup_lng: ord.pickup_lng,
      dropoff_address: ord.dropoff_address || undefined,
      dropoff_lat: ord.dropoff_lat,
      dropoff_lng: ord.dropoff_lng,
      passenger_count: ord.passenger_count,
      distance_km: ord.distance_km || undefined,
      fare: ord.fare || undefined,
      scheduled_time: null,
      note: ord.note,
      status: 'dispatching',
      created_at: new Date(),
    });
  }

  // 2. 寫入 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      for (const ord of instantDefs) {
        const sql = `
          INSERT INTO orders (
            id, customer_id, service_type, pickup_address, pickup_geog,
            dropoff_address, dropoff_geog, passenger_count, distance_km, fare,
            scheduled_time, note, status, created_at
          ) VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7,
            CASE WHEN $8::float IS NOT NULL AND $9::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography ELSE NULL END,
            $10, $11, $12, NULL, $13, 'dispatching', NOW()
          );
        `;
        await query(sql, [
          ord.id,
          ord.customer_id,
          ord.service_type,
          ord.pickup_address,
          ord.pickup_lng,
          ord.pickup_lat,
          ord.dropoff_address,
          ord.dropoff_lng ?? null,
          ord.dropoff_lat ?? null,
          ord.passenger_count,
          ord.distance_km,
          ord.fare,
          ord.note,
        ]);
      }
    } catch (e: any) {
      console.warn('[Mock Manager] 寫入 3 筆模擬即時單至 DB 失敗:', e.message);
    }
  }

  // 3. 推播 3 張即時單 Flex Message 至 LINE 司機群組
  let pushedToLine = false;
  if (pushToLine) {
    const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
    if (targetGroupId) {
      try {
        const lineClient = getLineClient();
        const flexMessages = instantDefs.map((ord) => {
          const bidUrl = env.LIFF_ID
            ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${ord.id}`
            : `https://flow-taxi-production.up.railway.app/driver/bid?orderId=${ord.id}`;
          return createGroupDispatchOrderFlexMessage({
            orderId: ord.id,
            pickupAddress: ord.pickup_address,
            dropoffAddress: ord.dropoff_address,
            passengerCount: ord.passenger_count,
            isReservation: false,
            serviceType: ord.service_type,
            note: ord.cleanNote,
            estimatedFare: ord.fare,
            distanceKm: ord.distance_km ?? undefined,
            bidUrl,
          });
        });
        await lineClient.pushMessage({
          to: targetGroupId,
          messages: flexMessages,
        });
        pushedToLine = true;
        console.log('[Mock Manager] ✅ 已將 3 筆模擬即時單推送至 LINE 司機群組！');
      } catch (e: any) {
        console.warn('[Mock Manager] 推送 3 筆模擬即時單至 LINE 失敗:', e.message);
      }
    }
  }

  return {
    orders: instantDefs.map((o) => ({
      id: o.id,
      pickup: o.pickup_address,
      dropoff: o.dropoff_address,
      fare: o.fare,
    })),
    pushedToLine,
  };
}

function formatTaipeiDateTime(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('year')}/${get('month')}/${get('day')} ${get('hour')}:${get('minute')}`;
}

/**
 * 模擬 3 筆綜合測試單：1 即時單 + 1 一般預約單 + 1 機場預約單（寫入 DB + 記憶體，並推送至 LINE 司機群組）
 */
export async function simulateTestMixOrders(pushToLine: boolean = true): Promise<{
  orders: Array<{
    id: string;
    category: 'instant' | 'reservation' | 'airport';
    pickup: string;
    dropoff: string | null;
    scheduledTimeText: string | null;
    fare: number | null;
  }>;
  pushedToLine: boolean;
}> {
  const suffix = Date.now().toString().slice(-4);
  const now = Date.now();
  const reserveDate = new Date(now + 3 * 60 * 60 * 1000);
  reserveDate.setMinutes(0, 0, 0);
  const airportDate = new Date(now + 6 * 60 * 60 * 1000);
  airportDate.setMinutes(30, 0, 0);

  const reserveTimeStr = formatTaipeiDateTime(reserveDate);
  const airportTimeStr = formatTaipeiDateTime(airportDate);

  const mixDefs: Array<
    MockOrderDefinition & {
      category: 'instant' | 'reservation' | 'airport';
      cleanNote?: string;
      scheduledTimeText?: string;
      airportTransferType?: string;
      flightNumber?: string;
      luggage?: string;
    }
  > = [
    {
      id: `mock-mix-${suffix}-instant`,
      category: 'instant',
      customer_id: 'mock_mix_cust_instant',
      service_type: 'city',
      pickup_address: '台北101 (台北市信義區信義路五段7號松智路大門)',
      pickup_lat: 25.0339,
      pickup_lng: 121.5644,
      dropoff_address: '台北車站 (台北市中正區北平西路3號東三門)',
      dropoff_lat: 25.0478,
      dropoff_lng: 121.5170,
      passenger_count: 2,
      distance_km: 6.1,
      fare: 250,
      scheduled_time: null,
      note: `⚡ 即時 · 大門車道口招手等候 ${MOCK_ORDER_TAG}`,
      cleanNote: '大門車道口招手等候',
    },
    {
      id: `mock-mix-${suffix}-reserve`,
      category: 'reservation',
      customer_id: 'mock_mix_cust_reserve',
      service_type: 'city',
      pickup_address: '板橋大遠百 (新北市板橋區新站路28號大門)',
      pickup_lat: 25.0135,
      pickup_lng: 121.4665,
      dropoff_address: '內湖科技園區 (台北市內湖區瑞光路513巷22弄)',
      dropoff_lat: 25.0797,
      dropoff_lng: 121.5753,
      passenger_count: 2,
      distance_km: 15.8,
      fare: 490,
      scheduled_time: reserveDate,
      scheduledTimeText: reserveTimeStr,
      note: `📅 預約: ${reserveTimeStr} · 商務會議請準時抵達 ${MOCK_ORDER_TAG}`,
      cleanNote: '商務會議請準時抵達',
    },
    {
      id: `mock-mix-${suffix}-airport`,
      category: 'airport',
      customer_id: 'mock_mix_cust_airport',
      service_type: 'airport',
      pickup_address: '台北晶華酒店 (台北市中山區中山北路二段39巷3號)',
      pickup_lat: 25.0537,
      pickup_lng: 121.5245,
      dropoff_address: '桃園國際機場 第二航廈 (桃園市大園區航站南路9號出境大廳)',
      dropoff_lat: 25.0797,
      dropoff_lng: 121.2342,
      passenger_count: 3,
      distance_km: 41.5,
      fare: 1200,
      scheduled_time: airportDate,
      scheduledTimeText: airportTimeStr,
      airportTransferType: '送機',
      flightNumber: 'BR871',
      luggage: '3件 (2件28吋+1件20吋登機箱)',
      note: `✈️ 機場預約(送機) · 📅 預約: ${airportTimeStr} · ✈️ 航班: BR871 · 🧳 行李: 3件 (2件28吋+1件20吋登機箱) · 請協助搬運行李 ${MOCK_ORDER_TAG}`,
      cleanNote: '請協助搬運行李',
    },
  ];

  // 1. 寫入記憶體
  for (const ord of mixDefs) {
    memoryOrders.set(ord.id, {
      id: ord.id,
      customer_id: ord.customer_id,
      service_type: ord.service_type,
      pickup_address: ord.pickup_address,
      pickup_lat: ord.pickup_lat,
      pickup_lng: ord.pickup_lng,
      dropoff_address: ord.dropoff_address || undefined,
      dropoff_lat: ord.dropoff_lat,
      dropoff_lng: ord.dropoff_lng,
      passenger_count: ord.passenger_count,
      distance_km: ord.distance_km || undefined,
      fare: ord.fare || undefined,
      scheduled_time: ord.scheduled_time,
      note: ord.note,
      status: 'dispatching',
      created_at: new Date(),
    });
  }

  // 2. 寫入 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      for (const ord of mixDefs) {
        const sql = `
          INSERT INTO orders (
            id, customer_id, service_type, pickup_address, pickup_geog,
            dropoff_address, dropoff_geog, passenger_count, distance_km, fare,
            scheduled_time, note, status, created_at
          ) VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7,
            CASE WHEN $8::float IS NOT NULL AND $9::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography ELSE NULL END,
            $10, $11, $12, $13, $14, 'dispatching', NOW()
          );
        `;
        await query(sql, [
          ord.id,
          ord.customer_id,
          ord.service_type,
          ord.pickup_address,
          ord.pickup_lng,
          ord.pickup_lat,
          ord.dropoff_address,
          ord.dropoff_lng ?? null,
          ord.dropoff_lat ?? null,
          ord.passenger_count,
          ord.distance_km,
          ord.fare,
          ord.scheduled_time,
          ord.note,
        ]);
      }
    } catch (e: any) {
      console.warn('[Mock Manager] 寫入 3 筆綜合測試單至 DB 失敗:', e.message);
    }
  }

  // 3. 推播 3 張 Flex Message 至 LINE 司機群組
  let pushedToLine = false;
  if (pushToLine) {
    const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
    if (targetGroupId) {
      try {
        const lineClient = getLineClient();
        const flexMessages = mixDefs.map((ord) => {
          const bidUrl = env.LIFF_ID
            ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${ord.id}`
            : `https://flow-taxi-production.up.railway.app/driver/bid?orderId=${ord.id}`;
          return createGroupDispatchOrderFlexMessage({
            orderId: ord.id,
            pickupAddress: ord.pickup_address,
            dropoffAddress: ord.dropoff_address,
            passengerCount: ord.passenger_count,
            scheduledTimeText: ord.scheduledTimeText,
            isReservation: ord.category !== 'instant',
            serviceType: ord.service_type,
            airportTransferType: ord.airportTransferType,
            flightNumber: ord.flightNumber,
            luggage: ord.luggage,
            note: ord.cleanNote,
            estimatedFare: ord.fare,
            distanceKm: ord.distance_km ?? undefined,
            bidUrl,
          });
        });
        await lineClient.pushMessage({
          to: targetGroupId,
          messages: flexMessages,
        });
        pushedToLine = true;
        console.log('[Mock Manager] ✅ 已將 3 筆綜合測試單（即時+預約+機場預約）推送至 LINE 司機群組！');
      } catch (e: any) {
        console.warn('[Mock Manager] 推送 3 筆綜合測試單至 LINE 失敗:', e.message);
      }
    }
  }

  return {
    orders: mixDefs.map((o) => ({
      id: o.id,
      category: o.category,
      pickup: o.pickup_address,
      dropoff: o.dropoff_address,
      scheduledTimeText: o.scheduledTimeText || null,
      fare: o.fare,
    })),
    pushedToLine,
  };
}

/**
 * 模擬 3 筆預約測試單（2 筆一般預約單 + 1 筆機場預約單，動態設定未來時間，寫入 DB + 記憶體並推送至 LINE 司機群組）
 */
export async function simulateThreeReservationOrders(pushToLine: boolean = true): Promise<{
  orders: Array<{
    id: string;
    category: 'reservation' | 'airport';
    pickup: string;
    dropoff: string | null;
    scheduledTimeText: string;
    fare: number | null;
  }>;
  pushedToLine: boolean;
}> {
  const suffix = Date.now().toString().slice(-4);
  const now = Date.now();

  const resDate1 = new Date(now + 2 * 60 * 60 * 1000);
  resDate1.setMinutes(30, 0, 0);
  const resDate2 = new Date(now + 4 * 60 * 60 * 1000);
  resDate2.setMinutes(0, 0, 0);
  const resDate3 = new Date(now + 6 * 60 * 60 * 1000);
  resDate3.setMinutes(30, 0, 0);

  const timeStr1 = formatTaipeiDateTime(resDate1);
  const timeStr2 = formatTaipeiDateTime(resDate2);
  const timeStr3 = formatTaipeiDateTime(resDate3);

  const resDefs: Array<
    MockOrderDefinition & {
      category: 'reservation' | 'airport';
      cleanNote?: string;
      scheduledTimeText: string;
      airportTransferType?: string;
      flightNumber?: string;
      luggage?: string;
    }
  > = [
    {
      id: `mock-res-${suffix}-1`,
      category: 'reservation',
      customer_id: 'mock_res_cust_1',
      service_type: 'city',
      pickup_address: '板橋大遠百 (新北市板橋區新站路28號大門)',
      pickup_lat: 25.0135,
      pickup_lng: 121.4665,
      dropoff_address: '內湖科技園區 (台北市內湖區瑞光路513巷22弄)',
      dropoff_lat: 25.0797,
      dropoff_lng: 121.5753,
      passenger_count: 2,
      distance_km: 15.8,
      fare: 490,
      scheduled_time: resDate1,
      scheduledTimeText: timeStr1,
      note: `📅 預約: ${timeStr1} · 商務會議請準時抵達 ${MOCK_ORDER_TAG}`,
      cleanNote: '商務會議請準時抵達',
    },
    {
      id: `mock-res-${suffix}-2`,
      category: 'reservation',
      customer_id: 'mock_res_cust_2',
      service_type: 'city',
      pickup_address: '汐止遠雄廣場 (新北市汐止區新台五路一段99號)',
      pickup_lat: 25.0616,
      pickup_lng: 121.6476,
      dropoff_address: '基隆長庚紀念醫院 (基隆市安樂區麥金路222號)',
      dropoff_lat: 25.1211,
      dropoff_lng: 121.7186,
      passenger_count: 2,
      distance_km: 11.8,
      fare: 410,
      scheduled_time: resDate2,
      scheduledTimeText: timeStr2,
      note: `📅 預約: ${timeStr2} · 陪同長輩就醫，請停一樓大門 ${MOCK_ORDER_TAG}`,
      cleanNote: '陪同長輩就醫，請停一樓大門',
    },
    {
      id: `mock-res-${suffix}-3`,
      category: 'airport',
      customer_id: 'mock_res_cust_3',
      service_type: 'airport',
      pickup_address: '台北晶華酒店 (台北市中山區中山北路二段39巷3號)',
      pickup_lat: 25.0537,
      pickup_lng: 121.5245,
      dropoff_address: '桃園國際機場 第二航廈 (桃園市大園區航站南路9號出境大廳)',
      dropoff_lat: 25.0797,
      dropoff_lng: 121.2342,
      passenger_count: 3,
      distance_km: 41.5,
      fare: 1200,
      scheduled_time: resDate3,
      scheduledTimeText: timeStr3,
      airportTransferType: '送機',
      flightNumber: 'BR871',
      luggage: '3件 (2件28吋+1件20吋登機箱)',
      note: `✈️ 機場預約(送機) · 📅 預約: ${timeStr3} · ✈️ 航班: BR871 · 🧳 行李: 3件 (2件28吋+1件20吋登機箱) · 請協助搬運行李 ${MOCK_ORDER_TAG}`,
      cleanNote: '請協助搬運行李',
    },
  ];

  // 1. 寫入記憶體
  for (const ord of resDefs) {
    memoryOrders.set(ord.id, {
      id: ord.id,
      customer_id: ord.customer_id,
      service_type: ord.service_type,
      pickup_address: ord.pickup_address,
      pickup_lat: ord.pickup_lat,
      pickup_lng: ord.pickup_lng,
      dropoff_address: ord.dropoff_address || undefined,
      dropoff_lat: ord.dropoff_lat,
      dropoff_lng: ord.dropoff_lng,
      passenger_count: ord.passenger_count,
      distance_km: ord.distance_km || undefined,
      fare: ord.fare || undefined,
      scheduled_time: ord.scheduled_time,
      note: ord.note,
      status: 'dispatching',
      created_at: new Date(),
    });
  }

  // 2. 寫入 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      for (const ord of resDefs) {
        const sql = `
          INSERT INTO orders (
            id, customer_id, service_type, pickup_address, pickup_geog,
            dropoff_address, dropoff_geog, passenger_count, distance_km, fare,
            scheduled_time, note, status, created_at
          ) VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7,
            CASE WHEN $8::float IS NOT NULL AND $9::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography ELSE NULL END,
            $10, $11, $12, $13, $14, 'dispatching', NOW()
          );
        `;
        await query(sql, [
          ord.id,
          ord.customer_id,
          ord.service_type,
          ord.pickup_address,
          ord.pickup_lng,
          ord.pickup_lat,
          ord.dropoff_address,
          ord.dropoff_lng ?? null,
          ord.dropoff_lat ?? null,
          ord.passenger_count,
          ord.distance_km,
          ord.fare,
          ord.scheduled_time,
          ord.note,
        ]);
      }
    } catch (e: any) {
      console.warn('[Mock Manager] 寫入 3 筆模擬預約單至 DB 失敗:', e.message);
    }
  }

  // 3. 推播 3 張預約單 Flex Message 至 LINE 司機群組
  let pushedToLine = false;
  if (pushToLine) {
    const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
    if (targetGroupId) {
      try {
        const lineClient = getLineClient();
        const flexMessages = resDefs.map((ord) => {
          const bidUrl = env.LIFF_ID
            ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${ord.id}`
            : `https://flow-taxi-production.up.railway.app/driver/bid?orderId=${ord.id}`;
          return createGroupDispatchOrderFlexMessage({
            orderId: ord.id,
            pickupAddress: ord.pickup_address,
            dropoffAddress: ord.dropoff_address,
            passengerCount: ord.passenger_count,
            scheduledTimeText: ord.scheduledTimeText,
            isReservation: true,
            serviceType: ord.service_type,
            airportTransferType: ord.airportTransferType,
            flightNumber: ord.flightNumber,
            luggage: ord.luggage,
            note: ord.cleanNote,
            estimatedFare: ord.fare,
            distanceKm: ord.distance_km ?? undefined,
            bidUrl,
          });
        });
        await lineClient.pushMessage({
          to: targetGroupId,
          messages: flexMessages,
        });
        pushedToLine = true;
        console.log('[Mock Manager] ✅ 已將 3 筆模擬預約單推送至 LINE 司機群組！');
      } catch (e: any) {
        console.warn('[Mock Manager] 推送 3 筆模擬預約單至 LINE 失敗:', e.message);
      }
    }
  }

  return {
    orders: resDefs.map((o) => ({
      id: o.id,
      category: o.category,
      pickup: o.pickup_address,
      dropoff: o.dropoff_address,
      scheduledTimeText: o.scheduledTimeText,
      fare: o.fare,
    })),
    pushedToLine,
  };
}

/**
 * 模擬 2 筆即時測試單：
 * - 第 1 張：標準即時單，保留給管理者／司機親自測試接單
 * - 第 2 張：依真實客人截圖情境（截圖 1 廖東星換行格式＋「不要改裝車」備註），
 *           推送後依序自動演練「20 秒後催單加急（截圖 7）」與「45 秒後單字『消』取消（截圖 1）」
 */
export async function simulateInstantTestPair(options?: {
  pushToLine?: boolean;
  runCustomerScenario?: boolean;
}): Promise<{
  orders: Array<{
    id: string;
    role: 'self_test' | 'customer_scenario';
    pickup: string;
    dropoff: string | null;
    note: string | null;
    fare: number | null;
    scenarioTimeline?: string[];
  }>;
  pushedToLine: boolean;
}> {
  const pushToLine = options?.pushToLine !== false;
  const runCustomerScenario = options?.runCustomerScenario !== false;
  const suffix = Date.now().toString().slice(-4);

  // 第 2 張直接使用截圖 1 真實客人原文透過新版 order-parser 解析
  const realCustomerRawText = `給我一台車
上車地點
板橋民生路三段323號
下車地點
板橋南雅夜市
不要改裝車`;
  const parsedRealCustomer = parseCustomerOrderMessage(realCustomerRawText);

  const pairDefs: Array<
    MockOrderDefinition & {
      role: 'self_test' | 'customer_scenario';
      cleanNote?: string;
    }
  > = [
    {
      id: `mock-pair-${suffix}-self`,
      role: 'self_test',
      customer_id: 'mock_pair_cust_self',
      service_type: 'city',
      pickup_address: '台北101 (台北市信義區信義路五段7號松智路大門)',
      pickup_lat: 25.0339,
      pickup_lng: 121.5644,
      dropoff_address: '台北車站 (台北市中正區北平西路3號東三門)',
      dropoff_lat: 25.0478,
      dropoff_lng: 121.5170,
      passenger_count: 2,
      distance_km: 6.1,
      fare: 250,
      scheduled_time: null,
      note: `⚡ 即時 · 大門車道口招手等候 ${MOCK_ORDER_TAG}`,
      cleanNote: '大門車道口招手等候',
    },
    {
      id: `mock-pair-${suffix}-scenario`,
      role: 'customer_scenario',
      customer_id: 'mock_pair_cust_liao',
      service_type: 'city',
      pickup_address: parsedRealCustomer.pickupAddress || '板橋民生路三段323號',
      pickup_lat: 25.0258,
      pickup_lng: 121.4667,
      dropoff_address: parsedRealCustomer.dropoffAddress || '板橋南雅夜市',
      dropoff_lat: 25.0067,
      dropoff_lng: 121.4526,
      passenger_count: parsedRealCustomer.passengerCount || 1,
      distance_km: 3.2,
      fare: 140,
      scheduled_time: null,
      note: `⚡ 即時 · ${parsedRealCustomer.note || '不要改裝車'} ${MOCK_ORDER_TAG}`,
      cleanNote: parsedRealCustomer.note || '不要改裝車',
    },
  ];

  // 1. 寫入記憶體
  for (const ord of pairDefs) {
    memoryOrders.set(ord.id, {
      id: ord.id,
      customer_id: ord.customer_id,
      service_type: ord.service_type,
      pickup_address: ord.pickup_address,
      pickup_lat: ord.pickup_lat,
      pickup_lng: ord.pickup_lng,
      dropoff_address: ord.dropoff_address || undefined,
      dropoff_lat: ord.dropoff_lat,
      dropoff_lng: ord.dropoff_lng,
      passenger_count: ord.passenger_count,
      distance_km: ord.distance_km || undefined,
      fare: ord.fare || undefined,
      scheduled_time: null,
      note: ord.note,
      status: 'dispatching',
      created_at: new Date(),
    });
  }

  // 2. 寫入 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      for (const ord of pairDefs) {
        const sql = `
          INSERT INTO orders (
            id, customer_id, service_type, pickup_address, pickup_geog,
            dropoff_address, dropoff_geog, passenger_count, distance_km, fare,
            scheduled_time, note, status, created_at
          ) VALUES (
            $1, $2, $3, $4,
            ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography,
            $7,
            CASE WHEN $8::float IS NOT NULL AND $9::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($8, $9), 4326)::geography ELSE NULL END,
            $10, $11, $12, NULL, $13, 'dispatching', NOW()
          );
        `;
        await query(sql, [
          ord.id,
          ord.customer_id,
          ord.service_type,
          ord.pickup_address,
          ord.pickup_lng,
          ord.pickup_lat,
          ord.dropoff_address,
          ord.dropoff_lng ?? null,
          ord.dropoff_lat ?? null,
          ord.passenger_count,
          ord.distance_km,
          ord.fare,
          ord.note,
        ]);
      }
    } catch (e: any) {
      console.warn('[Mock Manager] 寫入 2 筆即時測試單至 DB 失敗:', e.message);
    }
  }

  // 3. 推播 2 張即時單 Flex Message 至 LINE 司機群組
  const targetGroupId = env.DRIVER_GROUP_ID || 'C5179346ac8b2f3312cabe051ca818355';
  let pushedToLine = false;
  if (pushToLine && targetGroupId) {
    try {
      const lineClient = getLineClient();
      const flexMessages = pairDefs.map((ord) => {
        const bidUrl = env.LIFF_ID
          ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${ord.id}`
          : `https://flow-taxi-production.up.railway.app/driver/bid?orderId=${ord.id}`;
        return createGroupDispatchOrderFlexMessage({
          orderId: ord.id,
          pickupAddress: ord.pickup_address,
          dropoffAddress: ord.dropoff_address,
          passengerCount: ord.passenger_count,
          isReservation: false,
          serviceType: ord.service_type,
          note: ord.cleanNote,
          estimatedFare: ord.fare,
          distanceKm: ord.distance_km ?? undefined,
          bidUrl,
        });
      });
      await lineClient.pushMessage({
        to: targetGroupId,
        messages: flexMessages,
      });
      pushedToLine = true;
      console.log('[Mock Manager] ✅ 已將 2 筆即時測試單（自測 + 客人情境）推送至 LINE 司機群組！');
    } catch (e: any) {
      console.warn('[Mock Manager] 推送 2 筆即時測試單至 LINE 失敗:', e.message);
    }
  }

  // 4. 第 2 張單背景自動演練真實客人情境（20 秒後催單加急 ➔ 45 秒後單字「消」取消）
  const scenarioOrderDef = pairDefs[1];
  const scenarioTimeline: string[] = [];
  if (runCustomerScenario && pushToLine && targetGroupId) {
    scenarioTimeline.push(
      'T+0s：以截圖 1 廖東星原文（換行地址＋「不要改裝車」）解析建單並推送新版 Flex 卡片',
      'T+20s：若尚無人接單，模擬截圖 7 客人第 1 次催單加急（推司機群組催單提醒）',
      'T+45s：若尚無人接單，模擬截圖 1 客人傳單字「消」取消（秒取消並推群組取消卡片）'
    );

    const scenarioOrderId = scenarioOrderDef.id;
    const shortId = scenarioOrderId.slice(-4);
    const bidUrl = env.LIFF_ID
      ? `https://liff.line.me/${env.LIFF_ID}/driver/bid?orderId=${scenarioOrderId}`
      : `https://flow-taxi-production.up.railway.app/driver/bid?orderId=${scenarioOrderId}`;

    // T+20s：模擬客人第 1 次催單加急
    setTimeout(async () => {
      try {
        const liveOrd = memoryOrders.get(scenarioOrderId);
        if (!liveOrd || liveOrd.status !== 'dispatching' || liveOrd.driver_id) return;

        const urge = recordOrderUrge(scenarioOrderId);
        if (urge.action === 'notify_driver_group') {
          const lineClient = getLineClient();
          const urgentFlex = createGroupDispatchOrderFlexMessage({
            orderId: scenarioOrderId,
            pickupAddress: liveOrd.pickup_address,
            dropoffAddress: liveOrd.dropoff_address || undefined,
            passengerCount: liveOrd.passenger_count || 1,
            isReservation: false,
            isUrgent: true,
            serviceType: liveOrd.service_type,
            note: scenarioOrderDef.cleanNote,
            bidUrl,
          });
          await lineClient.pushMessage({
            to: targetGroupId,
            messages: [urgentFlex],
          });
          console.log(`[Mock Scenario] ✅ T+20s 已為情境單 #${shortId} 推送第 1 次催單加急 Flex Message 至司機群組`);
        }
      } catch (err: any) {
        console.warn('[Mock Scenario] T+20s 催單模擬失敗:', err.message);
      }
    }, 20000);

    // T+45s：模擬客人傳單字「消」觸發明確取消
    setTimeout(async () => {
      try {
        const liveOrd = memoryOrders.get(scenarioOrderId);
        if (!liveOrd || liveOrd.status !== 'dispatching' || liveOrd.driver_id) return;

        const intent = classifyCancelIntent('消', { hasActiveOrder: true, hasWaitingOrder: true });
        if (intent === 'explicit_cancel') {
          liveOrd.status = 'cancelled';
          liveOrd.cancelled_at = new Date();
          clearOrderUrge(scenarioOrderId);
          if (env.DATABASE_URL) {
            await query(`UPDATE orders SET status = 'cancelled', cancelled_at = now() WHERE id = $1;`, [scenarioOrderId]).catch(() => {});
          }
          const lineClient = getLineClient();
          const cancelFlex = createGroupOrderCancelledFlexMessage({
            orderId: scenarioOrderId,
            pickupAddress: liveOrd.pickup_address,
            dropoffAddress: liveOrd.dropoff_address || undefined,
          });
          await lineClient.pushMessage({
            to: targetGroupId,
            messages: [cancelFlex],
          });
          console.log(`[Mock Scenario] ✅ T+45s 模擬客人輸入單字「消」，已取消情境單 #${shortId} 並推播群組取消卡片`);
        }
      } catch (err: any) {
        console.warn('[Mock Scenario] T+45s 單字取消模擬失敗:', err.message);
      }
    }, 45000);
  }

  return {
    orders: pairDefs.map((o) => ({
      id: o.id,
      role: o.role,
      pickup: o.pickup_address,
      dropoff: o.dropoff_address,
      note: o.cleanNote || null,
      fare: o.fare,
      ...(o.role === 'customer_scenario' ? { scenarioTimeline } : {}),
    })),
    pushedToLine,
  };
}

/**
 * 啟動模擬訂單載入
 */
export function startMockOrdersScheduler(): void {
  seedMockOrders().catch((e) => console.warn('[Mock Manager] 初始種子載入失敗:', e));
}
