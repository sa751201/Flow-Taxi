import { messagingApi } from '@line/bot-sdk';
import { query } from '../db/index.js';
import { env } from '../config/env.js';
import { getLineClient } from './line-client.js';
import { getTodayOrders, TodayOrderSummary } from '../db/queries/orders.js';
import { extractScheduledTimeText, isReservationOrder } from './reservation.js';

export interface DailySummaryStats {
  dateText: string;
  totalOrders: number;
  completedOrders: number;
  noDriverOrders: number;
  cancelledOrders: number;
  matchRatePercent: number;
  estimatedTotalFare: number;
  activeDriversCount: number;
}

/**
 * 聚合今日（或指定日期）營運指標數據
 */
export async function aggregateDailyStats(targetDate: Date = new Date()): Promise<DailySummaryStats> {
  const dateStr = targetDate.toISOString().split('T')[0];
  const dateDisplay = targetDate.toLocaleDateString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const defaultStats: DailySummaryStats = {
    dateText: dateDisplay,
    totalOrders: 0,
    completedOrders: 0,
    noDriverOrders: 0,
    cancelledOrders: 0,
    matchRatePercent: 0,
    estimatedTotalFare: 0,
    activeDriversCount: 0,
  };

  if (!env.DATABASE_URL) {
    const todayOrders = await getTodayOrders(targetDate);
    if (todayOrders.length === 0) return defaultStats;
    const totalOrders = todayOrders.length;
    const completedOrders = todayOrders.filter((o) => ['accepted', 'picked_up', 'done'].includes(o.status)).length;
    const noDriverOrders = todayOrders.filter((o) => o.status === 'no_driver').length;
    const cancelledOrders = todayOrders.filter((o) => o.status === 'cancelled').length;
    const estimatedTotalFare = todayOrders
      .filter((o) => ['accepted', 'picked_up', 'done'].includes(o.status))
      .reduce((sum, o) => sum + (Number(o.fare) || 0), 0);
    const activeDriversCount = new Set(todayOrders.map((o) => o.driver_id).filter(Boolean)).size;
    return {
      dateText: dateDisplay,
      totalOrders,
      completedOrders,
      noDriverOrders,
      cancelledOrders,
      matchRatePercent: totalOrders > 0 ? Math.round((completedOrders / totalOrders) * 100) : 0,
      estimatedTotalFare,
      activeDriversCount,
    };
  }

  try {
    // 1. 訂單統計
    const ordersRes = await query(
      `
      SELECT 
        COUNT(*) as total_orders,
        COUNT(CASE WHEN status IN ('accepted', 'completed') THEN 1 END) as completed_orders,
        COUNT(CASE WHEN status = 'no_driver' THEN 1 END) as no_driver_orders,
        COUNT(CASE WHEN status = 'cancelled' THEN 1 END) as cancelled_orders,
        COALESCE(SUM(CASE WHEN status IN ('accepted', 'completed') THEN estimated_fare ELSE 0 END), 0) as total_fare
      FROM orders
      WHERE created_at::date = $1::date;
      `,
      [dateStr]
    );

    const row = ordersRes.rows[0];
    const totalOrders = Number(row?.total_orders || 0);
    const completedOrders = Number(row?.completed_orders || 0);
    const noDriverOrders = Number(row?.no_driver_orders || 0);
    const cancelledOrders = Number(row?.cancelled_orders || 0);
    const estimatedTotalFare = Number(row?.total_fare || 0);
    const matchRatePercent = totalOrders > 0 ? Math.round((completedOrders / totalOrders) * 100) : 0;

    // 2. 活躍投標司機數
    const driverRes = await query(
      `
      SELECT COUNT(DISTINCT driver_id) as active_drivers
      FROM order_bids
      WHERE created_at::date = $1::date;
      `,
      [dateStr]
    );
    const activeDriversCount = Number(driverRes.rows[0]?.active_drivers || 0);

    return {
      dateText: dateDisplay,
      totalOrders,
      completedOrders,
      noDriverOrders,
      cancelledOrders,
      matchRatePercent,
      estimatedTotalFare,
      activeDriversCount,
    };
  } catch (err: any) {
    console.warn('[Daily Reporter] 統計今日數據失敗，使用預設值:', err.message);
    return defaultStats;
  }
}

/**
 * 產出每日營運戰報 Flex Message 卡片
 */
export function createDailyReportFlexMessage(stats: DailySummaryStats): messagingApi.FlexMessage {
  const container: messagingApi.FlexBubble = {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#0f172a',
      paddingAll: '18px',
      contents: [
        {
          type: 'text',
          text: '📊【每日營運戰報】',
          color: '#38bdf8',
          weight: 'bold',
          size: 'lg',
        },
        {
          type: 'text',
          text: `結算日期：${stats.dateText}`,
          color: '#94a3b8',
          size: 'xs',
          margin: 'sm',
        },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#ffffff',
      paddingAll: '18px',
      spacing: 'md',
      contents: [
        // 營收與總單量大字指標
        {
          type: 'box',
          layout: 'horizontal',
          contents: [
            {
              type: 'box',
              layout: 'vertical',
              flex: 5,
              contents: [
                { type: 'text', text: '今日總單量', color: '#64748b', size: 'xs' },
                { type: 'text', text: `${stats.totalOrders} 筆`, color: '#0f172a', size: 'xxl', weight: 'bold' },
              ],
            },
            {
              type: 'box',
              layout: 'vertical',
              flex: 5,
              contents: [
                { type: 'text', text: '估算營業總額', color: '#64748b', size: 'xs' },
                { type: 'text', text: `$${stats.estimatedTotalFare}`, color: '#16a34a', size: 'xxl', weight: 'bold' },
              ],
            },
          ],
        },
        {
          type: 'separator',
          color: '#f1f5f9',
          margin: 'md',
        },
        // 細項指標清單
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'sm',
          contents: [
            {
              type: 'box',
              layout: 'horizontal',
              contents: [
                { type: 'text', text: '✅ 成功媒合：', color: '#64748b', size: 'sm', flex: 4 },
                { type: 'text', text: `${stats.completedOrders} 筆 (媒合率 ${stats.matchRatePercent}%)`, color: '#0284c7', size: 'sm', weight: 'bold', flex: 6 },
              ],
            },
            {
              type: 'box',
              layout: 'horizontal',
              contents: [
                { type: 'text', text: '⚠️ 流單(無司機)：', color: '#64748b', size: 'sm', flex: 4 },
                { type: 'text', text: `${stats.noDriverOrders} 筆`, color: '#eab308', size: 'sm', weight: 'bold', flex: 6 },
              ],
            },
            {
              type: 'box',
              layout: 'horizontal',
              contents: [
                { type: 'text', text: '❌ 乘客取消：', color: '#64748b', size: 'sm', flex: 4 },
                { type: 'text', text: `${stats.cancelledOrders} 筆`, color: '#ef4444', size: 'sm', weight: 'bold', flex: 6 },
              ],
            },
            {
              type: 'box',
              layout: 'horizontal',
              contents: [
                { type: 'text', text: '🚕 今日活躍司機：', color: '#64748b', size: 'sm', flex: 4 },
                { type: 'text', text: `${stats.activeDriversCount} 位`, color: '#6366f1', size: 'sm', weight: 'bold', flex: 6 },
              ],
            },
          ],
        },
      ],
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#f8fafc',
      paddingAll: '10px',
      contents: [
        {
          type: 'text',
          text: '此報表由派單系統於設定時段自動彙整推播。祝營運順心！',
          color: '#94a3b8',
          size: 'xxs',
          align: 'center',
        },
      ],
    },
  };

  return {
    type: 'flex',
    altText: `📊【每日營運戰報】今日總單量 ${stats.totalOrders} 筆，成功媒合率 ${stats.matchRatePercent}%`,
    contents: container,
  };
}

function formatTaipeiTime(dateInput?: Date | string | null): string {
  if (!dateInput) return '--:--';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return '--:--';
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function getOrderStatusMeta(status: string): { label: string; color: string } {
  switch (status) {
    case 'pending':
    case 'dispatching':
      return { label: '🟡 待接單', color: '#facc15' };
    case 'accepted':
      return { label: '🔵 已接單', color: '#38bdf8' };
    case 'picked_up':
      return { label: '🟢 載客中', color: '#4ade80' };
    case 'done':
      return { label: '✅ 已完成', color: '#a3e635' };
    case 'cancelled':
      return { label: '❌ 已取消', color: '#f87171' };
    case 'no_driver':
      return { label: '⚪ 無司機', color: '#a1a1aa' };
    default:
      return { label: status, color: '#d4d4d8' };
  }
}

function truncateAddress(addr?: string | null, maxLen: number = 22): string {
  const clean = (addr || '').trim();
  if (!clean) return '未填';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/**
 * 產出管理員「當日訂單」列表 Flex Message（自動支援分頁 Carousel，每頁 8 筆，最多顯示 80 筆）
 */
export function createTodayOrdersFlexMessage(
  orders: TodayOrderSummary[],
  targetDate: Date = new Date()
): messagingApi.FlexMessage {
  const dateDisplay = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(targetDate);

  const waitingCount = orders.filter((o) => ['pending', 'dispatching'].includes(o.status)).length;
  const activeCount = orders.filter((o) => ['accepted', 'picked_up'].includes(o.status)).length;
  const doneCount = orders.filter((o) => o.status === 'done').length;
  const cancelledCount = orders.filter((o) => ['cancelled', 'no_driver'].includes(o.status)).length;
  const totalRevenue = orders
    .filter((o) => ['accepted', 'picked_up', 'done'].includes(o.status))
    .reduce((sum, o) => sum + (Number(o.fare) || 0), 0);

  const summaryLine = `待接 ${waitingCount}｜進行中 ${activeCount}｜完成 ${doneCount}｜取消/流單 ${cancelledCount}`;

  if (orders.length === 0) {
    const emptyBubble: messagingApi.FlexBubble = {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#18181b',
        paddingAll: '18px',
        contents: [
          { type: 'text', text: '📋 當日訂單列表', color: '#C7FF2E', weight: 'bold', size: 'lg' },
          { type: 'text', text: `${dateDisplay}｜共 0 筆`, color: '#a1a1aa', size: 'sm', margin: 'xs' },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#111114',
        paddingAll: '24px',
        contents: [
          {
            type: 'text',
            text: '今日尚無訂單紀錄。',
            color: '#d4d4d8',
            size: 'md',
            align: 'center',
          },
        ],
      },
    };
    return {
      type: 'flex',
      altText: `📋 當日訂單列表（${dateDisplay}）共 0 筆`,
      contents: emptyBubble,
    };
  }

  const PAGE_SIZE = 8;
  const MAX_PAGES = 10; // LINE Flex Carousel 上限 10 張卡片
  const cappedOrders = orders.slice(0, PAGE_SIZE * MAX_PAGES);
  const totalPages = Math.ceil(cappedOrders.length / PAGE_SIZE);

  const buildPageBubble = (pageOrders: TodayOrderSummary[], pageIndex: number): messagingApi.FlexBubble => {
    const itemBoxes: messagingApi.FlexComponent[] = [];

    pageOrders.forEach((ord, idx) => {
      if (idx > 0) {
        itemBoxes.push({ type: 'separator', color: '#27272a', margin: 'md' });
      }

      const statusMeta = getOrderStatusMeta(ord.status);
      const isAirport = ord.service_type === 'airport';
      const isRes = isReservationOrder(ord);
      const schedText = isRes ? extractScheduledTimeText(ord) : '';
      const shortSched = schedText ? schedText.replace(/^\d{4}\//, '') : '';
      const typeTag = isAirport
        ? `✈️ 機場${shortSched ? ` ${shortSched}` : ''}`
        : isRes
          ? `📅 預約${shortSched ? ` ${shortSched}` : ''}`
          : '⚡ 即時';

      const timeStr = formatTaipeiTime(ord.created_at);
      const shortId = `#${ord.id.slice(-4)}`;
      const driverLabel = ord.driver_name
        ? `👤 ${ord.driver_name}${ord.driver_plate ? ` (${ord.driver_plate})` : ''}`
        : ord.driver_id
          ? `👤 司機 ${ord.driver_id.slice(-4)}`
          : '👤 尚未指派';
      const fareLabel = ord.fare && Number(ord.fare) > 0 ? `$${Math.round(Number(ord.fare))}` : '未定/跳錶';

      itemBoxes.push({
        type: 'box',
        layout: 'vertical',
        margin: idx === 0 ? 'none' : 'md',
        spacing: 'xs',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            alignItems: 'center',
            contents: [
              {
                type: 'text',
                text: `${typeTag} ${shortId}`,
                color: '#f4f4f5',
                weight: 'bold',
                size: 'sm',
                flex: 6,
                wrap: true,
              },
              {
                type: 'text',
                text: statusMeta.label,
                color: statusMeta.color,
                weight: 'bold',
                size: 'xs',
                align: 'end',
                flex: 4,
              },
            ],
          },
          {
            type: 'text',
            text: `上：${truncateAddress(ord.pickup_address, 26)}`,
            color: '#e4e4e7',
            size: 'xs',
            wrap: true,
          },
          {
            type: 'text',
            text: `下：${truncateAddress(ord.dropoff_address, 26)}`,
            color: '#a1a1aa',
            size: 'xs',
            wrap: true,
          },
          {
            type: 'box',
            layout: 'horizontal',
            contents: [
              {
                type: 'text',
                text: `${timeStr}｜${driverLabel}`,
                color: '#a1a1aa',
                size: 'xxs',
                flex: 7,
                wrap: true,
              },
              {
                type: 'text',
                text: fareLabel,
                color: '#C7FF2E',
                weight: 'bold',
                size: 'xs',
                align: 'end',
                flex: 3,
              },
            ],
          },
        ],
      });
    });

    const pageTitle = totalPages > 1 ? `📋 當日訂單列表 (${pageIndex + 1}/${totalPages})` : '📋 當日訂單列表';

    return {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#18181b',
        paddingAll: '16px',
        spacing: 'xs',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            alignItems: 'center',
            contents: [
              { type: 'text', text: pageTitle, color: '#C7FF2E', weight: 'bold', size: 'md', flex: 7 },
              { type: 'text', text: `共 ${orders.length} 筆`, color: '#ffffff', weight: 'bold', size: 'sm', align: 'end', flex: 3 },
            ],
          },
          {
            type: 'text',
            text: `${dateDisplay}｜已接/完成金額 $${totalRevenue}`,
            color: '#d4d4d8',
            size: 'xs',
          },
          {
            type: 'text',
            text: summaryLine,
            color: '#a1a1aa',
            size: 'xxs',
            wrap: true,
          },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#111114',
        paddingAll: '16px',
        contents: itemBoxes,
      },
      ...(orders.length > cappedOrders.length && pageIndex === totalPages - 1
        ? {
            footer: {
              type: 'box',
              layout: 'vertical',
              backgroundColor: '#18181b',
              paddingAll: '10px',
              contents: [
                {
                  type: 'text',
                  text: `※ 僅顯示最新 ${cappedOrders.length} 筆（今日共 ${orders.length} 筆）`,
                  color: '#a1a1aa',
                  size: 'xxs',
                  align: 'center',
                },
              ],
            },
          }
        : {}),
    };
  };

  const bubbles = Array.from({ length: totalPages }, (_, pageIdx) =>
    buildPageBubble(cappedOrders.slice(pageIdx * PAGE_SIZE, (pageIdx + 1) * PAGE_SIZE), pageIdx)
  );

  return {
    type: 'flex',
    altText: `📋 當日訂單列表（${dateDisplay}）共 ${orders.length} 筆｜${summaryLine}`,
    contents:
      bubbles.length === 1
        ? bubbles[0]
        : {
            type: 'carousel',
            contents: bubbles,
          },
  };
}

/**
 * 主動發送每日營運報表至幹部群組
 */
export async function sendDailyReportToAdmin(targetDate?: Date): Promise<boolean> {
  const adminGroupId = env.ADMIN_GROUP_ID;
  if (!adminGroupId) {
    console.warn('[Daily Reporter] 尚未設定 ADMIN_GROUP_ID，跳過推播每日報表');
    return false;
  }

  try {
    const stats = await aggregateDailyStats(targetDate);
    const flexMessage = createDailyReportFlexMessage(stats);
    const lineClient = getLineClient();

    await lineClient.pushMessage({
      to: adminGroupId,
      messages: [flexMessage],
    });

    console.log(`[Daily Reporter] ✅ 成功向幹部群組 ${adminGroupId} 推播每日營運戰報！`);
    return true;
  } catch (err: any) {
    console.error('[Daily Reporter] 推播每日營運報表失敗:', err.message);
    return false;
  }
}

/**
 * 初始化每日定時排程（定時檢查觸發時間）
 */
let scheduleTimer: NodeJS.Timeout | null = null;
let lastTriggeredDate: string = '';

export function initDailyReportScheduler(): void {
  if (scheduleTimer) return;

  const targetTime = env.DAILY_REPORT_TIME || '23:00';
  console.log(`[Daily Reporter] 📅 每日營運日報排程器已啟動，目標推播時間: 每日 ${targetTime}`);

  // 每 30 秒檢查一次是否到達設定時間
  scheduleTimer = setInterval(async () => {
    const now = new Date();
    const currentHourMin = now.toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' });
    const currentDate = now.toISOString().split('T')[0];

    if (currentHourMin === targetTime && lastTriggeredDate !== currentDate) {
      lastTriggeredDate = currentDate;
      console.log(`[Daily Reporter] ⏰ 到達設定時間 ${targetTime}，開始彙整並發送今日營運日報...`);
      await sendDailyReportToAdmin(now);
    }
  }, 30000);
}
