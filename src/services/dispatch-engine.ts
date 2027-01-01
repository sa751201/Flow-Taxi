import { randomInt } from 'crypto';
import { env } from '../config/env.js';
import { DispatchTimer } from './timer/timer-interface.js';
import { MemoryDispatchTimer } from './timer/memory-timer.js';
import { getOrderById, markOrderDispatching } from '../db/queries/orders.js';
import { insertBid, getBidsByOrderId, SubmitBidParams } from '../db/queries/bids.js';
import { consumeDriverCompensationPoint } from '../db/queries/drivers.js';
import {
  findWinnerDriver,
  atomicallyAssignDriver,
  markOrderNoDriver,
} from '../db/queries/dispatch.js';
import { DispatchBid, DispatchWinnerResult } from '../types/dispatch.js';

// 派單視窗硬上限：30 秒（防止任何環境變數或參數覆蓋）
const MAX_DISPATCH_WINDOW_SECONDS = 30;
// 補單點數同時搶單微批次收集視窗（預設 1.5 秒，測試環境預設 50ms 保持測試高速且完整涵蓋併發隨機抽籤）
const DEFAULT_COMPENSATION_BATCH_WINDOW_MS = process.env.NODE_ENV === 'test' ? 50 : 1500;

interface CompensationBatchEntry {
  driverId: string;
  bid: DispatchBid;
  resolvers: Array<{
    resolve: (val: DispatchBid) => void;
    reject: (err: Error) => void;
  }>;
}

interface PendingCompensationBatch {
  orderId: string;
  entries: Map<string, CompensationBatchEntry>;
  timerHandle: ReturnType<typeof setTimeout> | null;
  resolved: boolean;
}

export interface DispatchEngineOptions {
  timer?: DispatchTimer;
  windowDurationSeconds?: number;
  compensationBatchWindowMs?: number;
  randomIndexFn?: (maxExclusive: number) => number;
  onOrderResolved?: (result: DispatchWinnerResult) => Promise<void>;
  onFirstBidder?: (orderId: string, driverId: string) => Promise<void>;
}

export class DispatchEngine {
  private timer: DispatchTimer;
  private windowDurationSeconds: number;
  private compensationBatchWindowMs: number;
  private randomIndexFn: (maxExclusive: number) => number;
  private onOrderResolved?: (result: DispatchWinnerResult) => Promise<void>;
  private onFirstBidder?: (orderId: string, driverId: string) => Promise<void>;
  private notifiedFirstBidderOrders = new Set<string>();
  private orderWindowDurations = new Map<string, number>();
  private pendingCompensationBatches = new Map<string, PendingCompensationBatch>();

  constructor(options?: DispatchEngineOptions) {
    // 強制上限 30 秒，無論 env 或傳入值設為多少
    const rawDuration = options?.windowDurationSeconds ?? env.DISPATCH_WINDOW_SECONDS;
    this.windowDurationSeconds = Math.min(rawDuration, MAX_DISPATCH_WINDOW_SECONDS);
    this.compensationBatchWindowMs = Math.max(
      0,
      options?.compensationBatchWindowMs ?? DEFAULT_COMPENSATION_BATCH_WINDOW_MS
    );
    this.randomIndexFn =
      options?.randomIndexFn ?? ((maxExclusive: number) => (maxExclusive <= 1 ? 0 : randomInt(maxExclusive)));
    this.onOrderResolved = options?.onOrderResolved;
    this.onFirstBidder = options?.onFirstBidder;

    // 所有環境一律使用 MemoryDispatchTimer（Node.js setTimeout）
    // BullMQ delayed job 在遠端 Redis 上有 Worker 輪詢延遲，不適合短秒數精確定時
    if (options?.timer) {
      this.timer = options.timer;
    } else {
      this.timer = new MemoryDispatchTimer();
    }

    console.log(`[DispatchEngine] 初始化完成 | 計時器: MemoryDispatchTimer | 派單視窗: ${this.windowDurationSeconds}s`);
  }

  private async scheduleWindowTimer(orderId: string, duration: number): Promise<void> {
    try {
      await this.timer.startWindow(orderId, duration, async (expiredOrderId) => {
        console.log(`[DispatchEngine] 視窗到期 (${duration}s) for order: ${expiredOrderId}. 開始結算檢查...`);
        await this.closeDispatchWindow(expiredOrderId);
      });
    } catch (tErr: any) {
      console.error('[DispatchEngine] 計時器啟動失敗:', tErr.message);
      // 緊急備援：直接用原生 setTimeout
      setTimeout(async () => {
        console.log(`[DispatchEngine] 緊急備援計時器到期 for order: ${orderId}`);
        await this.closeDispatchWindow(orderId);
      }, duration * 1000);
    }
  }

  /**
   * 1. 發起派單（pending -> dispatching）並啟動收集視窗
   */
  async startDispatch(orderId: string, customDurationSeconds?: number): Promise<{ success: boolean; message?: string }> {
    const order = await getOrderById(orderId);
    if (!order) {
      return { success: false, message: `Order ${orderId} not found` };
    }

    if (order.status !== 'pending') {
      return {
        success: false,
        message: `Order status is '${order.status}', cannot start dispatch (requires 'pending')`,
      };
    }

    const updated = await markOrderDispatching(orderId);
    if (!updated) {
      return { success: false, message: 'Failed to update order status to dispatching (race condition)' };
    }

    // 強制上限 30 秒，防止任何來源傳入超過 30 秒的值
    const duration = Math.min(
      customDurationSeconds ?? this.windowDurationSeconds,
      MAX_DISPATCH_WINDOW_SECONDS
    );
    this.orderWindowDurations.set(orderId, duration);
    this.notifiedFirstBidderOrders.delete(orderId);

    // 使用 MemoryDispatchTimer 精準的 Node.js setTimeout 計時
    await this.scheduleWindowTimer(orderId, duration);

    console.log(`[DispatchEngine] Order ${orderId} 已開始派單。視窗 ${duration} 秒。`);
    return { success: true };
  }

  /**
   * 2. 司機出價（寫入 dispatch_bids）
   */
  async submitBid(params: SubmitBidParams) {
    const order = await getOrderById(params.orderId);
    if (!order) {
      throw new Error(`訂單不存在或編號錯誤 (${params.orderId})`);
    }

    if (order.status === 'pending') {
      // 若尚未轉換狀態，自動切換為 dispatching
      await markOrderDispatching(params.orderId);
      order.status = 'dispatching';
    } else if (order.status === 'no_driver') {
      throw new Error(`此訂單派單媒合時間已逾時結束，請等待下一筆訂單 (Order is not in dispatching state: no_driver)`);
    } else if (order.status === 'accepted') {
      throw new Error(`此訂單已由其他司機中單承接 (Order is not in dispatching state: accepted)`);
    } else if (order.status !== 'dispatching') {
      throw new Error(`訂單目前狀態無法接單 (Order is not in dispatching state: ${order.status})`);
    }

    const bid = await insertBid(params);

    // 需求：使用補單點數免等 30 秒立即結單；若同時有多位司機使用補單點數，於短微批次視窗內收集並「隨機指派」一位中單（未中單者不扣點）
    if (params.useCompensationPoint) {
      // 先佔位避免同毫秒併發進來的其他司機重複推播「首位司機接單」通知給乘客與群組
      this.notifiedFirstBidderOrders.add(params.orderId);
      return this.enqueueCompensationBid(params.orderId, params.driverId, bid);
    }

    // 非補單點數出價：寫入後再次確認訂單未被同毫秒的補單點數搶先結單
    const latestOrder = await getOrderById(params.orderId);
    if (latestOrder && latestOrder.status !== 'dispatching' && latestOrder.status !== 'pending') {
      throw new Error(`此訂單已由其他司機中單承接 (Order is not in dispatching state: ${latestOrder.status})`);
    }

    // 同步判定首位出價司機 (保證每張訂單在併發與連點下皆嚴格僅觸發一次)
    let isFirstBidder = false;
    if (!this.notifiedFirstBidderOrders.has(params.orderId)) {
      this.notifiedFirstBidderOrders.add(params.orderId);
      isFirstBidder = true;

      // 若該訂單尚未啟動 30 秒倒數視窗（例如模擬測試單，或伺服器重啟後仍在 dispatching 的預約單/即時單），
      // 收到第一位司機出價時自動補啟結算計時器，避免訂單永遠卡在媒合中不結單
      const hasActiveTimer = await this.timer.isWindowActive(params.orderId);
      if (!hasActiveTimer) {
        const duration = this.orderWindowDurations.get(params.orderId) ?? this.windowDurationSeconds;
        this.orderWindowDurations.set(params.orderId, duration);
        await this.scheduleWindowTimer(params.orderId, duration);
        console.log(`[DispatchEngine] ⏰ 訂單 ${params.orderId} 尚未啟動結算計時器，收到出價時自動補啟 ${duration} 秒倒數視窗`);
      }

      if (this.onFirstBidder) {
        try {
          await this.onFirstBidder(params.orderId, params.driverId);
        } catch (fbErr: any) {
          console.warn(`[DispatchEngine] onFirstBidder 回調執行失敗:`, fbErr.message);
        }
      }
    }

    return {
      ...bid,
      isFirstBidder,
    };
  }

  /**
   * 將使用補單點數的司機放入同訂單的微批次抽籤池（每人僅佔 1 籤，防止連點灌水）：
   * - 僅 1 位司機使用補單 ➔ 直接指派
   * - 2 位以上司機同時使用補單 ➔ 系統以隨機抽籤指派其中 1 位中單扣點，其餘司機不扣點並清楚告知
   */
  private enqueueCompensationBid(orderId: string, driverId: string, bid: DispatchBid): Promise<DispatchBid> {
    return new Promise<DispatchBid>((resolve, reject) => {
      let batch = this.pendingCompensationBatches.get(orderId);
      if (!batch || batch.resolved) {
        batch = {
          orderId,
          entries: new Map<string, CompensationBatchEntry>(),
          timerHandle: null,
          resolved: false,
        };
        this.pendingCompensationBatches.set(orderId, batch);
        batch.timerHandle = setTimeout(() => {
          void this.resolveCompensationBatch(orderId);
        }, this.compensationBatchWindowMs);
      }

      const existing = batch.entries.get(driverId);
      if (existing) {
        // 同一司機連點去重：更新 bid 資料但維持單一抽籤資格
        existing.bid = bid;
        existing.resolvers.push({ resolve, reject });
      } else {
        batch.entries.set(driverId, {
          driverId,
          bid,
          resolvers: [{ resolve, reject }],
        });
      }
    });
  }

  private async resolveCompensationBatch(orderId: string): Promise<void> {
    const batch = this.pendingCompensationBatches.get(orderId);
    if (!batch || batch.resolved) return;

    batch.resolved = true;
    if (batch.timerHandle) {
      clearTimeout(batch.timerHandle);
      batch.timerHandle = null;
    }
    this.pendingCompensationBatches.delete(orderId);

    const candidates = Array.from(batch.entries.values());
    if (candidates.length === 0) return;

    // 多位司機同時使用補單時，採均勻隨機抽選決定中單司機
    const rawIdx = candidates.length === 1 ? 0 : this.randomIndexFn(candidates.length);
    const pickedIndex = Math.max(0, Math.min(candidates.length - 1, Math.floor(rawIdx)));
    const winner = candidates[pickedIndex];

    const assigned = await atomicallyAssignDriver(orderId, winner.driverId);
    if (!assigned) {
      // 訂單已被取消或由其他併發節點搶先指派：全部拋錯、絕不扣點
      const conflictErr = new Error(
        `此訂單已由其他司機中單承接 (Order is not in dispatching state: accepted)`
      );
      for (const entry of candidates) {
        for (const r of entry.resolvers) {
          r.reject(conflictErr);
        }
      }
      return;
    }

    if (candidates.length > 1) {
      console.log(
        `[DispatchEngine] 🎲 訂單 ${orderId} 有 ${candidates.length} 位司機同時使用補單點數 (${candidates.map((c) => c.driverId).join(', ')})，系統隨機指派中單司機：${winner.driverId}`
      );
    } else {
      console.log(
        `[DispatchEngine] ⚡ 司機 ${winner.driverId} 使用補單點數搶單 (訂單: ${orderId})，立即取消 30 秒視窗並直接結單指派！`
      );
    }

    this.orderWindowDurations.delete(orderId);
    await this.timer.cancelWindow(orderId);
    await consumeDriverCompensationPoint(winner.driverId);

    const bids = await getBidsByOrderId(orderId);
    const result: DispatchWinnerResult = {
      orderId,
      status: 'assigned',
      winnerDriverId: winner.driverId,
      distanceMeters: (winner.bid.distance_to_pickup_km ?? 1.5) * 1000,
      hasPriority: true,
      usedCompensationPoint: true,
      compensationContestantsCount: candidates.length,
      totalBidsCount: Math.max(candidates.length, bids.length),
    };

    if (this.onOrderResolved) {
      try {
        await this.onOrderResolved(result);
      } catch (err: any) {
        console.error('[DispatchEngine] 補單點數立即結單 onOrderResolved 執行失敗:', err.message);
      }
    }

    const winnerPayload: DispatchBid = {
      ...winner.bid,
      used_compensation_point: true,
      instantWon: true,
      isFirstBidder: false,
      randomDrawCount: candidates.length,
    };

    for (const r of winner.resolvers) {
      r.resolve(winnerPayload);
    }

    // 其餘參與補單抽籤但未抽中的司機：不扣點並明確告知隨機抽籤結果
    const loserErr = new Error(
      candidates.length > 1
        ? `共有 ${candidates.length} 位司機同時使用補單點數，系統隨機指派由其他司機中單，您的補單點數未扣除 (Order is not in dispatching state: accepted)`
        : `此訂單已由其他司機中單承接 (Order is not in dispatching state: accepted)`
    );
    for (const entry of candidates) {
      if (entry.driverId === winner.driverId) continue;
      for (const r of entry.resolvers) {
        r.reject(loserErr);
      }
    }
  }

  /**
   * 3. 收集視窗關閉並進行原子指派（若無人接單，自動延後 30 秒直到客人取消訂單）
   */
  async closeDispatchWindow(orderId: string): Promise<DispatchWinnerResult> {
    // 若此訂單正在進行補單點數微批次隨機抽籤，交由補單結算流程處理，避免重複結單
    if (this.pendingCompensationBatches.has(orderId)) {
      return {
        orderId,
        status: 'extended',
        totalBidsCount: 0,
      };
    }

    // 檢查訂單是否已被客人取消或不再處於 dispatching 狀態
    const order = await getOrderById(orderId);
    if (order && order.status !== 'dispatching') {
      console.log(`[DispatchEngine] Order ${orderId} 狀態為 '${order.status}'，停止結算與延時。`);
      this.orderWindowDurations.delete(orderId);
      this.notifiedFirstBidderOrders.delete(orderId);
      await this.timer.cancelWindow(orderId);
      return {
        orderId,
        status: 'conflict_or_cancelled',
        totalBidsCount: 0,
      };
    }

    // 取得所有出價總數
    const bids = await getBidsByOrderId(orderId);
    const totalBidsCount = bids.length;

    // 若無出價司機：不標記為 no_driver，而是延後時間繼續等待直到客人取消訂單或有司機接單
    if (totalBidsCount === 0) {
      const duration = this.orderWindowDurations.get(orderId) ?? this.windowDurationSeconds;
      console.log(
        `[DispatchEngine] Order ${orderId} closed with 0 bids. 自動延後 ${duration} 秒繼續等待直到司機接單或客人取消訂單...`
      );
      await this.scheduleWindowTimer(orderId, duration);
      return {
        orderId,
        status: 'extended',
        totalBidsCount: 0,
      };
    }

    // PostGIS 依長單優先權加權 + 距離排序挑選 Winner
    const candidate = await findWinnerDriver(orderId);
    if (!candidate) {
      const duration = this.orderWindowDurations.get(orderId) ?? this.windowDurationSeconds;
      console.log(
        `[DispatchEngine] Order ${orderId} 尚未選出候選司機，自動延後 ${duration} 秒繼續等待...`
      );
      await this.scheduleWindowTimer(orderId, duration);
      return {
        orderId,
        status: 'extended',
        totalBidsCount,
      };
    }

    this.orderWindowDurations.delete(orderId);
    this.notifiedFirstBidderOrders.delete(orderId);
    await this.timer.cancelWindow(orderId);

    // 原子指派：UPDATE orders SET status='accepted', driver_id=$1 WHERE id=$2 AND status='dispatching'
    const assigned = await atomicallyAssignDriver(orderId, candidate.driver_id);

    if (!assigned) {
      console.warn(`[DispatchEngine] Atomic assignment failed for order ${orderId} (race condition / cancelled)`);
      const result: DispatchWinnerResult = {
        orderId,
        status: 'conflict_or_cancelled',
        totalBidsCount,
      };
      if (this.onOrderResolved) {
        try {
          await this.onOrderResolved(result);
        } catch (err: any) {
          console.error('[DispatchEngine] onOrderResolved 執行失敗:', err.message);
        }
      }
      return result;
    }

    console.log(
      `[DispatchEngine] Order ${orderId} successfully assigned to driver ${candidate.driver_id} (Distance: ${candidate.distance_meters.toFixed(1)}m, Priority: ${candidate.has_long_ride_priority})`
    );

    const result: DispatchWinnerResult = {
      orderId,
      status: 'assigned',
      winnerDriverId: candidate.driver_id,
      distanceMeters: candidate.distance_meters,
      hasPriority: candidate.has_long_ride_priority,
      totalBidsCount,
    };

    if (this.onOrderResolved) {
      try {
        await this.onOrderResolved(result);
      } catch (err: any) {
        console.error('[DispatchEngine] onOrderResolved 執行失敗:', err.message);
      }
    }

    return result;
  }

  /**
   * 4. 取消派單
   */
  async cancelDispatch(orderId: string): Promise<void> {
    const batch = this.pendingCompensationBatches.get(orderId);
    if (batch) {
      batch.resolved = true;
      if (batch.timerHandle) clearTimeout(batch.timerHandle);
      this.pendingCompensationBatches.delete(orderId);
      const cancelErr = new Error('此訂單派單已取消 (Order is not in dispatching state: cancelled)');
      for (const entry of batch.entries.values()) {
        for (const r of entry.resolvers) r.reject(cancelErr);
      }
    }
    this.orderWindowDurations.delete(orderId);
    this.notifiedFirstBidderOrders.delete(orderId);
    await this.timer.cancelWindow(orderId);
  }

  /**
   * 5. 關閉服務釋放定時器
   */
  async close(): Promise<void> {
    for (const batch of this.pendingCompensationBatches.values()) {
      batch.resolved = true;
      if (batch.timerHandle) clearTimeout(batch.timerHandle);
    }
    this.pendingCompensationBatches.clear();
    this.orderWindowDurations.clear();
    this.notifiedFirstBidderOrders.clear();
    await this.timer.close();
  }
}
