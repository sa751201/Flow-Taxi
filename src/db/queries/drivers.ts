import IORedis from 'ioredis';
import { env } from '../../config/env.js';
import { query } from '../index.js';

export interface DriverPenaltyRecord {
  id: string;
  order_id: string;
  pickup_address?: string | null;
  reason: string;
  points: number;
  amount: number;
  created_at: string;
}

export interface Driver {
  line_user_id: string;
  line_id?: string | null;
  display_name: string | null;
  phone: string | null;
  plate_number: string | null;
  car_color: string | null;
  car_brand: string | null;
  notes?: string | null;
  driver_license_photo?: string | null;
  vehicle_registration_photo?: string | null;
  compensation_points?: number;
  cancel_penalty_points?: number;
  cancel_penalty_amount?: number;
  penalty_records?: DriverPenaltyRecord[];
  status: 'inactive' | 'active' | 'online';
  registered: boolean;
  created_at: Date;
}

export interface UpsertDriverParams {
  line_user_id: string;
  line_id?: string | null;
  display_name?: string | null;
  phone?: string | null;
  plate_number?: string | null;
  car_color?: string | null;
  car_brand?: string | null;
  notes?: string | null;
  driver_license_photo?: string | null;
  vehicle_registration_photo?: string | null;
  compensation_points?: number;
  cancel_penalty_points?: number;
  cancel_penalty_amount?: number;
  penalty_records?: DriverPenaltyRecord[];
  status?: 'inactive' | 'active' | 'online';
  registered?: boolean;
}

// 記憶體快取
const memoryDrivers = new Map<string, Driver>();

// Redis 持久化儲存 (確保部署與重啟時司機資料永不遺失)
let redisClient: any = null;
function getRedisClient() {
  if (env.NODE_ENV === 'test' || !env.REDIS_URL || env.REDIS_URL.includes('localhost')) {
    return null;
  }
  if (!redisClient && env.REDIS_URL) {
    const Redis = (IORedis as any).default || IORedis;
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      commandTimeout: 800,
      connectTimeout: 1000,
      lazyConnect: false,
    });
    redisClient.on('error', (err: any) => {
      console.warn('[Drivers Redis] Redis 連線異常:', err.message);
    });
  }
  return redisClient;
}

function normalizeDriverFields(driver: Driver): Driver {
  return {
    ...driver,
    line_id: driver.line_id ?? null,
    driver_license_photo: driver.driver_license_photo ?? null,
    vehicle_registration_photo: driver.vehicle_registration_photo ?? null,
    compensation_points: Number(driver.compensation_points || 0),
    cancel_penalty_points: Number(driver.cancel_penalty_points || 0),
    cancel_penalty_amount: Number(driver.cancel_penalty_amount || 0),
    penalty_records: Array.isArray(driver.penalty_records) ? driver.penalty_records : [],
    created_at: driver.created_at ? new Date(driver.created_at) : new Date(),
  };
}

let ensuredDriverExtendedCols = false;
async function ensureDriverExtendedColumns() {
  if (ensuredDriverExtendedCols || !env.DATABASE_URL) return;
  try {
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS compensation_points integer NOT NULL DEFAULT 0;');
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS line_id text;');
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS driver_license_photo text;');
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_registration_photo text;');
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS cancel_penalty_points integer NOT NULL DEFAULT 0;');
    await query('ALTER TABLE drivers ADD COLUMN IF NOT EXISTS cancel_penalty_amount integer NOT NULL DEFAULT 0;');
    await query("ALTER TABLE drivers ADD COLUMN IF NOT EXISTS penalty_records jsonb NOT NULL DEFAULT '[]'::jsonb;");
    ensuredDriverExtendedCols = true;
  } catch {
    // ignore
  }
}

export async function upsertDriver(params: UpsertDriverParams): Promise<Driver> {
  const existing = (await getDriverById(params.line_user_id)) || memoryDrivers.get(params.line_user_id);

  const mergedLineId = params.line_id !== undefined ? (params.line_id?.trim() || null) : (existing?.line_id ?? null);
  const mergedLicensePhoto =
    params.driver_license_photo !== undefined
      ? (params.driver_license_photo || null)
      : (existing?.driver_license_photo ?? null);
  const mergedRegPhoto =
    params.vehicle_registration_photo !== undefined
      ? (params.vehicle_registration_photo || null)
      : (existing?.vehicle_registration_photo ?? null);
  const mergedPenaltyPoints = params.cancel_penalty_points ?? existing?.cancel_penalty_points ?? 0;
  const mergedPenaltyAmount = params.cancel_penalty_amount ?? existing?.cancel_penalty_amount ?? 0;
  const mergedPenaltyRecords = params.penalty_records ?? existing?.penalty_records ?? [];

  // 1. 若有設定 DATABASE_URL 嘗試寫入 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      await ensureDriverExtendedColumns();
      const sql = `
        INSERT INTO drivers (
          line_user_id,
          line_id,
          display_name,
          phone,
          plate_number,
          car_color,
          car_brand,
          driver_license_photo,
          vehicle_registration_photo,
          status,
          registered
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          COALESCE($10, 'active'),
          COALESCE($11, true)
        )
        ON CONFLICT (line_user_id)
        DO UPDATE SET
          line_id = COALESCE(EXCLUDED.line_id, drivers.line_id),
          display_name = COALESCE(EXCLUDED.display_name, drivers.display_name),
          phone = COALESCE(EXCLUDED.phone, drivers.phone),
          plate_number = COALESCE(EXCLUDED.plate_number, drivers.plate_number),
          car_color = COALESCE(EXCLUDED.car_color, drivers.car_color),
          car_brand = COALESCE(EXCLUDED.car_brand, drivers.car_brand),
          driver_license_photo = COALESCE(EXCLUDED.driver_license_photo, drivers.driver_license_photo),
          vehicle_registration_photo = COALESCE(EXCLUDED.vehicle_registration_photo, drivers.vehicle_registration_photo),
          registered = true,
          status = 'active'
        RETURNING *;
      `;

      const values = [
        params.line_user_id,
        mergedLineId,
        params.display_name || null,
        params.phone || null,
        params.plate_number || null,
        params.car_color || null,
        params.car_brand || null,
        mergedLicensePhoto,
        mergedRegPhoto,
        params.status || 'active',
        params.registered ?? true,
      ];

      const res = await query<Driver>(sql, values);
      if (res.rows[0]) {
        const dbRow = normalizeDriverFields({
          ...res.rows[0],
          line_id: mergedLineId ?? res.rows[0].line_id ?? null,
          notes: params.notes ?? existing?.notes ?? (res.rows[0] as any).notes ?? '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
          driver_license_photo: mergedLicensePhoto ?? res.rows[0].driver_license_photo ?? null,
          vehicle_registration_photo: mergedRegPhoto ?? res.rows[0].vehicle_registration_photo ?? null,
          compensation_points:
            params.compensation_points ??
            res.rows[0].compensation_points ??
            existing?.compensation_points ??
            0,
          cancel_penalty_points:
            params.cancel_penalty_points ??
            res.rows[0].cancel_penalty_points ??
            existing?.cancel_penalty_points ??
            0,
          cancel_penalty_amount:
            params.cancel_penalty_amount ??
            res.rows[0].cancel_penalty_amount ??
            existing?.cancel_penalty_amount ??
            0,
          penalty_records:
            (Array.isArray(res.rows[0].penalty_records) && res.rows[0].penalty_records.length > 0)
              ? res.rows[0].penalty_records
              : mergedPenaltyRecords,
        });
        memoryDrivers.set(params.line_user_id, dbRow);
        try {
          const redis = getRedisClient();
          if (redis) {
            await redis.set(`driver:${params.line_user_id}`, JSON.stringify(dbRow));
          }
        } catch {}
        return dbRow;
      }
    } catch (dbErr: any) {
      console.warn('[DB] PostgreSQL 寫入失敗，切換至備援存儲:', dbErr.message);
    }
  }

  // 2. 備援存儲 / REST API 寫入
  const updatedDriver: Driver = normalizeDriverFields({
    line_user_id: params.line_user_id,
    line_id: mergedLineId,
    display_name: params.display_name ?? existing?.display_name ?? null,
    phone: params.phone ?? existing?.phone ?? null,
    plate_number: params.plate_number ?? existing?.plate_number ?? null,
    car_color: params.car_color ?? existing?.car_color ?? null,
    car_brand: params.car_brand ?? existing?.car_brand ?? null,
    notes: params.notes ?? existing?.notes ?? '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
    driver_license_photo: mergedLicensePhoto,
    vehicle_registration_photo: mergedRegPhoto,
    compensation_points: params.compensation_points ?? existing?.compensation_points ?? 0,
    cancel_penalty_points: mergedPenaltyPoints,
    cancel_penalty_amount: mergedPenaltyAmount,
    penalty_records: mergedPenaltyRecords,
    status: (params.status || existing?.status || 'active') as any,
    registered: true,
    created_at: existing?.created_at || new Date(),
  });

  memoryDrivers.set(params.line_user_id, updatedDriver);

  // 3. 持久化存入 Redis (即使每次部署或重啟，司機資料永遠存在)
  try {
    const redis = getRedisClient();
    if (redis) {
      await redis.set(`driver:${params.line_user_id}`, JSON.stringify(updatedDriver));
      console.log(`[Drivers] 司機 ${params.line_user_id} (${updatedDriver.display_name}) 資料已成功持久化至 Redis`);
    }
  } catch (rErr: any) {
    console.warn('[Drivers] Redis 寫入司機資料失敗:', rErr.message);
  }

  // 4. 嘗試透過 Supabase REST API 寫入 (若已在 Supabase 執行 schema.sql)
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY) {
    try {
      await fetch(`${env.SUPABASE_URL}/rest/v1/drivers`, {
        method: 'POST',
        headers: {
          apikey: env.SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify(updatedDriver),
      });
    } catch {
      // ignore
    }
  }

  return updatedDriver;
}

export async function getDriverById(lineUserId: string): Promise<Driver | null> {
  // 1. 先查記憶體快取
  const mem = memoryDrivers.get(lineUserId);
  if (mem) {
    return normalizeDriverFields(mem);
  }

  // 2. 查 Redis 持久化資料庫
  try {
    const redis = getRedisClient();
    if (redis) {
      const data = await redis.get(`driver:${lineUserId}`);
      if (data) {
        const parsed = normalizeDriverFields(JSON.parse(data));
        memoryDrivers.set(lineUserId, parsed);
        return parsed;
      }
    }
  } catch (rErr: any) {
    console.warn('[Drivers] Redis 讀取司機資料失敗:', rErr.message);
  }

  // 3. 若有 PostgreSQL 查 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      const sql = 'SELECT * FROM drivers WHERE line_user_id = $1';
      const res = await query<Driver>(sql, [lineUserId]);
      if (res.rows[0]) {
        const row = normalizeDriverFields(res.rows[0]);
        memoryDrivers.set(lineUserId, row);
        return row;
      }
    } catch {
      // fallback
    }
  }

  return null;
}

/**
 * 列出所有已登記司機（合併記憶體、Redis 與 PostgreSQL，供管理後台名冊與計點表使用）
 */
export async function listAllDrivers(): Promise<Driver[]> {
  const merged = new Map<string, Driver>();

  for (const [id, drv] of memoryDrivers.entries()) {
    merged.set(id, normalizeDriverFields(drv));
  }

  try {
    const redis = getRedisClient();
    if (redis) {
      const keys = await redis.keys('driver:*');
      for (const k of keys) {
        const raw = await redis.get(k);
        if (!raw) continue;
        try {
          const parsed = normalizeDriverFields(JSON.parse(raw));
          if (parsed.line_user_id) {
            memoryDrivers.set(parsed.line_user_id, parsed);
            merged.set(parsed.line_user_id, parsed);
          }
        } catch {
          // ignore malformed entry
        }
      }
    }
  } catch (err: any) {
    console.warn('[Drivers] Redis 列出司機失敗:', err.message);
  }

  if (env.DATABASE_URL) {
    try {
      const res = await query<Driver>('SELECT * FROM drivers ORDER BY created_at DESC;');
      for (const row of res.rows) {
        const existing = merged.get(row.line_user_id);
        const normalized = normalizeDriverFields({
          ...row,
          line_id: existing?.line_id ?? row.line_id ?? null,
          driver_license_photo: existing?.driver_license_photo ?? row.driver_license_photo ?? null,
          vehicle_registration_photo: existing?.vehicle_registration_photo ?? row.vehicle_registration_photo ?? null,
          compensation_points: Math.max(Number(row.compensation_points || 0), Number(existing?.compensation_points || 0)),
          cancel_penalty_points: Math.max(Number(row.cancel_penalty_points || 0), Number(existing?.cancel_penalty_points || 0)),
          cancel_penalty_amount: Math.max(Number(row.cancel_penalty_amount || 0), Number(existing?.cancel_penalty_amount || 0)),
          penalty_records:
            (existing?.penalty_records && existing.penalty_records.length > 0)
              ? existing.penalty_records
              : (Array.isArray(row.penalty_records) ? row.penalty_records : []),
        });
        merged.set(normalized.line_user_id, normalized);
      }
    } catch {
      // fallback
    }
  }

  return Array.from(merged.values()).sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );
}

/**
 * 後台計點：司機媒合成功後主動取消訂單，記錄違規取消點數（+1 點、罰款 $100）並留下明細紀錄
 */
export async function recordDriverCancelPenalty(params: {
  driverId: string;
  orderId: string;
  pickupAddress?: string | null;
  pointsDelta?: number;
  penaltyAmount?: number;
  reason?: string;
}): Promise<{
  cancelPenaltyPoints: number;
  cancelPenaltyAmount: number;
  record: DriverPenaltyRecord;
  driver: Driver;
}> {
  const pointsDelta = params.pointsDelta ?? 1;
  const penaltyAmount = params.penaltyAmount ?? 100;
  const reason = params.reason || '媒合成功後司機主動取消訂單';

  let driver = await getDriverById(params.driverId);
  if (!driver) {
    driver = normalizeDriverFields({
      line_user_id: params.driverId,
      display_name: '司機夥伴',
      phone: null,
      plate_number: null,
      car_color: null,
      car_brand: null,
      notes: '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
      compensation_points: 0,
      cancel_penalty_points: 0,
      cancel_penalty_amount: 0,
      penalty_records: [],
      status: 'active',
      registered: true,
      created_at: new Date(),
    });
  }

  const record: DriverPenaltyRecord = {
    id: `pen_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    order_id: params.orderId,
    pickup_address: params.pickupAddress || null,
    reason,
    points: pointsDelta,
    amount: penaltyAmount,
    created_at: new Date().toISOString(),
  };

  driver.cancel_penalty_points = Math.max(0, Number(driver.cancel_penalty_points || 0) + pointsDelta);
  driver.cancel_penalty_amount = Math.max(0, Number(driver.cancel_penalty_amount || 0) + penaltyAmount);
  driver.penalty_records = [record, ...(Array.isArray(driver.penalty_records) ? driver.penalty_records : [])].slice(0, 100);
  memoryDrivers.set(driver.line_user_id, driver);

  try {
    const redis = getRedisClient();
    if (redis) {
      await redis.set(`driver:${driver.line_user_id}`, JSON.stringify(driver));
    }
  } catch {}

  if (env.DATABASE_URL) {
    try {
      await ensureDriverExtendedColumns();
      await query(
        `UPDATE drivers
         SET cancel_penalty_points = $1,
             cancel_penalty_amount = $2,
             penalty_records = $3::jsonb
         WHERE line_user_id = $4;`,
        [
          driver.cancel_penalty_points,
          driver.cancel_penalty_amount,
          JSON.stringify(driver.penalty_records),
          driver.line_user_id,
        ]
      );
    } catch {}
  }

  console.log(
    `[Cancel Penalty] ⚠️ 司機 ${driver.line_user_id} (${driver.display_name}) 取消違規計點: ${driver.cancel_penalty_points} 點 / 累計罰款 $${driver.cancel_penalty_amount}`
  );

  return {
    cancelPenaltyPoints: driver.cancel_penalty_points,
    cancelPenaltyAmount: driver.cancel_penalty_amount,
    record,
    driver,
  };
}

/**
 * 幹部後台手動調整司機違規取消計點與罰款金額（例如免罰撤銷 -1 點 / -$100，或補記 +1 點 / +$100）
 */
export async function adjustDriverCancelPenalty(
  driverId: string,
  pointsDelta: number,
  amountDelta: number = pointsDelta * 100,
  reason?: string
): Promise<Driver | null> {
  const driver = await getDriverById(driverId);
  if (!driver) return null;

  driver.cancel_penalty_points = Math.max(0, Number(driver.cancel_penalty_points || 0) + pointsDelta);
  driver.cancel_penalty_amount = Math.max(0, Number(driver.cancel_penalty_amount || 0) + amountDelta);
  const adjustRec: DriverPenaltyRecord = {
    id: `pen_adj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    order_id: 'ADMIN_ADJUST',
    pickup_address: null,
    reason: reason || (pointsDelta >= 0 ? '幹部後台手動補記違規點數' : '幹部後台審核撤銷違規點數'),
    points: pointsDelta,
    amount: amountDelta,
    created_at: new Date().toISOString(),
  };
  driver.penalty_records = [adjustRec, ...(Array.isArray(driver.penalty_records) ? driver.penalty_records : [])].slice(0, 100);
  memoryDrivers.set(driver.line_user_id, driver);

  try {
    const redis = getRedisClient();
    if (redis) {
      await redis.set(`driver:${driver.line_user_id}`, JSON.stringify(driver));
    }
  } catch {}

  if (env.DATABASE_URL) {
    try {
      await ensureDriverExtendedColumns();
      await query(
        `UPDATE drivers
         SET cancel_penalty_points = $1,
             cancel_penalty_amount = $2,
             penalty_records = $3::jsonb
         WHERE line_user_id = $4;`,
        [
          driver.cancel_penalty_points,
          driver.cancel_penalty_amount,
          JSON.stringify(driver.penalty_records),
          driver.line_user_id,
        ]
      );
    } catch {}
  }

  return driver;
}

/**
 * 後台計點：為司機增加補單點數（例如：客人取消已接單行程、或客人未出現時 +1 點）
 */
export async function addDriverCompensationPoint(driverId: string, delta: number = 1): Promise<number> {
  let driver = await getDriverById(driverId);
  if (!driver) {
    driver = {
      line_user_id: driverId,
      display_name: '司機夥伴',
      phone: null,
      plate_number: 'TDC-8888',
      car_color: '黑色',
      car_brand: 'TOYOTA CAMRY',
      notes: '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
      compensation_points: 0,
      status: 'active',
      registered: true,
      created_at: new Date(),
    };
  }

  const currentPoints = Number(driver.compensation_points || 0);
  const newPoints = Math.max(0, currentPoints + delta);
  driver.compensation_points = newPoints;
  memoryDrivers.set(driverId, driver);

  // 同步更新 Redis
  try {
    const redis = getRedisClient();
    if (redis) {
      await redis.set(`driver:${driverId}`, JSON.stringify(driver));
    }
  } catch {}

  // 同步更新 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      await ensureDriverExtendedColumns();
      await query(
        'UPDATE drivers SET compensation_points = $1 WHERE line_user_id = $2;',
        [newPoints, driverId]
      );
    } catch {}
  }

  console.log(`[Compensation Points] 🎁 司機 ${driverId} (${driver.display_name}) 補單點數變更: ${currentPoints} ➔ ${newPoints}`);
  return newPoints;
}

/**
 * 扣除 1 點補單點數（當司機於接單頁勾選使用補單點數並立即中單時呼叫）
 */
export async function consumeDriverCompensationPoint(
  driverId: string
): Promise<{ success: boolean; remainingPoints: number }> {
  const driver = await getDriverById(driverId);
  const currentPoints = Number(driver?.compensation_points || 0);
  if (currentPoints <= 0) {
    return { success: false, remainingPoints: 0 };
  }

  const remainingPoints = await addDriverCompensationPoint(driverId, -1);
  return { success: true, remainingPoints };
}

export async function findDriverByPhoneOrPlate(queryKeyword: string): Promise<Driver | null> {
  const cleanQ = queryKeyword.trim().toUpperCase().replace(/[-\s]/g, '');
  if (!cleanQ) return null;

  // 1. 查記憶體快取
  for (const driver of memoryDrivers.values()) {
    const p = (driver.plate_number || '').toUpperCase().replace(/[-\s]/g, '');
    const ph = (driver.phone || '').replace(/[-\s]/g, '');
    const name = (driver.display_name || '').toUpperCase();
    const lid = (driver.line_id || '').toUpperCase().replace(/^@/, '');
    const qNoAt = cleanQ.replace(/^@/, '');
    if (p === cleanQ || ph === cleanQ || name === cleanQ || (lid && lid === qNoAt) || p.includes(cleanQ)) {
      return normalizeDriverFields(driver);
    }
  }

  // 2. 查 Redis 所有司機
  try {
    const redis = getRedisClient();
    if (redis) {
      const keys = await redis.keys('driver:*');
      for (const k of keys) {
        const data = await redis.get(k);
        if (data) {
          const d: Driver = normalizeDriverFields(JSON.parse(data));
          const p = (d.plate_number || '').toUpperCase().replace(/[-\s]/g, '');
          const ph = (d.phone || '').replace(/[-\s]/g, '');
          const name = (d.display_name || '').toUpperCase();
          const lid = (d.line_id || '').toUpperCase().replace(/^@/, '');
          const qNoAt = cleanQ.replace(/^@/, '');
          if (p === cleanQ || ph === cleanQ || name === cleanQ || (lid && lid === qNoAt) || p.includes(cleanQ)) {
            memoryDrivers.set(d.line_user_id, d);
            return d;
          }
        }
      }
    }
  } catch (err: any) {
    console.warn('[Drivers] Redis 搜尋司機失敗:', err.message);
  }

  // 3. 查 PostgreSQL
  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT * FROM drivers
        WHERE UPPER(REPLACE(REPLACE(plate_number, '-', ''), ' ', '')) = $1
           OR REPLACE(REPLACE(phone, '-', ''), ' ', '') = $1
           OR UPPER(display_name) = $1
        LIMIT 1
      `;
      const res = await query<Driver>(sql, [cleanQ]);
      if (res.rows[0]) {
        memoryDrivers.set(res.rows[0].line_user_id, res.rows[0]);
        return res.rows[0];
      }
    } catch {
      // ignore
    }
  }

  return null;
}

export async function clearAllDrivers(): Promise<void> {
  memoryDrivers.clear();
  try {
    const redis = getRedisClient();
    if (redis) {
      const keys = await redis.keys('driver:*');
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    }
  } catch {
    // ignore
  }
  if (env.DATABASE_URL) {
    try {
      await query('DELETE FROM drivers;');
    } catch {
      // ignore
    }
  }
}
