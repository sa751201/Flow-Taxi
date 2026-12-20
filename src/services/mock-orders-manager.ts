import { query } from '../db/index.js';
import { memoryOrders, Order } from '../db/queries/orders.js';
import { env } from '../config/env.js';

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
  // 1. 即時單：基隆廟口夜市 ➔ 台北南港展覽館
  {
    id: 'mock-test-01',
    customer_id: 'mock_cust_01',
    service_type: 'city',
    pickup_address: '基隆廟口夜市 (基隆市仁愛區仁三路20號)',
    pickup_lat: 25.1282,
    pickup_lng: 121.7436,
    dropoff_address: '南港展覽館 1館 (台北市南港區經貿二路1號)',
    dropoff_lat: 25.0569,
    dropoff_lng: 121.6172,
    passenger_count: 2,
    distance_km: 17.5,
    fare: 580,
    scheduled_time: null,
    note: `⚡ 即時 · 夜市入口處招手等候 · 無大行李 ${MOCK_ORDER_TAG}`,
  },
  // 2. 即時單：台北101 ➔ 新北板橋車站
  {
    id: 'mock-test-02',
    customer_id: 'mock_cust_02',
    service_type: 'city',
    pickup_address: '台北101 (台北市信義區信義路五段7號大門)',
    pickup_lat: 25.0339,
    pickup_lng: 121.5644,
    dropoff_address: '板橋車站 (新北市板橋區縣民大道二段7號北門)',
    dropoff_lat: 25.0142,
    dropoff_lng: 121.4637,
    passenger_count: 3,
    distance_km: 12.4,
    fare: 430,
    scheduled_time: null,
    note: `⚡ 即時 · 信義路大門車道口等候 · 全車禁菸 ${MOCK_ORDER_TAG}`,
  },
  // 3. 一般預約單：新北汐止遠雄廣場 ➔ 基隆長庚紀念醫院
  {
    id: 'mock-test-03',
    customer_id: 'mock_cust_03',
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

  // 1. 同步寫入記憶體快取 (確保即便無 DB 也能在網頁端正常運作)
  for (const ord of MOCK_ORDERS_DATA) {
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

      for (const ord of MOCK_ORDERS_DATA) {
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
      id.startsWith('mock-test-')
    ) {
      memoryOrders.delete(id);
      count++;
    }
  }

  // 2. 清理 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      const res = await query(
        "DELETE FROM orders WHERE note LIKE '%[MOCK_SIMULATION_20261112]%' OR note LIKE '%[MOCK_SIMULATION_TEST]%' OR id LIKE 'mock-261112-%' OR id LIKE 'mock-test-%' RETURNING id;"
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
 * 啟動模擬訂單載入
 */
export function startMockOrdersScheduler(): void {
  seedMockOrders().catch((e) => console.warn('[Mock Manager] 初始種子載入失敗:', e));
}
