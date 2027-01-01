import { query } from '../index.js';
import { env } from '../../config/env.js';
import { DriverCandidate } from '../../types/dispatch.js';
import { getBidsByOrderId } from './bids.js';
import { memoryOrders, persistOrderToRedis } from './orders.js';

/**
 * 依據 SPEC 6.2 與 schema.sql (範例 A) 邏輯挑選中單司機：
 * 1. 計算司機與上車點之 PostGIS ST_Distance
 * 2. 檢查 driver_rewards 是否有有效之 long_ride_priority (status = 'active' AND earned_priority_until > now())
 * 3. 排序規則：優先權 DESC, 距離 ASC
 */
export async function findWinnerDriver(orderId: string): Promise<DriverCandidate | null> {
  try {
    const sql = `
      SELECT 
        b.driver_id,
        ST_Distance(b.driver_geog, o.pickup_geog) as distance_meters,
        EXISTS (
          SELECT 1 FROM driver_rewards r
          WHERE r.driver_id = b.driver_id
            AND r.reward_type = 'long_ride_priority'
            AND r.status = 'active'
            AND r.earned_priority_until > now()
        ) AS has_long_ride_priority
      FROM dispatch_bids b
      JOIN orders o ON o.id = b.order_id
      WHERE b.order_id = $1
      ORDER BY
        has_long_ride_priority DESC,
        distance_meters ASC
      LIMIT 1;
    `;

    const res = await query<{
      driver_id: string;
      distance_meters: string | number;
      has_long_ride_priority: boolean;
    }>(sql, [orderId]);

    if (res && res.rows && res.rows.length > 0) {
      const row = res.rows[0];
      return {
        driver_id: row.driver_id,
        distance_meters: Number(row.distance_meters),
        has_long_ride_priority: Boolean(row.has_long_ride_priority),
      };
    }
    if (res && res.rows && res.rows.length === 0) {
      // 資料庫已連線但查無資料，檢查是否有出價紀錄（例如記憶體出價）
      const bids = await getBidsByOrderId(orderId);
      if (bids.length === 0) return null;
      // 若有出價紀錄，進入下方備援評選
    }
  } catch (err: any) {
    console.warn('[Dispatch DB] PostgreSQL 評選 Winner 失敗，使用備援評選:', err.message);
  }

  // 備援評選 (從 memoryBids 依距離最近優先、同距離先出價優先挑選)
  const bids = await getBidsByOrderId(orderId);
  if (bids.length === 0) return null;

  const sortedBids = [...bids].sort((a, b) => {
    const distA = a.distance_to_pickup_km ?? Number.POSITIVE_INFINITY;
    const distB = b.distance_to_pickup_km ?? Number.POSITIVE_INFINITY;
    if (distA !== distB) return distA - distB;
    return new Date(a.bid_at).getTime() - new Date(b.bid_at).getTime();
  });

  const best = sortedBids[0];
  return {
    driver_id: best.driver_id,
    distance_meters: (best.distance_to_pickup_km ?? 1.5) * 1000,
    has_long_ride_priority: false,
  };
}

/**
 * 原子指派中單司機 (SPEC 6.2 & 8 安全需求)
 * UPDATE orders SET status='accepted', driver_id=$1, accepted_at=now()
 * WHERE id=$2 AND status='dispatching'
 * 嚴格檢查 rowCount === 1，只有剛好影響 1 筆才算成功。
 */
export async function atomicallyAssignDriver(
  orderId: string,
  winnerDriverId: string
): Promise<boolean> {
  try {
    const sql = `
      UPDATE orders 
      SET status = 'accepted',
          driver_id = $1,
          accepted_at = now()
      WHERE id = $2 AND status = 'dispatching';
    `;

    const res = await query(sql, [winnerDriverId, orderId]);
    if (res && typeof res.rowCount === 'number') {
      if (res.rowCount === 1) {
        // 同步更新記憶體快取（不 await DB 讀取，避免併發視窗）
        const cached = memoryOrders.get(orderId);
        if (cached) {
          cached.status = 'accepted';
          cached.driver_id = winnerDriverId;
          cached.accepted_at = new Date();
          persistOrderToRedis(cached);
        }
        return true;
      }

      // rowCount === 0：DB 已正常執行原子鎖。
      // 若記憶體中不存在該訂單，或訂單存在於 DB（已被其他司機承接/取消），嚴格回傳 false 防止雙重指派。
      const memOrder = memoryOrders.get(orderId);
      if (!memOrder) {
        return false;
      }
      try {
        const checkRes = await query<{ status: string }>('SELECT status FROM orders WHERE id = $1;', [orderId]);
        if (checkRes && checkRes.rows && checkRes.rows.length > 0) {
          memOrder.status = checkRes.rows[0].status as any;
          return false;
        }
      } catch {
        // 安全降級：DB 查詢瞬間異常時寧可拒絕，絕不允許雙重指派
        return false;
      }
      // 僅在 DB 確認完全查無此訂單（純記憶體模擬訂單）時，才允許走下方同步記憶體指派
    }
  } catch (err: any) {
    console.warn('[Dispatch DB] 原子指派資料庫執行失敗，切換記憶體模式:', err.message);
  }

  // 純記憶體模式：同步檢查並鎖定狀態（單執行緒內無 await，確保嚴格互斥）
  const order = memoryOrders.get(orderId);
  if (order && (order.status === 'dispatching' || order.status === 'pending')) {
    order.status = 'accepted';
    order.driver_id = winnerDriverId;
    order.accepted_at = new Date();
    persistOrderToRedis(order);
    return true;
  }
  return false;
}

/**
 * 收集視窗結束且無人接單時，原子轉為 no_driver
 */
export async function markOrderNoDriver(orderId: string): Promise<boolean> {
  if (env.DATABASE_URL) {
    try {
      const sql = `
        UPDATE orders 
        SET status = 'no_driver'
        WHERE id = $1 AND status = 'dispatching';
      `;

      const res = await query(sql, [orderId]);
      if (typeof res.rowCount === 'number') {
        if (res.rowCount === 1) {
          const cached = memoryOrders.get(orderId);
          if (cached) {
            cached.status = 'no_driver';
            persistOrderToRedis(cached);
          }
          return true;
        }
        const memOrder = memoryOrders.get(orderId);
        if (!memOrder) return false;
        try {
          const checkRes = await query<{ status: string }>('SELECT status FROM orders WHERE id = $1;', [orderId]);
          if (checkRes && checkRes.rows && checkRes.rows.length > 0) {
            memOrder.status = checkRes.rows[0].status as any;
            return false;
          }
        } catch {
          return false;
        }
      }
    } catch {
      // fallback
    }
  }

  const order = memoryOrders.get(orderId);
  if (order && order.status === 'dispatching') {
    order.status = 'no_driver';
    persistOrderToRedis(order);
    return true;
  }
  return false;
}
