import IORedis from 'ioredis';
import { query } from '../index.js';
import { env } from '../../config/env.js';
import type { Order, OrderStatus } from '../../types/dispatch.js';
import { getDriverById, findDriverByPhoneOrPlate } from './drivers.js';
import { clearBidsByOrderId } from './bids.js';
import {
  isFutureReservation,
  isReservationOrder,
  getScheduledDate,
  canAdminReopenUnacknowledgedReservation,
} from '../../services/reservation.js';

export interface CreateOrderParams {
  id?: string;
  customer_id: string;
  service_type?: string;
  pickup_address: string;
  pickup_lat?: number;
  pickup_lng?: number;
  dropoff_address?: string;
  dropoff_lat?: number;
  dropoff_lng?: number;
  passenger_count?: number;
  scheduled_time?: Date | null;
  region?: string | null;
  note?: string | null;
  fixed_route?: string | null;
  distance_km?: number | null;
  fare?: number | null;
}

export { Order, OrderStatus };

// 記憶體備援快取 + Redis 持久化（確保部署與重啟時進行中與已完結訂單都不遺失）
export const memoryOrders = new Map<string, Order>();

const REDIS_ORDERS_HASH_KEY = 'orders:v1';
let ordersRedisClient: any = null;
let ordersRedisHydrated = false;
let ordersHydratePromise: Promise<void> | null = null;

function getOrdersRedisClient() {
  if (env.NODE_ENV === 'test' || !env.REDIS_URL || env.REDIS_URL.includes('localhost')) {
    return null;
  }
  if (!ordersRedisClient) {
    const Redis = (IORedis as any).default || IORedis;
    ordersRedisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      commandTimeout: 800,
      connectTimeout: 1000,
      lazyConnect: false,
    });
    ordersRedisClient.on('error', (err: any) => {
      console.warn('[Orders Redis] Redis 連線異常:', err.message);
    });
  }
  return ordersRedisClient;
}

function reviveOrderDates(raw: any): Order {
  const toDate = (v: any) => (v ? new Date(v) : null);
  return {
    ...raw,
    created_at: raw.created_at ? new Date(raw.created_at) : new Date(),
    scheduled_time: toDate(raw.scheduled_time),
    dispatched_at: toDate(raw.dispatched_at),
    accepted_at: toDate(raw.accepted_at),
    picked_up_at: toDate(raw.picked_up_at),
    completed_at: toDate(raw.completed_at),
    cancelled_at: toDate(raw.cancelled_at),
  };
}

export async function hydrateOrdersFromRedisIfNeeded(): Promise<void> {
  if (ordersRedisHydrated) return;
  if (ordersHydratePromise) return ordersHydratePromise;

  const client = getOrdersRedisClient();
  if (!client) {
    ordersRedisHydrated = true;
    return;
  }

  ordersHydratePromise = (async () => {
    try {
      const all = await client.hgetall(REDIS_ORDERS_HASH_KEY);
      if (all && typeof all === 'object') {
        let loaded = 0;
        for (const [id, rawJson] of Object.entries(all)) {
          try {
            if (!memoryOrders.has(id)) {
              const parsed = reviveOrderDates(JSON.parse(String(rawJson)));
              if (parsed?.id) {
                memoryOrders.set(parsed.id, parsed);
                loaded++;
              }
            }
          } catch {
            // ignore malformed entry
          }
        }
        if (loaded > 0) {
          console.log(`[Orders Redis] ✅ 已從 Redis 還原 ${loaded} 筆訂單紀錄（含進行中與已完結）`);
        }
      }
      ordersRedisHydrated = true;
    } catch (err: any) {
      console.warn('[Orders Redis] 還原訂單紀錄失敗:', err.message);
      ordersHydratePromise = null;
    }
  })();

  return ordersHydratePromise;
}

export function persistOrderToRedis(order?: Order | null): void {
  if (!order || !order.id) return;
  const client = getOrdersRedisClient();
  if (!client) return;
  client.hset(REDIS_ORDERS_HASH_KEY, order.id, JSON.stringify(order)).catch((err: any) => {
    console.warn(`[Orders Redis] 寫入訂單 ${order.id} 失敗:`, err.message);
  });
}

export async function clearAllPersistedOrders(): Promise<number> {
  const count = memoryOrders.size;
  memoryOrders.clear();
  const client = getOrdersRedisClient();
  if (client) {
    try {
      await client.del(REDIS_ORDERS_HASH_KEY);
    } catch (err: any) {
      console.warn('[Orders Redis] 清除訂單紀錄失敗:', err.message);
    }
  }
  return count;
}

export function extractFixedRoute(order?: { fixed_route?: string | null; note?: string | null } | null): string | null {
  if (!order) return null;
  if (order.fixed_route && order.fixed_route.trim()) {
    return order.fixed_route.trim();
  }
  const match = order.note?.match(/\[指定路線:\s*([^\]]+)\]/);
  return match && match[1] ? match[1].trim() : null;
}

export async function createOrder(params: CreateOrderParams): Promise<Order> {
  const combinedNote = (() => {
    const parts: string[] = [];
    if (params.note && params.note.trim()) parts.push(params.note.trim());
    if (params.fixed_route && params.fixed_route.trim() && !params.note?.includes('[指定路線:')) {
      parts.push(`[指定路線: ${params.fixed_route.trim()}]`);
    }
    return parts.length > 0 ? parts.join(' ') : null;
  })();

  if (env.DATABASE_URL) {
    try {
      const sql = `
        INSERT INTO orders (
          ${params.id ? 'id,' : ''}
          customer_id,
          service_type,
          pickup_address,
          pickup_geog,
          dropoff_address,
          dropoff_geog,
          passenger_count,
          scheduled_time,
          region,
          note,
          distance_km,
          fare,
          status
        ) VALUES (
          ${params.id ? '$1,' : ''}
          $${params.id ? 2 : 1},
          $${params.id ? 3 : 2},
          $${params.id ? 4 : 3},
          ST_SetSRID(ST_MakePoint($${params.id ? 5 : 4}, $${params.id ? 6 : 5}), 4326)::geography,
          $${params.id ? 7 : 6},
          ${params.dropoff_lat && params.dropoff_lng ? `ST_SetSRID(ST_MakePoint($${params.id ? 8 : 7}, $${params.id ? 9 : 8}), 4326)::geography` : 'NULL'},
          $${params.id ? 10 : 9},
          $${params.id ? 11 : 10},
          $${params.id ? 12 : 11},
          $${params.id ? 13 : 12},
          $${params.id ? 14 : 13},
          $${params.id ? 15 : 14},
          'pending'
        )
        RETURNING *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng;
      `;

      const values = params.id
        ? [
            params.id,
            params.customer_id,
            params.service_type || 'city',
            params.pickup_address,
            params.pickup_lng,
            params.pickup_lat,
            params.dropoff_address || null,
            ...(params.dropoff_lat && params.dropoff_lng ? [params.dropoff_lng, params.dropoff_lat] : []),
            params.passenger_count || 1,
            params.scheduled_time || null,
            params.region || null,
            combinedNote,
            params.distance_km || null,
            params.fare || null,
          ]
        : [
            params.customer_id,
            params.service_type || 'city',
            params.pickup_address,
            params.pickup_lng,
            params.pickup_lat,
            params.dropoff_address || null,
            ...(params.dropoff_lat && params.dropoff_lng ? [params.dropoff_lng, params.dropoff_lat] : []),
            params.passenger_count || 1,
            params.scheduled_time || null,
            params.region || null,
            combinedNote,
            params.distance_km || null,
            params.fare || null,
          ];

      const res = await query<Order>(sql, values);
      if (res.rows[0]) {
        res.rows[0].fixed_route = params.fixed_route?.trim() || extractFixedRoute(res.rows[0]);
        memoryOrders.set(res.rows[0].id, res.rows[0]);
        persistOrderToRedis(res.rows[0]);
        return res.rows[0];
      }
    } catch (dbErr: any) {
      console.warn('[Orders DB] PostgreSQL 建立訂單失敗，切換至備援存儲:', dbErr.message);
    }
  }

  // 備援存儲
  const generatedId = params.id || 'order-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
  const fallbackOrder: Order = {
    id: generatedId,
    customer_id: params.customer_id,
    service_type: (params.service_type as any) || 'city',
    pickup_address: params.pickup_address,
    pickup_lat: params.pickup_lat ?? 25.0478,
    pickup_lng: params.pickup_lng ?? 121.517,
    dropoff_address: params.dropoff_address,
    dropoff_lat: params.dropoff_lat,
    dropoff_lng: params.dropoff_lng,
    passenger_count: params.passenger_count || 1,
    scheduled_time: params.scheduled_time || null,
    region: params.region || null,
    note: combinedNote,
    fixed_route: params.fixed_route?.trim() || null,
    distance_km: params.distance_km || null,
    fare: params.fare || null,
    status: 'pending',
    created_at: new Date(),
  };

  memoryOrders.set(generatedId, fallbackOrder);
  persistOrderToRedis(fallbackOrder);
  return fallbackOrder;
}

export async function getOrderById(orderId: string): Promise<Order | null> {
  await hydrateOrdersFromRedisIfNeeded();
  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng
        FROM orders WHERE id = $1
      `;
      const res = await query<Order>(sql, [orderId]);
      if (res.rows[0]) return res.rows[0];
    } catch {
      // fallback
    }
  }
  return memoryOrders.get(orderId) || null;
}

export async function updateOrderStatus(
  orderId: string,
  newStatus: OrderStatus,
  expectedCurrentStatus?: OrderStatus
): Promise<boolean> {
  if (env.DATABASE_URL) {
    try {
      let setClauses = ['status = $1'];
      if (newStatus === 'picked_up') {
        setClauses.push('picked_up_at = now()');
      } else if (newStatus === 'done') {
        setClauses.push('completed_at = now()');
      } else if (newStatus === 'cancelled') {
        setClauses.push('cancelled_at = now()');
      }

      let sql = `UPDATE orders SET ${setClauses.join(', ')} WHERE id = $2`;
      const params: any[] = [newStatus, orderId];

      if (expectedCurrentStatus) {
        sql += ' AND status = $3';
        params.push(expectedCurrentStatus);
      }

      const res = await query(sql, params);
      if ((res.rowCount ?? 0) === 1) {
        const cached = memoryOrders.get(orderId);
        if (cached) {
          cached.status = newStatus;
          if (newStatus === 'picked_up') cached.picked_up_at = new Date();
          if (newStatus === 'done') cached.completed_at = new Date();
          if (newStatus === 'cancelled') cached.cancelled_at = new Date();
          persistOrderToRedis(cached);
        }
        return true;
      }
    } catch {
      // fallback
    }
  }

  await hydrateOrdersFromRedisIfNeeded();
  const cached = memoryOrders.get(orderId);
  if (cached) {
    if (expectedCurrentStatus && cached.status !== expectedCurrentStatus) {
      return false;
    }
    cached.status = newStatus;
    if (newStatus === 'picked_up') cached.picked_up_at = new Date();
    if (newStatus === 'done') cached.completed_at = new Date();
    if (newStatus === 'cancelled') cached.cancelled_at = new Date();
    persistOrderToRedis(cached);
    return true;
  }
  return false;
}

/**
 * 更新訂單的下車地點與行駛距離 (供司機回報短程單使用)
 */
export async function updateOrderDropoffAndDistance(
  orderId: string,
  dropoffAddress: string,
  distanceKm: number,
  isShortTrip: boolean
): Promise<boolean> {
  if (env.DATABASE_URL) {
    try {
      const sql = `
        UPDATE orders 
        SET dropoff_address = $1, distance_km = $2, note = COALESCE(note, '') || $3
        WHERE id = $4;
      `;
      const noteAppend = isShortTrip ? ' [司機回報短程單]' : '';
      const res = await query(sql, [dropoffAddress, distanceKm, noteAppend, orderId]);
      if ((res.rowCount ?? 0) >= 1) {
        const cached = memoryOrders.get(orderId);
        if (cached) {
          cached.dropoff_address = dropoffAddress;
          cached.distance_km = distanceKm;
          cached.note = (cached.note || '') + noteAppend;
          persistOrderToRedis(cached);
        }
        return true;
      }
    } catch (e: any) {
      console.warn('[Orders DB] 更新下車點與里程失敗，切換至備援:', e.message);
    }
  }

  await hydrateOrdersFromRedisIfNeeded();
  const cached = memoryOrders.get(orderId);
  if (cached) {
    cached.dropoff_address = dropoffAddress;
    cached.distance_km = distanceKm;
    cached.note = (cached.note || '') + (isShortTrip ? ' [司機回報短程單]' : '');
    persistOrderToRedis(cached);
    return true;
  }
  return false;
}

/**
 * 司機在行程中手動補填或更新下車目的地
 */
export async function updateOrderDestination(
  orderId: string,
  dropoffAddress: string,
  lat?: number,
  lng?: number
): Promise<boolean> {
  const cleanAddr = dropoffAddress.trim();
  if (env.DATABASE_URL) {
    try {
      if (lat && lng) {
        const sql = `
          UPDATE orders 
          SET dropoff_address = $1, dropoff_geog = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography
          WHERE id = $4;
        `;
        await query(sql, [cleanAddr, lng, lat, orderId]);
      } else {
        const sql = `UPDATE orders SET dropoff_address = $1 WHERE id = $2;`;
        await query(sql, [cleanAddr, orderId]);
      }
    } catch (err: any) {
      console.warn('[Orders DB] 更新目的地失敗，使用記憶體備援:', err.message);
    }
  }

  await hydrateOrdersFromRedisIfNeeded();
  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.dropoff_address = cleanAddr;
    if (lat && lng) {
      mem.dropoff_lat = lat;
      mem.dropoff_lng = lng;
    }
    persistOrderToRedis(mem);
    return true;
  }
  return false;
}

export async function markOrderDispatching(orderId: string): Promise<boolean> {
  if (env.DATABASE_URL) {
    try {
      const sql = `
        UPDATE orders 
        SET status = 'dispatching', dispatched_at = now()
        WHERE id = $1 AND status = 'pending';
      `;
      const res = await query(sql, [orderId]);
      if ((res.rowCount ?? 0) === 1) {
        const cached = memoryOrders.get(orderId);
        if (cached) {
          cached.status = 'dispatching';
          cached.dispatched_at = new Date();
          persistOrderToRedis(cached);
        }
        return true;
      }
    } catch {
      // fallback
    }
  }

  await hydrateOrdersFromRedisIfNeeded();
  const cached = memoryOrders.get(orderId);
  if (cached && cached.status === 'pending') {
    cached.status = 'dispatching';
    cached.dispatched_at = new Date();
    persistOrderToRedis(cached);
    return true;
  }
  return false;
}

/**
 * 標記司機已到達上車點 (記錄至備援記憶體與 orders.note)
 */
export async function markDriverArrived(orderId: string): Promise<boolean> {
  await hydrateOrdersFromRedisIfNeeded();
  const cached = memoryOrders.get(orderId);
  if (cached) {
    (cached as any).driver_arrived = true;
    if (!cached.note?.includes('[DRIVER_ARRIVED]')) {
      cached.note = (cached.note ? cached.note + ' ' : '') + '[DRIVER_ARRIVED]';
    }
    persistOrderToRedis(cached);
  }

  if (env.DATABASE_URL) {
    try {
      const sql = `
        UPDATE orders 
        SET note = COALESCE(note, '') || ' [DRIVER_ARRIVED]'
        WHERE id = $1 AND (note IS NULL OR note NOT LIKE '%[DRIVER_ARRIVED]%');
      `;
      await query(sql, [orderId]);
      return true;
    } catch (e: any) {
      console.warn('[Orders DB] 標記司機已到達失敗:', e.message);
    }
  }

  return true;
}

/**
 * 查詢司機目前正在執行的活躍訂單 (accepted / in_progress / picked_up)
 * 支援傳入 LINE User ID、車牌號碼 (如 CEQ-7710)、姓名 (如 Mike Wang) 或電話
 */
export async function getActiveOrderByDriverId(driverId: string): Promise<Order | null> {
  await hydrateOrdersFromRedisIfNeeded();
  // 1. 快速先查記憶體快取中是否有直接符合 driver_id 的活躍訂單 (過濾未到出車時間之預約單)
  for (const order of memoryOrders.values()) {
    if (
      order.driver_id === driverId &&
      (order.status === 'accepted' || (order as any).status === 'in_progress' || order.status === 'picked_up') &&
      !isFutureReservation(order)
    ) {
      return order;
    }
  }

  const searchIds = new Set<string>([driverId]);
  try {
    const driverPromise = (async () => {
      return (await getDriverById(driverId)) || (await findDriverByPhoneOrPlate(driverId));
    })();
    const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 800));
    const driver = await Promise.race([driverPromise, timeoutPromise]);
    if (driver) {
      if (driver.line_user_id) searchIds.add(driver.line_user_id);
      if (driver.plate_number) searchIds.add(driver.plate_number);
      if (driver.display_name) searchIds.add(driver.display_name);
    }
  } catch {}

  const idsArray = Array.from(searchIds);

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng
        FROM orders 
        WHERE driver_id = ANY($1::text[]) AND status IN ('accepted', 'in_progress', 'picked_up')
        ORDER BY created_at DESC;
      `;
      const res = await query<Order>(sql, [idsArray]);
      for (const row of res.rows) {
        if (!isFutureReservation(row)) {
          return row;
        }
      }
    } catch {
      // fallback
    }
  }

  // 記憶體備援查詢 (多身分解析)
  for (const order of memoryOrders.values()) {
    if (
      order.driver_id &&
      searchIds.has(order.driver_id) &&
      (order.status === 'accepted' || (order as any).status === 'in_progress' || order.status === 'picked_up') &&
      !isFutureReservation(order)
    ) {
      return order;
    }
  }

  return null;
}

/**
 * 查詢司機目前已接單但尚未到出車時間之「預約行程」清單
 */
export async function getScheduledOrdersByDriverId(driverId: string): Promise<Order[]> {
  await hydrateOrdersFromRedisIfNeeded();
  const searchIds = new Set<string>([driverId]);
  try {
    const driver = (await getDriverById(driverId)) || (await findDriverByPhoneOrPlate(driverId));
    if (driver) {
      if (driver.line_user_id) searchIds.add(driver.line_user_id);
      if (driver.plate_number) searchIds.add(driver.plate_number);
      if (driver.display_name) searchIds.add(driver.display_name);
    }
  } catch {}

  const idsArray = Array.from(searchIds);
  const scheduledOrders: Order[] = [];

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng
        FROM orders 
        WHERE driver_id = ANY($1::text[]) AND status = 'accepted'
        ORDER BY scheduled_time ASC NULLS LAST, created_at DESC;
      `;
      const res = await query<Order>(sql, [idsArray]);
      for (const row of res.rows) {
        if (isFutureReservation(row)) {
          scheduledOrders.push(row);
        }
      }
      return scheduledOrders;
    } catch {}
  }

  // 記憶體備援
  for (const order of memoryOrders.values()) {
    if (
      order.driver_id &&
      searchIds.has(order.driver_id) &&
      order.status === 'accepted' &&
      isFutureReservation(order)
    ) {
      scheduledOrders.push(order);
    }
  }

  return scheduledOrders.sort((a, b) => {
    const timeA = a.scheduled_time ? new Date(a.scheduled_time).getTime() : 0;
    const timeB = b.scheduled_time ? new Date(b.scheduled_time).getTime() : 0;
    return timeA - timeB;
  });
}

/**
 * 查詢乘客目前所有進行中的活躍訂單列表
 */
export async function getActiveOrdersByCustomerId(customerId: string): Promise<Order[]> {
  await hydrateOrdersFromRedisIfNeeded();
  const activeOrders: Order[] = [];

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT * FROM orders 
        WHERE customer_id = $1 AND status IN ('pending', 'dispatching', 'accepted', 'in_progress', 'picked_up')
        ORDER BY created_at DESC;
      `;
      const res = await query<Order>(sql, [customerId]);
      return res.rows;
    } catch {}
  }

  for (const order of memoryOrders.values()) {
    if (
      order.customer_id === customerId &&
      ['pending', 'dispatching', 'accepted', 'in_progress', 'picked_up'].includes(order.status)
    ) {
      activeOrders.push(order);
    }
  }

  return activeOrders;
}

/**
 * 查詢乘客目前正在進行中的活躍訂單 (即時單優先原則)
 */
export async function getActiveOrderByCustomerId(customerId: string): Promise<Order | null> {
  const orders = await getActiveOrdersByCustomerId(customerId);
  if (orders.length === 0) return null;
  if (orders.length === 1) return orders[0];

  // 即時單優先原則：若有非未來預約單（即時單或已到出車時間之訂單），以即時單優先！
  const instantOrder = orders.find((o) => !isFutureReservation(o));
  if (instantOrder) return instantOrder;

  return orders[0];
}

/**
 * 查詢特定經緯度半徑 (公里) 內正在派單 (dispatching) 的訂單
 */
export async function getNearbyOrders(
  lat: number,
  lng: number,
  radiusKm: number = 1.5
): Promise<Array<Order & { distance_to_driver_km: number }>> {
  await hydrateOrdersFromRedisIfNeeded();
  const result: Array<Order & { distance_to_driver_km: number }> = [];
  const isMockExpired = new Date() >= new Date('2026-11-12T19:00:00+08:00');

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng,
          (ST_Distance(pickup_geog, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) / 1000.0) as distance_to_driver_km
        FROM orders
        WHERE status = 'dispatching'
          AND pickup_geog IS NOT NULL
          AND ST_DWithin(pickup_geog, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3 * 1000)
          ${isMockExpired ? "AND NOT (note LIKE '%[MOCK_SIMULATION_20261112]%')" : ''}
        ORDER BY distance_to_driver_km ASC;
      `;
      const res = await query<Order & { distance_to_driver_km: number }>(sql, [lng, lat, radiusKm]);
      if (res.rows.length > 0) {
        return res.rows.map(r => ({
          ...r,
          distance_to_driver_km: Number(Number(r.distance_to_driver_km).toFixed(2)),
        }));
      }

      // 備援查詢：若設定之半徑內無訂單，擴大至生活圈派單中訂單 (按司機距離排序，上限 20 筆)
      const fallbackSql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng,
          (ST_Distance(pickup_geog, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) / 1000.0) as distance_to_driver_km
        FROM orders
        WHERE status = 'dispatching'
          AND pickup_geog IS NOT NULL
          ${isMockExpired ? "AND NOT (note LIKE '%[MOCK_SIMULATION_20261112]%')" : ''}
        ORDER BY distance_to_driver_km ASC
        LIMIT 20;
      `;
      const fallbackRes = await query<Order & { distance_to_driver_km: number }>(fallbackSql, [lng, lat]);
      if (fallbackRes.rows.length > 0) {
        return fallbackRes.rows.map(r => ({
          ...r,
          distance_to_driver_km: Number(Number(r.distance_to_driver_km).toFixed(2)),
        }));
      }
    } catch (err: any) {
      console.warn('[Orders DB] 附近訂單空間查詢失敗，使用記憶體空間計算:', err.message);
    }
  }

  // 記憶體備援空間計算 (Haversine Formula)
  const allMemoryActive: Array<Order & { distance_to_driver_km: number }> = [];
  for (const order of memoryOrders.values()) {
    if (order.status === 'dispatching' && order.pickup_lat && order.pickup_lng) {
      if (isMockExpired && (order.note?.includes('[MOCK_SIMULATION_20261112]') || order.id?.startsWith('mock-261112-'))) {
        continue;
      }
      const pLat = Number(order.pickup_lat);
      const pLng = Number(order.pickup_lng);
      // Haversine
      const R = 6371; // km
      const dLat = (pLat - lat) * (Math.PI / 180);
      const dLng = (pLng - lng) * (Math.PI / 180);
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat * (Math.PI / 180)) *
          Math.cos(pLat * (Math.PI / 180)) *
          Math.sin(dLng / 2) *
          Math.sin(dLng / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      const dist = Number((R * c).toFixed(2));

      const entry = {
        ...order,
        distance_to_driver_km: dist,
      };

      allMemoryActive.push(entry);
      if (dist <= radiusKm) {
        result.push(entry);
      }
    }
  }

  if (result.length > 0) {
    return result.sort((a, b) => a.distance_to_driver_km - b.distance_to_driver_km);
  }

  // 記憶體備援：半徑內無訂單時，回傳全部派單中訂單按距離排序 (上限 20 筆)
  return allMemoryActive.sort((a, b) => a.distance_to_driver_km - b.distance_to_driver_km).slice(0, 20);
}

/**
 * 查詢指定司機的過往歷史訂單 (上限 20 筆)
 * 支援傳入 LINE User ID、車牌號碼 (如 CEQ-7710)、姓名 (如 Mike Wang) 或電話
 */
export async function getOrdersByDriverId(driverId: string, limit: number = 50): Promise<Order[]> {
  await hydrateOrdersFromRedisIfNeeded();
  const searchIds = new Set<string>([driverId]);
  try {
    const driverPromise = (async () => {
      return (await getDriverById(driverId)) || (await findDriverByPhoneOrPlate(driverId));
    })();
    const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 800));
    const driver = await Promise.race([driverPromise, timeoutPromise]);
    if (driver) {
      if (driver.line_user_id) searchIds.add(driver.line_user_id);
      if (driver.plate_number) searchIds.add(driver.plate_number);
      if (driver.display_name) searchIds.add(driver.display_name);
    }
  } catch {}

  const idsArray = Array.from(searchIds);
  const merged = new Map<string, Order>();

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT *,
          ST_Y(pickup_geog::geometry) as pickup_lat,
          ST_X(pickup_geog::geometry) as pickup_lng,
          ST_Y(dropoff_geog::geometry) as dropoff_lat,
          ST_X(dropoff_geog::geometry) as dropoff_lng
        FROM orders
        WHERE driver_id = ANY($1::text[])
        ORDER BY created_at DESC
        LIMIT $2;
      `;
      const res = await query<Order>(sql, [idsArray, limit]);
      for (const row of res.rows) {
        merged.set(row.id, row);
      }
    } catch {
      // fallback
    }
  }

  for (const o of memoryOrders.values()) {
    if (o.driver_id && searchIds.has(o.driver_id)) {
      const existing = merged.get(o.id);
      if (!existing || o.status === 'done' || o.status === 'cancelled') {
        merged.set(o.id, o);
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, limit);
}

/**
 * 更新訂單備註 (同步寫入 DB 與記憶體備援)
 */
export async function updateOrderNote(orderId: string, note: string): Promise<void> {
  await hydrateOrdersFromRedisIfNeeded();
  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.note = note;
    persistOrderToRedis(mem);
  }
  if (env.DATABASE_URL) {
    try {
      await query(`UPDATE orders SET note = $1 WHERE id = $2;`, [note, orderId]);
    } catch {
      // fallback
    }
  }
}

/**
 * 更新訂單乘車人數 (供客人點選「補填 X 人」快捷按鈕時使用)
 */
export async function updateOrderPassengerCount(orderId: string, passengerCount: number): Promise<void> {
  await hydrateOrdersFromRedisIfNeeded();
  const safeCount = Math.max(1, Math.min(9, Math.round(passengerCount)));
  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.passenger_count = safeCount;
    persistOrderToRedis(mem);
  }
  if (env.DATABASE_URL) {
    try {
      await query(`UPDATE orders SET passenger_count = $1 WHERE id = $2;`, [safeCount, orderId]);
    } catch {
      // fallback
    }
  }
}

/**
 * 記錄預約單最後一次在司機群組廣播的時間戳
 */
export async function markReservationBroadcasted(orderId: string, now: Date = new Date()): Promise<void> {
  const order = await getOrderById(orderId);
  if (!order) return;

  const ts = now.getTime();
  (order as any).last_broadcast_at = ts;
  const mem = memoryOrders.get(orderId);
  if (mem) {
    (mem as any).last_broadcast_at = ts;
  }

  const baseNote = (order.note || '').replace(/\[LAST_BROADCAST:\d+\]/g, '').trim();
  const nextNote = `${baseNote} [LAST_BROADCAST:${ts}]`.trim();
  order.note = nextNote;
  await updateOrderNote(orderId, nextNote);
}

/**
 * 標記司機承接預約單後，等待司機點擊「我知道了」確認（1 小時內未按可由管理員重啟）
 */
export async function markReservationAwaitingDriverAck(orderId: string, now: Date = new Date()): Promise<void> {
  const order = await getOrderById(orderId);
  if (!order) return;

  const ts = now.getTime();
  (order as any).accepted_at = ts;
  (order as any).wait_driver_ack = true;
  (order as any).driver_acknowledged = false;

  const mem = memoryOrders.get(orderId);
  if (mem) {
    (mem as any).accepted_at = ts;
    (mem as any).wait_driver_ack = true;
    (mem as any).driver_acknowledged = false;
  }

  const baseNote = (order.note || '')
    .replace(/\[WAIT_DRIVER_ACK\]/g, '')
    .replace(/\[DRIVER_ACK\]/g, '')
    .replace(/\[ACCEPTED_AT:\d+\]/g, '')
    .replace(/\[ACK_AT:\d+\]/g, '')
    .replace(/\[ADMIN_ACK_ALERT_SENT\]/g, '')
    .trim();

  const nextNote = `${baseNote} [WAIT_DRIVER_ACK] [ACCEPTED_AT:${ts}]`.trim();
  order.note = nextNote;
  await updateOrderNote(orderId, nextNote);
}

/**
 * 司機點擊「我知道了」確認承接預約單
 */
export async function acknowledgeReservationOrder(
  orderId: string,
  driverId?: string,
  now: Date = new Date()
): Promise<{ success: boolean; reason?: 'not_found' | 'not_winner'; order?: Order }> {
  const order = await getOrderById(orderId);
  if (!order) {
    return { success: false, reason: 'not_found' };
  }

  if (driverId && order.driver_id && order.driver_id !== driverId) {
    return { success: false, reason: 'not_winner', order };
  }

  const ts = now.getTime();
  (order as any).driver_acknowledged = true;
  (order as any).wait_driver_ack = false;

  const mem = memoryOrders.get(orderId);
  if (mem) {
    (mem as any).driver_acknowledged = true;
    (mem as any).wait_driver_ack = false;
  }

  const baseNote = (order.note || '')
    .replace(/\[WAIT_DRIVER_ACK\]/g, '')
    .replace(/\[DRIVER_ACK\]/g, '')
    .replace(/\[ACK_AT:\d+\]/g, '')
    .trim();

  const nextNote = `${baseNote} [DRIVER_ACK] [ACK_AT:${ts}]`.trim();
  order.note = nextNote;
  await updateOrderNote(orderId, nextNote);

  return { success: true, order };
}

/**
 * 將未確認之預約單重置為 pending 並清除原司機與出價，供管理員重啟派單尋找其他司機
 */
export async function resetOrderToPendingForRedispatch(orderId: string): Promise<Order | null> {
  const order = await getOrderById(orderId);
  if (!order) return null;

  const cleanNote = (order.note || '')
    .replace(/\[WAIT_DRIVER_ACK\]/g, '')
    .replace(/\[DRIVER_ACK\]/g, '')
    .replace(/\[ACCEPTED_AT:\d+\]/g, '')
    .replace(/\[ACK_AT:\d+\]/g, '')
    .replace(/\[ADMIN_ACK_ALERT_SENT\]/g, '')
    .replace(/\[LAST_BROADCAST:\d+\]/g, '')
    .replace(/\[REMINDER_SENT\]/g, '')
    .trim();

  order.status = 'pending';
  order.driver_id = null;
  order.note = cleanNote;
  delete (order as any).accepted_at;
  delete (order as any).wait_driver_ack;
  delete (order as any).driver_acknowledged;
  delete (order as any).last_broadcast_at;
  delete (order as any).reminder_sent;

  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.status = 'pending';
    mem.driver_id = null;
    mem.note = cleanNote;
    delete (mem as any).accepted_at;
    delete (mem as any).wait_driver_ack;
    delete (mem as any).driver_acknowledged;
    delete (mem as any).last_broadcast_at;
    delete (mem as any).reminder_sent;
    persistOrderToRedis(mem);
  }

  if (env.DATABASE_URL) {
    try {
      await query(
        `UPDATE orders SET status = 'pending', driver_id = NULL, note = $1 WHERE id = $2;`,
        [cleanNote, orderId]
      );
    } catch {
      // fallback
    }
  }

  await clearBidsByOrderId(orderId);
  return order;
}

/**
 * 查詢乘客目前所有進行中的「預約單」列表（供 1:1 OA「我的預約」查詢）
 */
export async function getActiveReservationOrdersByCustomerId(
  customerId: string,
  now: Date = new Date()
): Promise<Order[]> {
  const allActive = await getActiveOrdersByCustomerId(customerId);
  const reservations = allActive.filter((o) => isReservationOrder(o, now));
  return reservations.sort((a, b) => {
    const tA = getScheduledDate(a, now)?.getTime() || 0;
    const tB = getScheduledDate(b, now)?.getTime() || 0;
    return tA - tB;
  });
}

/**
 * 查詢所有已超過 1 小時未按「我知道了」之預約單（供管理員查詢或重啟）
 */
export async function getUnacknowledgedReservationOrders(now: Date = new Date()): Promise<Order[]> {
  const candidates: Order[] = [];

  if (env.DATABASE_URL) {
    try {
      const res = await query<Order>(
        `SELECT * FROM orders WHERE status = 'accepted' AND scheduled_time IS NOT NULL;`
      );
      for (const r of res.rows) {
        if (canAdminReopenUnacknowledgedReservation(r, now)) {
          candidates.push(r);
        }
      }
    } catch {}
  }

  for (const order of memoryOrders.values()) {
    if (canAdminReopenUnacknowledgedReservation(order, now)) {
      if (!candidates.some((c) => c.id === order.id)) {
        candidates.push(order);
      }
    }
  }

  return candidates;
}

/**
 * 判斷乘客是否提供了「詳細下車地址」
 * - 若為空白、佔位字眼（如：上車後說明、未定），或僅有廣泛縣市/行政區名稱（如：台北市、信義區、新北市板橋區）而無路名/地標，視為無詳細下車地址
 */
export function isDetailedDropoffAddress(dropoffAddress?: string | null): boolean {
  if (!dropoffAddress || typeof dropoffAddress !== 'string') return false;
  const trimmed = dropoffAddress.trim();
  if (!trimmed) return false;

  if (
    /^(無|未填|未定|待定|未知|不確定|免填|上車後說明|乘客上車後說明|乘客指定地點|上車告知|上車再說|車上說|車上告知|司機決定|隨便)$/i.test(
      trimmed
    )
  ) {
    return false;
  }

  // 移除純縣市、純行政區與籠統詞彙後，檢查是否仍有具體路名、門牌或地標名稱
  const stripped = trimmed
    .replace(
      /([台臺]北市|新北市|桃園市|基隆市|新竹市|新竹縣|[台臺]中市|[台臺]南市|高雄市|[台臺]北|新北|桃園|基隆|新竹|[台臺]中|[台臺]南|高雄)/g,
      ''
    )
    .replace(
      /(信義|大安|中山|松山|內湖|士林|北投|萬華|中正|大同|文山|南港|板橋|中和|永和|新莊|三重|新店|土城|蘆洲|汐止|淡水|林口|八里|五股|泰山|樹林|鶯歌|三峽|瑞芳|龜山|蘆竹|大園|中壢|平鎮|八德|楊梅|龍潭)[區鄉鎮市]?/g,
      ''
    )
    .replace(/(市區|附近|周邊|週邊|一帶)/g, '')
    .trim();

  if (!stripped) return false;
  return true;
}

/**
 * 計算訂單預設車資金額
 * - 若使用者沒有詳細下車地址，回傳 null（接單不顯示金額，待司機回報下車時必填）
 * - 若有詳細下車地址且已有 fare 則使用 fare，否則依里程估算
 */
export function getOrderDefaultFare(order: {
  dropoff_address?: string | null;
  fare?: number | string | null;
  distance_km?: number | string | null;
}): number | null {
  if (!isDetailedDropoffAddress(order.dropoff_address)) {
    return null;
  }
  const f = Number(order.fare);
  if (f && !isNaN(f) && f > 0) {
    return Math.round(f);
  }
  const d = Number(order.distance_km);
  if (d && !isNaN(d) && d > 0) {
    if (d <= 3) return 120;
    return Math.round(50 + d * 20);
  }
  return null;
}

/**
 * 確認或調整訂單金額並正式結單 (status = 'done')
 * 若訂單無詳細下車地址且未傳入有效 finalFare，將回傳 null（要求司機必填金額）
 */
export async function completeOrderWithFare(
  orderId: string,
  finalFare?: number | null,
  adjustNote?: string | null
): Promise<Order | null> {
  const order = await getOrderById(orderId);
  if (!order) return null;

  const resolvedFare =
    finalFare !== undefined && finalFare !== null && !isNaN(Number(finalFare)) && Number(finalFare) > 0
      ? Math.round(Number(finalFare))
      : getOrderDefaultFare(order);

  if (resolvedFare === null || resolvedFare <= 0) {
    return null;
  }

  const trimmedNote = adjustNote?.trim() || '';
  const baseNote = (order.note || '').replace(/\[金額調整備註:[^\]]*\]/g, '').trim();
  const nextNote = trimmedNote
    ? `${baseNote} [金額調整備註: ${trimmedNote}]`.trim()
    : baseNote;

  const now = new Date();
  order.status = 'done';
  order.completed_at = now;
  order.fare = resolvedFare;
  order.note = nextNote;
  if (trimmedNote) {
    (order as any).adjust_note = trimmedNote;
  }

  const mem = memoryOrders.get(orderId);
  if (mem) {
    mem.status = 'done';
    mem.completed_at = now;
    mem.fare = resolvedFare;
    mem.note = nextNote;
    if (trimmedNote) {
      (mem as any).adjust_note = trimmedNote;
    }
    persistOrderToRedis(mem);
  } else {
    memoryOrders.set(orderId, order);
    persistOrderToRedis(order);
  }

  if (env.DATABASE_URL) {
    try {
      await query(
        `UPDATE orders SET status = 'done', completed_at = now(), fare = $1, note = $2 WHERE id = $3;`,
        [resolvedFare, nextNote, orderId]
      );
    } catch {
      // fallback
    }
  }

  return order;
}

export interface TodayOrderSummary extends Order {
  driver_name?: string | null;
  driver_plate?: string | null;
}

/**
 * 取得指定日期在台北時區 (Asia/Taipei) 的 YYYY-MM-DD 字串
 */
export function getTaipeiDateKey(date: Date | string | number): string {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * 取得「當日訂單」列表（台北時區，包含今日建立之訂單，以及預約時間落在今日的預約單）
 * 合併 PostgreSQL 與記憶體備援快取，並補上接單司機姓名與車牌，依建立時間由新到舊排序。
 */
export async function getTodayOrders(targetDate: Date = new Date()): Promise<TodayOrderSummary[]> {
  await hydrateOrdersFromRedisIfNeeded();
  const todayKey = getTaipeiDateKey(targetDate);
  const merged = new Map<string, TodayOrderSummary>();

  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT
          o.*,
          ST_Y(o.pickup_geog::geometry) as pickup_lat,
          ST_X(o.pickup_geog::geometry) as pickup_lng,
          ST_Y(o.dropoff_geog::geometry) as dropoff_lat,
          ST_X(o.dropoff_geog::geometry) as dropoff_lng,
          d.display_name as driver_name,
          d.plate_number as driver_plate
        FROM orders o
        LEFT JOIN drivers d ON o.driver_id = d.line_user_id
        WHERE (o.created_at AT TIME ZONE 'Asia/Taipei')::date = $1::date
           OR (o.scheduled_time IS NOT NULL AND (o.scheduled_time AT TIME ZONE 'Asia/Taipei')::date = $1::date)
        ORDER BY o.created_at DESC
        LIMIT 120;
      `;
      const result = await query<TodayOrderSummary>(sql, [todayKey]);
      for (const row of result.rows) {
        merged.set(row.id, row);
      }
    } catch (err: any) {
      console.warn('[DB Fallback] getTodayOrders 改用記憶體快取:', err.message);
    }
  }

  for (const ord of memoryOrders.values()) {
    const createdKey = ord.created_at ? getTaipeiDateKey(ord.created_at) : '';
    const scheduledDate = getScheduledDate(ord);
    const scheduledKey = scheduledDate ? getTaipeiDateKey(scheduledDate) : '';
    if (createdKey !== todayKey && scheduledKey !== todayKey) {
      continue;
    }

    const existing = merged.get(ord.id);
    if (!existing) {
      let driverName: string | null = null;
      let driverPlate: string | null = null;
      if (ord.driver_id) {
        try {
          const drv = await getDriverById(ord.driver_id);
          driverName = drv?.display_name || null;
          driverPlate = drv?.plate_number || null;
        } catch {
          // ignore
        }
      }
      merged.set(ord.id, {
        ...ord,
        driver_name: driverName,
        driver_plate: driverPlate,
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tb - ta;
  });
}
