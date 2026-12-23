import { query } from '../index.js';
import { env } from '../../config/env.js';
import { DispatchBid } from '../../types/dispatch.js';
import { memoryOrders } from './orders.js';
import { calculateHaversineDistance } from '../../services/fare-calculator.js';

export interface SubmitBidParams {
  orderId: string;
  driverId: string;
  lat: number;
  lng: number;
  etaMinutes?: number | null;
  useCompensationPoint?: boolean;
}

// 記憶體備援出價儲存
const memoryBids = new Map<string, DispatchBid[]>();

export async function insertBid(params: SubmitBidParams): Promise<DispatchBid> {
  if (env.DATABASE_URL) {
    try {
      const sql = `
        INSERT INTO dispatch_bids (
          order_id,
          driver_id,
          driver_geog,
          distance_to_pickup_km,
          eta_minutes,
          bid_at
        )
        SELECT
          $1,
          $2,
          driver_pt,
          ST_Distance(driver_pt, o.pickup_geog) / 1000.0,
          $5,
          now()
        FROM 
          (SELECT ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography AS driver_pt) pt,
          orders o
        WHERE o.id = $1 AND o.status = 'dispatching'
        ON CONFLICT (order_id, driver_id) 
        DO UPDATE SET
          driver_geog = EXCLUDED.driver_geog,
          distance_to_pickup_km = EXCLUDED.distance_to_pickup_km,
          eta_minutes = EXCLUDED.eta_minutes,
          bid_at = now()
        RETURNING id, order_id, driver_id, distance_to_pickup_km, eta_minutes, bid_at;
      `;

      const values = [
        params.orderId,
        params.driverId,
        params.lng,
        params.lat,
        params.etaMinutes ?? null,
      ];

      const res = await query<DispatchBid>(sql, values);
      if (res && res.rows && res.rows.length > 0) {
        const bid = res.rows[0];
        const existing = memoryBids.get(params.orderId) || [];
        memoryBids.set(params.orderId, [...existing.filter(b => b.driver_id !== params.driverId), bid]);
        return bid;
      }
      if (res && res.rows && res.rows.length === 0) {
        // 檢查該訂單是否在 DB 中已非 dispatching（例如已被補單點數搶先結單）
        const statusRes = await query<{ status: string }>('SELECT status FROM orders WHERE id = $1;', [params.orderId]);
        if (statusRes && statusRes.rows && statusRes.rows.length > 0) {
          const currentStatus = statusRes.rows[0].status;
          if (currentStatus !== 'dispatching') {
            throw new Error(`此訂單已由其他司機中單承接 (Order is not in dispatching state: ${currentStatus})`);
          }
        }
      }
    } catch (dbErr: any) {
      if (dbErr?.message?.includes('is not in dispatching state')) {
        throw dbErr;
      }
      console.warn('[Bids DB] PostgreSQL 寫入出價失敗，切換至備援存儲:', dbErr.message);
    }
  }

  // 備援儲存：依實際 GPS 座標以 Haversine 計算與上車點距離（公里），不再寫死 1.5km
  const memOrder = memoryOrders.get(params.orderId);
  let computedDistanceKm = 1.5;
  if (
    memOrder &&
    memOrder.pickup_lat != null &&
    memOrder.pickup_lng != null &&
    Number.isFinite(params.lat) &&
    Number.isFinite(params.lng)
  ) {
    const meters = calculateHaversineDistance(
      params.lat,
      params.lng,
      Number(memOrder.pickup_lat),
      Number(memOrder.pickup_lng)
    );
    computedDistanceKm = Math.round((meters / 1000) * 1000) / 1000;
  }

  const newBid: DispatchBid = {
    id: 'bid-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
    order_id: params.orderId,
    driver_id: params.driverId,
    distance_to_pickup_km: computedDistanceKm,
    eta_minutes: params.etaMinutes ?? 5,
    bid_at: new Date(),
  };

  const currentList = memoryBids.get(params.orderId) || [];
  const updatedList = [...currentList.filter(b => b.driver_id !== params.driverId), newBid];
  memoryBids.set(params.orderId, updatedList);

  return newBid;
}

export async function getBidsByOrderId(orderId: string): Promise<DispatchBid[]> {
  if (env.DATABASE_URL) {
    try {
      const sql = `
        SELECT id, order_id, driver_id, distance_to_pickup_km, eta_minutes, bid_at
        FROM dispatch_bids
        WHERE order_id = $1
        ORDER BY distance_to_pickup_km ASC;
      `;
      const res = await query<DispatchBid>(sql, [orderId]);
      if (res && res.rows && res.rows.length > 0) {
        // 合併 memoryBids 確保完整
        const memBids = memoryBids.get(orderId) || [];
        const dbDriverIds = new Set(res.rows.map(r => r.driver_id));
        const extraMemBids = memBids.filter(b => !dbDriverIds.has(b.driver_id));
        return [...res.rows, ...extraMemBids];
      }
    } catch {
      // fallback
    }
  }

  const memList = memoryBids.get(orderId) || [];
  return [...memList].sort((a, b) => {
    const distA = a.distance_to_pickup_km ?? Number.POSITIVE_INFINITY;
    const distB = b.distance_to_pickup_km ?? Number.POSITIVE_INFINITY;
    if (distA !== distB) return distA - distB;
    return new Date(a.bid_at).getTime() - new Date(b.bid_at).getTime();
  });
}

export async function clearBidsByOrderId(orderId: string): Promise<void> {
  memoryBids.delete(orderId);
  if (env.DATABASE_URL) {
    try {
      await query(`DELETE FROM dispatch_bids WHERE order_id = $1;`, [orderId]);
    } catch {
      // fallback
    }
  }
}
