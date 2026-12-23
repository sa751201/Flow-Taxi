import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DispatchEngine } from '../../src/services/dispatch-engine.js';
import { MemoryDispatchTimer } from '../../src/services/timer/memory-timer.js';
import { memoryOrders } from '../../src/db/queries/orders.js';
import { clearBidsByOrderId, getBidsByOrderId } from '../../src/db/queries/bids.js';
import { atomicallyAssignDriver, findWinnerDriver } from '../../src/db/queries/dispatch.js';
import * as driverQueries from '../../src/db/queries/drivers.js';
import * as db from '../../src/db/index.js';

// 台北 101 上車點 (25.0339, 121.5644)，8 位司機故意打亂距離順序（最近的排第 6 位）
const DRIVERS = [
  { id: 'c_d1', lat: 25.0520, lng: 121.5430, eta: 10 }, // ~2.95 km
  { id: 'c_d2', lat: 25.0410, lng: 121.5510, eta: 6 },  // ~1.57 km
  { id: 'c_d3', lat: 25.0250, lng: 121.5720, eta: 5 },  // ~1.25 km
  { id: 'c_d4', lat: 25.0600, lng: 121.5800, eta: 12 }, // ~3.30 km
  { id: 'c_d5', lat: 25.0390, lng: 121.5680, eta: 4 },  // ~0.67 km
  { id: 'c_d6', lat: 25.0350, lng: 121.5650, eta: 2 },  // ~0.14 km (最近!)
  { id: 'c_d7', lat: 25.0180, lng: 121.5390, eta: 11 }, // ~3.11 km
  { id: 'c_d8', lat: 25.0310, lng: 121.5590, eta: 3 },  // ~0.63 km
];

describe('8-Driver High-Concurrency Dispatch Tests', () => {
  let timer: MemoryDispatchTimer;
  const createdOrderIds: string[] = [];

  beforeEach(() => {
    timer = new MemoryDispatchTimer();
  });

  afterEach(async () => {
    await timer.close();
    for (const id of createdOrderIds) {
      await clearBidsByOrderId(id);
      memoryOrders.delete(id);
    }
    createdOrderIds.length = 0;
    vi.restoreAllMocks();
  });

  it('情境 1：8 位司機同毫秒搶單（備援模式）應以實際 GPS 距離選出最近司機，且首位通知僅觸發 1 次', async () => {
    const orderId = 'test-8-normal-' + Date.now();
    createdOrderIds.push(orderId);
    memoryOrders.set(orderId, {
      id: orderId,
      customer_id: 'cust-1',
      service_type: 'city',
      pickup_address: '台北101',
      pickup_lat: 25.0339,
      pickup_lng: 121.5644,
      passenger_count: 2,
      status: 'dispatching',
      created_at: new Date(),
    });

    // 模擬無 PostgreSQL 連線（純記憶體備援模式）
    vi.spyOn(db, 'query').mockRejectedValue(new Error('DB_OFFLINE'));

    const onFirstBidder = vi.fn().mockResolvedValue(undefined);
    const onOrderResolved = vi.fn().mockResolvedValue(undefined);
    const engine = new DispatchEngine({
      timer,
      windowDurationSeconds: 30,
      onFirstBidder,
      onOrderResolved,
    });

    const bidResults = await Promise.all(
      DRIVERS.map((d) =>
        engine.submitBid({
          orderId,
          driverId: d.id,
          lat: d.lat,
          lng: d.lng,
          etaMinutes: d.eta,
          useCompensationPoint: false,
        })
      )
    );

    expect(bidResults).toHaveLength(8);
    // 嚴格僅 1 位司機標記為 isFirstBidder，且 onFirstBidder 僅觸發 1 次
    expect(bidResults.filter((b) => b.isFirstBidder)).toHaveLength(1);
    expect(onFirstBidder).toHaveBeenCalledTimes(1);

    // 確認距離由 Haversine 真實計算且已排序（最近的 c_d6 約 0.136 km 排第一）
    const bids = await getBidsByOrderId(orderId);
    expect(bids).toHaveLength(8);
    expect(bids[0].driver_id).toBe('c_d6');
    expect(bids[0].distance_to_pickup_km).toBeLessThan(0.2);

    const winner = await findWinnerDriver(orderId);
    expect(winner?.driver_id).toBe('c_d6');

    const resolved = await engine.closeDispatchWindow(orderId);
    expect(resolved.status).toBe('assigned');
    expect(resolved.winnerDriverId).toBe('c_d6');
    expect(resolved.distanceMeters).toBeLessThan(200);

    await engine.close();
  });

  it('情境 2 & 3：8 人搶單且 3 位同時使用補單點數（含 PG 非同步延遲），僅 1 人中單扣點、其餘補單者拋錯且乘客不被洗版', async () => {
    const orderId = 'test-8-comp-pg-' + Date.now();
    createdOrderIds.push(orderId);
    memoryOrders.set(orderId, {
      id: orderId,
      customer_id: 'cust-comp',
      service_type: 'city',
      pickup_address: '台北101',
      pickup_lat: 25.0339,
      pickup_lng: 121.5644,
      passenger_count: 1,
      status: 'dispatching',
      created_at: new Date(),
    });

    // 模擬 PostgreSQL 原子鎖 + 10ms 網路延遲
    let pgStatus = 'dispatching';
    let pgWinner: string | null = null;
    vi.spyOn(db, 'query').mockImplementation(async (sql: string, params?: any[]) => {
      if (sql.includes('UPDATE orders') && sql.includes("status = 'accepted'")) {
        await new Promise((r) => setTimeout(r, 10));
        if (pgStatus === 'dispatching') {
          pgStatus = 'accepted';
          pgWinner = params?.[0];
          return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
      }
      if (sql.includes('SELECT status FROM orders')) {
        return { rows: [{ status: pgStatus }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
      }
      throw new Error('DB_OFFLINE_FOR_OTHER_QUERIES');
    });

    const consumeSpy = vi
      .spyOn(driverQueries, 'consumeDriverCompensationPoint')
      .mockResolvedValue({ success: true, remainingPoints: 0 });
    const onFirstBidder = vi.fn().mockResolvedValue(undefined);
    const onOrderResolved = vi.fn().mockResolvedValue(undefined);

    const engine = new DispatchEngine({
      timer,
      windowDurationSeconds: 30,
      onFirstBidder,
      onOrderResolved,
    });

    const compDrivers = new Set(['c_d1', 'c_d3', 'c_d6']);
    const settled = await Promise.allSettled(
      DRIVERS.map((d) =>
        engine.submitBid({
          orderId,
          driverId: d.id,
          lat: d.lat,
          lng: d.lng,
          etaMinutes: d.eta,
          useCompensationPoint: compDrivers.has(d.id),
        })
      )
    );

    const compOutcomes = DRIVERS.map((d, idx) => ({ id: d.id, isComp: compDrivers.has(d.id), outcome: settled[idx] }))
      .filter((x) => x.isComp);

    const compWinners = compOutcomes.filter(
      (x) => x.outcome.status === 'fulfilled' && x.outcome.value.instantWon === true
    );
    const compRejected = compOutcomes.filter((x) => x.outcome.status === 'rejected');

    // 嚴格僅 1 位補單司機中單，另外 2 位補單司機必須拋錯（不可假成功 HTTP 200）
    expect(compWinners).toHaveLength(1);
    expect(compRejected).toHaveLength(2);
    expect(compWinners[0].id).toBe(pgWinner);

    // 補單點數嚴格僅扣除 1 次，且僅呼叫 1 次 onOrderResolved
    expect(consumeSpy).toHaveBeenCalledTimes(1);
    expect(consumeSpy).toHaveBeenCalledWith(pgWinner);
    expect(onOrderResolved).toHaveBeenCalledTimes(1);

    // 乘客絕不可收到超過 1 次「已有司機接單媒合中」通知
    expect(onFirstBidder.mock.calls.length).toBeLessThanOrEqual(1);

    await engine.close();
  });

  it('情境 3B：PostgreSQL 原子鎖 rowCount=0 時即使伴隨讀取異常，絕不可降級到記憶體造成雙重中單', async () => {
    const orderId = 'test-pg-strict-lock-' + Date.now();
    createdOrderIds.push(orderId);
    memoryOrders.set(orderId, {
      id: orderId,
      customer_id: 'cust-lock',
      service_type: 'city',
      pickup_address: '台北101',
      passenger_count: 1,
      status: 'dispatching',
      created_at: new Date(),
    });

    let pgStatus = 'dispatching';
    let selectCount = 0;
    vi.spyOn(db, 'query').mockImplementation(async (sql: string) => {
      if (sql.includes('UPDATE orders')) {
        await new Promise((r) => setTimeout(r, 10));
        if (pgStatus === 'dispatching') {
          pgStatus = 'accepted';
          return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
      }
      if (sql.includes('SELECT status FROM orders')) {
        selectCount++;
        await new Promise((r) => setTimeout(r, selectCount === 1 ? 25 : 5));
        throw new Error('transient read timeout');
      }
      return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] };
    });

    const [r1, r2, r3] = await Promise.all([
      atomicallyAssignDriver(orderId, 'c_d1'),
      atomicallyAssignDriver(orderId, 'c_d3'),
      atomicallyAssignDriver(orderId, 'c_d6'),
    ]);

    expect([r1, r2, r3].filter(Boolean)).toHaveLength(1);
    expect(r1).toBe(true);
    expect(r2).toBe(false);
    expect(r3).toBe(false);
  });

  it('情境 4：同一位司機連點 3 次應去重且首位通知只觸發 1 次', async () => {
    const orderId = 'test-double-tap-' + Date.now();
    createdOrderIds.push(orderId);
    memoryOrders.set(orderId, {
      id: orderId,
      customer_id: 'cust-tap',
      service_type: 'city',
      pickup_address: '台北車站',
      pickup_lat: 25.0478,
      pickup_lng: 121.517,
      passenger_count: 1,
      status: 'dispatching',
      created_at: new Date(),
    });

    vi.spyOn(db, 'query').mockRejectedValue(new Error('DB_OFFLINE'));
    const onFirstBidder = vi.fn().mockResolvedValue(undefined);
    const engine = new DispatchEngine({ timer, windowDurationSeconds: 30, onFirstBidder });

    const taps = await Promise.all([1, 2, 3].map(() =>
      engine.submitBid({
        orderId,
        driverId: 'c_d1',
        lat: 25.052,
        lng: 121.543,
        etaMinutes: 5,
      })
    ));

    expect(taps.filter((t) => t.isFirstBidder)).toHaveLength(1);
    expect(onFirstBidder).toHaveBeenCalledTimes(1);
    const bids = await getBidsByOrderId(orderId);
    expect(bids).toHaveLength(1);

    await engine.close();
  });

  it('情境 5：未啟動計時器的預約單（模擬單或重啟後訂單）收到出價時應自動補啟倒數視窗並準時結單通知', async () => {
    vi.useFakeTimers();
    const orderId = 'test-res-auto-timer-' + Date.now();
    createdOrderIds.push(orderId);
    memoryOrders.set(orderId, {
      id: orderId,
      customer_id: 'mock_cust_res',
      service_type: 'city',
      pickup_address: '板橋大遠百',
      pickup_lat: 25.0135,
      pickup_lng: 121.4665,
      dropoff_address: '內湖科技園區',
      passenger_count: 2,
      scheduled_time: new Date(Date.now() + 3 * 60 * 60 * 1000),
      status: 'dispatching',
      created_at: new Date(),
    });

    vi.spyOn(db, 'query').mockRejectedValue(new Error('DB_OFFLINE'));
    const onOrderResolved = vi.fn().mockResolvedValue(undefined);
    const engine = new DispatchEngine({
      timer,
      windowDurationSeconds: 5,
      onOrderResolved,
    });

    // 確認一開始確實沒有計時器
    expect(timer.isWindowActive(orderId)).toBe(false);

    await engine.submitBid({
      orderId,
      driverId: 'c_d6',
      lat: 25.014,
      lng: 121.467,
      etaMinutes: 5,
    });

    // 收到出價後應自動補啟計時器
    expect(timer.isWindowActive(orderId)).toBe(true);

    // 快轉 5 秒，應自動結單並觸發 onOrderResolved 通知中單司機
    await vi.advanceTimersByTimeAsync(5000);
    expect(onOrderResolved).toHaveBeenCalledTimes(1);
    expect(onOrderResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId,
        status: 'assigned',
        winnerDriverId: 'c_d6',
      })
    );

    await engine.close();
    vi.useRealTimers();
  });
});
