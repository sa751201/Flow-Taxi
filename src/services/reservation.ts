/**
 * 預約用車時間解析與狀態輔助服務
 */

export interface ParsedReservation {
  date: Date | null;
  isReservation: boolean;
  formattedText: string;
}

/**
 * 預約單最小提前門檻：距離現在 > 30 分鐘才視為預約單；30 分鐘內（含）一律視為即時單
 */
export const RESERVATION_MIN_LEAD_TIME_MS = 30 * 60 * 1000;

/**
 * 取得指定時間在台北時區 (Asia/Taipei, UTC+8) 的年/月/日/時/分
 * 避免 Railway 等 UTC 伺服器在解析台灣當地時間時出現 8 小時時差
 */
function getTaipeiParts(date: Date): {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10);
  const rawHour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: get('minute'),
  };
}

/**
 * 以台北時區 (UTC+8) 精準建立對應的 Date 物件（不受伺服器時區 UTC 影響）
 */
function buildTaipeiDate(year: number, month1To12: number, day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month1To12 - 1, day, hour - 8, minute, 0));
}

/**
 * 輔助解析時間字串中的小時與分鐘
 * 支援格式：上午9點, 9點, 9點半, 9點30分, 19:20, 下午3點, 晚上8點45分, 9:00 等
 */
function parseTimeComponents(timeStr: string): { hour: number; minute: number } | null {
  if (!timeStr) return null;
  const cleaned = timeStr.trim();
  const isHalf = cleaned.includes('半');
  const isPm = cleaned.includes('下午') || cleaned.includes('晚上');
  const isAm = cleaned.includes('上午') || cleaned.includes('早上');

  // 比對小時與可選的分鐘
  // 例 1: "9點30分", "9點30", "9:30", "9：30"
  // 例 2: "9點", "9點半", "9時"
  const m = cleaned.match(/(\d{1,2})(?:[:：點時]\s*(\d{1,2})?|分)?/);
  if (!m) return null;

  let hour = parseInt(m[1], 10);
  let minute = 0;

  if (m[2]) {
    minute = parseInt(m[2], 10);
  } else if (isHalf) {
    minute = 30;
  }

  // 若字串中有額外分，例如 "9點30分" 或 "30分"
  const minMatch = cleaned.match(/(\d{1,2})\s*分/);
  if (minMatch && !m[2]) {
    minute = parseInt(minMatch[1], 10);
  }

  if (isPm && hour < 12) hour += 12;
  if (isAm && hour === 12) hour = 0;

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  return { hour, minute };
}

/**
 * 解析使用者輸入的乘車時間字串
 * 支援格式：
 * - 2026/10/14 上午9點 / 2026/10/14 9點 / 2026/10/22 19:20
 * - 10/14 上午9點 / 10月14日 9點半 / 10-22 19:20
 * - 明天上午9點 / 今天下午3點
 * - 上午9點 / 19:20 / 9點半
 * - 10分鐘後 / 20分後 / 半小時後
 */
export function parseScheduledTimeString(rawText?: string | null, referenceNow: Date = new Date()): ParsedReservation | null {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText.trim();
  if (
    !cleaned ||
    cleaned.includes('現在要車免填') ||
    cleaned.includes('當日免填') ||
    cleaned.includes('今日免填') ||
    cleaned.includes('今天免填') ||
    cleaned === '免填' ||
    cleaned === '無' ||
    cleaned === '現在' ||
    cleaned === '現在要車' ||
    cleaned === '馬上' ||
    cleaned === '立刻' ||
    cleaned === '今天' ||
    cleaned === '今日' ||
    cleaned === '當日'
  ) {
    return null;
  }

  const now = referenceNow;
  const nowTaipei = getTaipeiParts(now);
  const currentYear = nowTaipei.year;
  let targetDate: Date | null = null;

  // 0. 相對時間：例如「10分鐘後」、「20分後」、「半小時後」、「1小時後」、「2個小時後」
  const relMinsMatch = cleaned.match(/^(?:約|大約)?\s*(\d{1,3})\s*(?:分鐘?|mins?)\s*(?:後|以?後|左右)?$/i);
  if (relMinsMatch) {
    const mins = parseInt(relMinsMatch[1], 10);
    if (!isNaN(mins) && mins >= 0) {
      targetDate = new Date(now.getTime() + mins * 60 * 1000);
    }
  }
  if (!targetDate && /^(?:約|大約)?\s*半(?:個)?小時(?:後|以?後)?$/.test(cleaned)) {
    targetDate = new Date(now.getTime() + 30 * 60 * 1000);
  }
  if (!targetDate) {
    const relHoursMatch = cleaned.match(/^(?:約|大約)?\s*(\d{1,2})\s*(?:個)?小時(?:半)?(?:後|以?後)?$/);
    if (relHoursMatch) {
      const hours = parseInt(relHoursMatch[1], 10);
      const extraHalf = cleaned.includes('半') ? 30 : 0;
      targetDate = new Date(now.getTime() + (hours * 60 + extraHalf) * 60 * 1000);
    }
  }

  // 1a. 支援民國年格式：115/12/20、民國115年12月20日 19:20（3 位數年份 100~199 自動 +1911 轉西元）
  const rocYearMatch = !targetDate
    ? cleaned.match(/^(?:民國\s*)?(1\d{2})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})[日號\s]*(.*)$/)
    : null;
  if (rocYearMatch) {
    const year = parseInt(rocYearMatch[1], 10) + 1911;
    const month = parseInt(rocYearMatch[2], 10);
    const day = parseInt(rocYearMatch[3], 10);
    const timePart = rocYearMatch[4] ? rocYearMatch[4].trim() : '';

    if (timePart === '現在' || timePart === '馬上' || timePart === '立刻') {
      return null;
    }
    // 若只填今天日期但未填時間，視為即時單
    if (!timePart && year === nowTaipei.year && month === nowTaipei.month && day === nowTaipei.day) {
      return null;
    }

    const timeComp = timePart ? parseTimeComponents(timePart) : { hour: 9, minute: 0 };
    if (timeComp) {
      targetDate = buildTaipeiDate(year, month, day, timeComp.hour, timeComp.minute);
    }
  }

  // 1b. 包含完整西元年格式：2026/10/14 上午9點 或 2026-10-22 19:20 或 2026年10月14日 9點
  const fullYearMatch = !targetDate
    ? cleaned.match(/(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})[日號\s]*(.*)/)
    : null;
  if (fullYearMatch) {
    const year = parseInt(fullYearMatch[1], 10);
    const month = parseInt(fullYearMatch[2], 10);
    const day = parseInt(fullYearMatch[3], 10);
    const timePart = fullYearMatch[4] ? fullYearMatch[4].trim() : '';

    if (timePart === '現在' || timePart === '馬上' || timePart === '立刻') {
      return null;
    }
    if (!timePart && year === nowTaipei.year && month === nowTaipei.month && day === nowTaipei.day) {
      return null;
    }

    const timeComp = timePart ? parseTimeComponents(timePart) : { hour: 9, minute: 0 };
    if (timeComp) {
      targetDate = buildTaipeiDate(year, month, day, timeComp.hour, timeComp.minute);
    }
  }

  // 2. 無年份的月日格式：10/14 上午9點 或 10月14日 9點半 或 10-22 19:20
  if (!targetDate) {
    const monthDayMatch = cleaned.match(/(\d{1,2})[\/\-\.月](\d{1,2})[日號\s]*(.*)/);
    if (monthDayMatch) {
      const month = parseInt(monthDayMatch[1], 10);
      const day = parseInt(monthDayMatch[2], 10);
      const timePart = monthDayMatch[3] ? monthDayMatch[3].trim() : '';

      if (!timePart && month === nowTaipei.month && day === nowTaipei.day) {
        return null;
      }

      const timeComp = timePart ? parseTimeComponents(timePart) : { hour: 9, minute: 0 };
      if (timeComp) {
        let year = currentYear;
        const candidate = buildTaipeiDate(year, month, day, timeComp.hour, timeComp.minute);
        if (candidate.getTime() < now.getTime() - 7 * 86400000) {
          year += 1;
        }
        targetDate = buildTaipeiDate(year, month, day, timeComp.hour, timeComp.minute);
      }
    }
  }

  // 3. 今天 / 明天 / 後天
  if (!targetDate) {
    const relMatch = cleaned.match(/(今天|今日|明天|後天)\s*(.*)/);
    if (relMatch) {
      const dayOffset = relMatch[1] === '明天' ? 1 : relMatch[1] === '後天' ? 2 : 0;
      const timePart = relMatch[2] ? relMatch[2].trim() : '';
      const timeComp = timePart ? parseTimeComponents(timePart) : null;
      if (timeComp) {
        const baseTaipei = buildTaipeiDate(nowTaipei.year, nowTaipei.month, nowTaipei.day + dayOffset, timeComp.hour, timeComp.minute);
        targetDate = baseTaipei;
      }
    }
  }

  // 4. 純時間格式 (例如 上午9點 / 9點半 / 19:20 / 下午3點)
  if (!targetDate) {
    // 僅接受明確帶有時間語意（:、：、點、時、半、上午、早上、下午、晚上）的字串，避免純數字誤判
    if (/[:：點時半]|上午|早上|下午|晚上/.test(cleaned)) {
      const timeComp = parseTimeComponents(cleaned);
      if (timeComp) {
        let candidate = buildTaipeiDate(nowTaipei.year, nowTaipei.month, nowTaipei.day, timeComp.hour, timeComp.minute);
        if (candidate.getTime() < now.getTime() - 15 * 60000) {
          candidate = buildTaipeiDate(nowTaipei.year, nowTaipei.month, nowTaipei.day + 1, timeComp.hour, timeComp.minute);
        }
        targetDate = candidate;
      }
    }
  }

  // 5. 原生 Date.parse 兜底（僅限標準 ISO / YYYY-MM-DD 格式）
  if (!targetDate || isNaN(targetDate.getTime())) {
    if (/^\d{4}-\d{2}-\d{2}/.test(cleaned)) {
      const parsed = new Date(cleaned);
      if (!isNaN(parsed.getTime())) {
        targetDate = parsed;
      }
    }
  }

  if (!targetDate || isNaN(targetDate.getTime())) {
    return null;
  }

  // 預約單定義：距離現在 > 30 分鐘才判定為預約單；30 分鐘內（含）皆算即時單
  const diffMs = targetDate.getTime() - now.getTime();
  const isReservation = diffMs > RESERVATION_MIN_LEAD_TIME_MS;

  return {
    date: targetDate,
    isReservation,
    formattedText: formatScheduledTime(targetDate),
  };
}

/**
 * 格式化時間為易讀台灣時間格式 (YYYY/MM/DD HH:mm, UTC+8)
 * 明確指定 Asia/Taipei 時區，避免 Railway 等 UTC 伺服器造成 8 小時時差
 */
export function formatScheduledTime(dateInput: Date | string): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (isNaN(date.getTime())) return String(dateInput);

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const h = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}/${get('month')}/${get('day')} ${h}:${get('minute')}`;
}

/**
 * 預約單排程時間常數
 */
export const RESERVATION_FIRST_BROADCAST_BEFORE_MS = 10 * 60 * 60 * 1000; // 上車前 10 小時首次跳出派單 Flex Message
export const RESERVATION_REBROADCAST_INTERVAL_MS = 30 * 60 * 1000; // 無人接單且未取消時，每 30 分鐘重跳一次
export const RESERVATION_NO_DRIVER_CUTOFF_BEFORE_MS = 60 * 60 * 1000; // 出發前 1 小時若仍無司機接單，通知客人無司機接單
export const RESERVATION_DRIVER_ACK_TIMEOUT_MS = 60 * 60 * 1000; // 司機接預約單後 1 小時內未按「我知道了」，管理員可重啟派單

/**
 * 萃取乾淨的預約乘車時間顯示文字（優先使用 scheduled_time，絕不混入行李或備註文字）
 */
export function extractScheduledTimeText(order: {
  scheduled_time?: Date | string | null;
  note?: string | null;
}): string {
  if (order.scheduled_time) {
    const d = new Date(order.scheduled_time);
    if (!isNaN(d.getTime())) {
      return formatScheduledTime(d);
    }
  }
  if (order.note) {
    const noTags = order.note.replace(/\[[^\]]*\]/g, '').trim();
    const parts = noTags.split(/\s*[·|]\s*/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      const m = part.match(/^(?:📅\s*)?預約(?:時間)?\s*[:：]\s*(.+)$/);
      if (m && m[1]) {
        return m[1].replace(/\s*出發$/, '').trim();
      }
    }
    // 兜底：若整段 note 本身就是純預約時間字串（舊資料格式）
    const cleaned = noTags.replace(/^預約時間\s*[:：]\s*/, '').trim();
    if (cleaned && parseScheduledTimeString(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

/**
 * 從訂單 note 中萃取結構化附加欄位（機場接送類型、航班、行李件數）以及去重後的精簡備註
 */
export function extractOrderMetadataFromNote(rawNote?: string | null): {
  airportTransferType?: string;
  flightNumber?: string;
  luggage?: string;
  cleanNote?: string;
} {
  if (!rawNote) return {};
  const noSys = rawNote.replace(/\[[A-Z0-9_]+(?::[^\]]*)?\]/g, '').trim();
  const parts = noSys.split(/\s*[·|]\s*/).map((p) => p.trim()).filter(Boolean);

  let airportTransferType: string | undefined;
  let flightNumber: string | undefined;
  let luggage: string | undefined;
  const remaining: string[] = [];

  for (const part of parts) {
    // 1. 機場類別 (例: ✈️ 機場預約(送機))
    const airportMatch = part.match(/^(?:✈️\s*)?機場(?:預約|接送)(?:\s*[（(](送機|接機)[）)])?$/);
    if (airportMatch) {
      if (airportMatch[1]) airportTransferType = airportMatch[1];
      continue;
    }
    // 2. 重複即時標籤
    if (/^(?:⚡\s*)?即時(?:單)?$/.test(part)) {
      continue;
    }
    // 3. 預約時間段（已顯示於類別旁）
    if (/^(?:📅\s*)?預約(?:時間)?\s*[:：]\s*[\d/:\-\s]+(?:出發)?$/.test(part)) {
      continue;
    }
    // 4. 航班
    const flightMatch = part.match(/^(?:✈️\s*)?航班(?:編號)?\s*[:：]\s*(.+)$/);
    if (flightMatch && flightMatch[1]) {
      flightNumber = flightMatch[1].trim();
      continue;
    }
    // 5. 行李件數
    const luggageMatch = part.match(/^(?:🧳\s*)?行李(?:件數(?:及尺[吋寸])?)?\s*[:：]\s*(.+)$/);
    if (luggageMatch && luggageMatch[1]) {
      luggage = luggageMatch[1].trim();
      continue;
    }
    // 6. 其餘實質備註（移除可能殘留的前綴）
    const cleanedPart = part
      .replace(/^(?:📅\s*)?預約(?:時間)?\s*[:：]\s*[\d/:\-\s]+\s*/, '')
      .replace(/^備註\s*[:：]\s*/, '')
      .trim();
    if (cleanedPart) remaining.push(cleanedPart);
  }

  return {
    airportTransferType,
    flightNumber,
    luggage,
    cleanNote: remaining.length > 0 ? remaining.join(' · ') : undefined,
  };
}

/**
 * 取得訂單的預約時間 Date 物件
 */
export function getScheduledDate(
  order: {
    scheduled_time?: Date | string | null;
    note?: string | null;
  },
  now: Date = new Date()
): Date | null {
  if (order.scheduled_time) {
    const d = new Date(order.scheduled_time);
    if (!isNaN(d.getTime())) return d;
  }
  if (order.note) {
    const raw = extractScheduledTimeText(order);
    if (raw) {
      const parsed = parseScheduledTimeString(raw, now);
      if (parsed?.date && !isNaN(parsed.date.getTime())) {
        return parsed.date;
      }
    }
  }
  return null;
}

/**
 * 判斷訂單是否為預約單（包含未來預約或已進入出車階段之預約單）
 */
export function isReservationOrder(
  order: {
    scheduled_time?: Date | string | null;
    note?: string | null;
  },
  now: Date = new Date()
): boolean {
  const schDate = getScheduledDate(order, now);
  return Boolean(schDate);
}

/**
 * 判斷司機是否已按下「我知道了」確認承接預約單
 */
export function hasDriverAck(order: {
  note?: string | null;
  driver_acknowledged?: boolean | null;
}): boolean {
  if ((order as any).driver_acknowledged === true) return true;
  if (order.note && order.note.includes('[DRIVER_ACK]')) return true;
  return false;
}

/**
 * 判斷預約單是否處於需要司機按下「我知道了」的追蹤狀態
 */
export function requiresDriverAck(order: {
  note?: string | null;
  wait_driver_ack?: boolean | null;
}): boolean {
  if ((order as any).wait_driver_ack === true) return true;
  if (order.note && order.note.includes('[WAIT_DRIVER_ACK]')) return true;
  return false;
}

/**
 * 取得司機接下預約單的時間戳 (ms)
 */
export function getOrderAcceptedAtMs(order: {
  note?: string | null;
  accepted_at?: Date | string | number | null;
}): number | null {
  const propVal = (order as any).accepted_at;
  if (propVal) {
    const ms = typeof propVal === 'number' ? propVal : new Date(propVal).getTime();
    if (!isNaN(ms)) return ms;
  }
  if (order.note) {
    const m = order.note.match(/\[ACCEPTED_AT:(\d+)\]/);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * 取得預約單上次在司機群組廣播的時間戳 (ms)
 */
export function getLastBroadcastAtMs(order: {
  note?: string | null;
  last_broadcast_at?: Date | string | number | null;
}): number | null {
  const propVal = (order as any).last_broadcast_at;
  if (propVal) {
    const ms = typeof propVal === 'number' ? propVal : new Date(propVal).getTime();
    if (!isNaN(ms)) return ms;
  }
  if (order.note) {
    const m = order.note.match(/\[LAST_BROADCAST:(\d+)\]/);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * 判斷預約單是否因司機接單後超過 1 小時未按「我知道了」，而可由管理員重啟派單
 */
export function canAdminReopenUnacknowledgedReservation(
  order: {
    status?: string;
    driver_id?: string | null;
    note?: string | null;
    accepted_at?: Date | string | number | null;
    driver_acknowledged?: boolean | null;
  },
  now: Date = new Date()
): boolean {
  if (order.status !== 'accepted' || !order.driver_id) return false;
  if (hasDriverAck(order)) return false;
  const acceptedAtMs = getOrderAcceptedAtMs(order);
  if (!acceptedAtMs) return false;
  return now.getTime() - acceptedAtMs >= RESERVATION_DRIVER_ACK_TIMEOUT_MS;
}

/**
 * 判斷未接單之預約單在當前時間點的排程動作：
 * - 'wait_for_10h': 距離上車時間 > 10 小時，尚不廣播
 * - 'broadcast_now': 距離上車時間介於 1~10 小時，且（尚未廣播過 或 距離上次廣播已滿 30 分鐘）
 * - 'wait_next_30m': 距離上車時間介於 1~10 小時，但距離上次廣播未滿 30 分鐘
 * - 'cutoff_no_driver': 距離上車時間 <= 1 小時且仍無司機接單，應結單並通知客人無司機接單
 */
export function evaluateReservationDispatchAction(
  order: {
    scheduled_time?: Date | string | null;
    note?: string | null;
    last_broadcast_at?: Date | string | number | null;
  },
  now: Date = new Date()
): 'wait_for_10h' | 'broadcast_now' | 'wait_next_30m' | 'cutoff_no_driver' | 'not_reservation' {
  const schDate = getScheduledDate(order, now);
  if (!schDate) return 'not_reservation';

  const diffMs = schDate.getTime() - now.getTime();

  if (diffMs <= RESERVATION_NO_DRIVER_CUTOFF_BEFORE_MS) {
    return 'cutoff_no_driver';
  }

  if (diffMs > RESERVATION_FIRST_BROADCAST_BEFORE_MS) {
    return 'wait_for_10h';
  }

  const lastBroadcastMs = getLastBroadcastAtMs(order);
  if (!lastBroadcastMs || now.getTime() - lastBroadcastMs >= RESERVATION_REBROADCAST_INTERVAL_MS) {
    return 'broadcast_now';
  }

  return 'wait_next_30m';
}

/**
 * 判斷訂單是否為「未來未到出車時間」的預約單
 * (距離預約時間 > 60 分鐘且尚未發送出車提醒)
 */
export function isFutureReservation(order: {
  scheduled_time?: Date | null;
  note?: string | null;
  reminder_sent?: boolean | null;
}, now: Date = new Date()): boolean {
  const schDate = getScheduledDate(order, now);
  if (!schDate || isNaN(schDate.getTime())) return false;

  // 若已發送 1 小時出車提醒，視為進入常態行程，不再屬於 future reservation
  if (order.reminder_sent || (order.note && order.note.includes('[REMINDER_SENT]'))) {
    return false;
  }

  const diffMs = schDate.getTime() - now.getTime();
  return diffMs > 60 * 60 * 1000;
}
