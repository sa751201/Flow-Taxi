/**
 * 乘客自然語言意圖判定與對話狀態管理服務
 *
 * 涵蓋真實 LINE 官方帳號常見情境：
 * 1. 明確取消（含簡寫「消」「不好意思取消」「先不用了」等）與負向排除（「不要取消」）
 * 2. 隱含取消（不說取消但意思是取消，如「算了」「已經搭到車了」「太久了不等了」）➔ 回覆確認按鈕
 * 3. 尋車中單一數字曖昧訊息（如等很久後只打「2」）➔ 詢問是取消還是補填人數
 * 4. 禮貌確認短詞（Ok / 好 / 收到 / 謝謝 / 表情符號）➔ 不打擾、不彈歡迎選單
 * 5. 超出服務範圍詢問（範圍：基隆、雙北、桃園含機場、新竹）➔ 第 1 次回覆範圍，客人繼續問則轉真人客服
 * 6. 已有進行中訂單時：
 *    - 重貼相同上下車地址 ➔ 轉達現任司機確認位置，防止重複建單
 *    - 詢問「有別台車嗎 / 再叫一台」➔ 引導加開第二台車，不誤轉現任司機
 *    - 尚無司機接單但客人在問／催單 ➔ 回報尋車進度＋催單按鈕（第 1 次通知司機群組，第 2 次起只通知幹部群組人工處理）
 */

import { env } from '../config/env.js';

export const SERVICE_AREA_LABEL = '基隆、雙北、桃園（含桃園機場接送）、新竹';

const OUT_OF_AREA_REGIONS = [
  '花蓮',
  '台東',
  '臺東',
  '宜蘭',
  '苗栗',
  '台中',
  '臺中',
  '彰化',
  '南投',
  '雲林',
  '嘉義',
  '台南',
  '臺南',
  '高雄',
  '屏東',
  '澎湖',
  '金門',
  '馬祖',
  '墾丁',
  '日月潭',
  '阿里山',
  '清境',
];

const OUT_OF_AREA_MEMORY_MS = 15 * 60 * 1000; // 15 分鐘內針對跨區繼續詢問則轉真人

// 跨區詢問追蹤：userId -> { region, notifiedAt }
const outOfAreaMemory = new Map<string, { region: string; notifiedAt: number }>();

// 每筆訂單的催單次數追蹤：orderId -> count
const orderUrgeCountMap = new Map<string, number>();

// 每位乘客點擊「另外再叫一台車」的短暫放行旗標（避免接下來貼相同地址被當重複）
const allowSecondOrderUntil = new Map<string, number>();

export type CancelIntentType = 'none' | 'explicit_cancel' | 'implicit_cancel' | 'ambiguous_number';

/**
 * 檢查是否為負向取消（例如「不要取消」「沒要取消」「不是取消」）
 */
function hasNegativeCancelGuard(normalized: string): boolean {
  return /(?:不要取消|別取消|沒要取消|沒有要取消|不是取消|還沒取消|不取消|不用取消)/.test(normalized);
}

/**
 * 判定取消意圖（依客人是否有進行中訂單區分嚴格度）
 */
export function classifyCancelIntent(
  rawText: string,
  options: { hasActiveOrder: boolean; hasWaitingOrder?: boolean }
): CancelIntentType {
  if (!rawText || typeof rawText !== 'string') return 'none';
  const trimmed = rawText.trim();
  const normalized = trimmed.toLowerCase().replace(/[！!？?。.,，\s]+/g, '');

  if (!normalized || hasNegativeCancelGuard(normalized)) {
    return 'none';
  }

  // 1. 明確取消（即使無進行中訂單也可識別，方便回覆「目前沒有進行中訂單」）
  const exactExplicitCancel =
    normalized === '取消' ||
    normalized === '取消訂單' ||
    normalized === '確定取消' ||
    normalized === '確定取消訂單' ||
    normalized === '取消叫車' ||
    normalized === '不叫了' ||
    normalized === '不要了' ||
    normalized === '不要車了' ||
    normalized === '不用車了' ||
    normalized === '先不用' ||
    normalized === '先不用了' ||
    normalized === 'cancel' ||
    trimmed.startsWith('取消訂單') ||
    trimmed.startsWith('確定取消');

  if (exactExplicitCancel) {
    return 'explicit_cancel';
  }

  // 含「取消」的禮貌/口語短句（例如「不好意思取消」「麻煩幫我取消」「先取消一下」「不好意思我要取消」）
  if (
    normalized.includes('取消') &&
    normalized.length <= 20 &&
    !/(?:怎麼取消|如何取消|取消要錢|取消費|取消規定|可以取消嗎)/.test(normalized)
  ) {
    return 'explicit_cancel';
  }

  // 以下僅在客人「確實有進行中訂單」時啟用，避免平常聊天誤判
  if (!options.hasActiveOrder) {
    return 'none';
  }

  // 單字簡寫「消」（截圖 1 真實案例）
  if (normalized === '消' || normalized === '先消' || normalized === '撤' || normalized === '撤單') {
    return 'explicit_cancel';
  }

  // 2. 隱含取消（不說取消，但意思極可能是不要車了）➔ 交由確認按鈕二次確認，不武斷刪單
  const implicitPatterns = [
    /(?:已經|剛|剛剛)?(?:搭到|坐到|攔到|叫到)(?:車|計程車|小黃|別台)?(?:了)?/,
    /路邊攔(?:到|了)/,
    /(?:有)?朋友(?:來)?載(?:了|我)?/,
    /(?:改搭|改坐|去搭|搭)(?:捷運|公車|高鐵|台鐵|火車)/,
    /(?:叫|改叫)(?:別家|uber|55688|yoxi|line ?go)/i,
    /^(?:算了|免了|不用了|不用等了|不等了|我先走了|先走了|不用麻煩了|不搭了|不坐了|不去了)$/,
    /(?:等)?太久了?(?:不等了|算了|不要了|先走了|不用了)?/,
    /來不及了/,
    /臨時有事(?:不用|先不|不搭|不去)?/,
    /行程(?:有變|取消|改期)/,
  ];

  if (normalized.length <= 30 && implicitPatterns.some((re) => re.test(normalized))) {
    return 'implicit_cancel';
  }

  // 3. 尋車中（尚無司機接單）只傳單一數字（例如截圖 2 的「2」）
  if (options.hasWaitingOrder && /^[1-9]$/.test(trimmed)) {
    return 'ambiguous_number';
  }

  return 'none';
}

/**
 * 判斷是否為簡短禮貌確認詞（Ok / 好 / 好的 / 收到 / 謝謝 / 表情符號）
 * 命中時不應彈出歡迎選單，也不應把無意義的「Ok」洗給開車中的司機
 */
export function isPoliteAckMessage(rawText: string): boolean {
  if (!rawText || typeof rawText !== 'string') return false;
  const cleaned = rawText
    .trim()
    .toLowerCase()
    .replace(/[\s~～!！。.,，、]+/g, '');

  if (!cleaned) return false;

  const ackWords = new Set([
    'ok',
    'okay',
    'okk',
    'o',
    'k',
    '好',
    '好的',
    '好喔',
    '好哦',
    '好唷',
    '好滴',
    '好噠',
    '收到',
    '了解',
    '瞭解',
    '知道了',
    '知道',
    '明白',
    '沒問題',
    '謝謝',
    '謝謝你',
    '謝謝您',
    '感謝',
    '感謝您',
    '感恩',
    '謝了',
    '多謝',
    '辛苦了',
    '辛苦',
    '嗯',
    '嗯嗯',
    '恩',
    '恩恩',
    '👌',
    '👍',
    '🙏',
    '❤️',
    '❤',
    '😊',
    '😄',
    '😁',
    '🫶',
    'ok謝謝',
    '好的謝謝',
    '好謝謝',
    '收到謝謝',
    '謝謝辛苦了',
  ]);

  return ackWords.has(cleaned);
}

/**
 * 判斷是否為「加叫第二台車 / 詢問有沒有別台車」（如截圖 7：「有別台車到三重嗎」）
 */
export function isSecondCarRequest(rawText: string): boolean {
  if (!rawText) return false;
  const cleaned = rawText.trim();
  return /(?:別台車|另一台車?|再叫一台|第二台|還要一台|多一台|加叫一台|加叫|再派一台|多派一台|另外再叫一台)/.test(cleaned);
}

/**
 * 標記乘客明確選擇「另外再叫一台車」，5 分鐘內允許填寫與現有訂單相近的地址
 */
export function markAllowSecondOrder(userId: string, now: number = Date.now()): void {
  allowSecondOrderUntil.set(userId, now + 5 * 60 * 1000);
}

export function consumeAllowSecondOrder(userId: string, now: number = Date.now()): boolean {
  const until = allowSecondOrderUntil.get(userId);
  if (until && until > now) {
    allowSecondOrderUntil.delete(userId);
    return true;
  }
  allowSecondOrderUntil.delete(userId);
  return false;
}

/**
 * 正規化地址字串以比對重複重貼（去除郵遞區號、台/臺統一、空白標點）
 */
export function normalizeAddressForCompare(addr?: string | null): string {
  if (!addr) return '';
  return addr
    .replace(/^\d{3,6}/, '')
    .replace(/臺/g, '台')
    .replace(/[\s,，。．.\-—_()（）「」『』]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * 判斷新送出的上車地址是否與既有活躍訂單高度重複（防止截圖 3 乘客重貼地址導致重複派第 2 台車）
 */
export function isDuplicateOrderAddress(
  newPickup: string,
  existingPickup: string,
  newDropoff?: string | null,
  existingDropoff?: string | null
): boolean {
  const np = normalizeAddressForCompare(newPickup);
  const ep = normalizeAddressForCompare(existingPickup);
  if (!np || !ep) return false;

  const pickupMatches =
    np === ep ||
    (np.length >= 5 && ep.includes(np)) ||
    (ep.length >= 5 && np.includes(ep));

  if (!pickupMatches) return false;

  // 若兩邊都有下車地址，只要上車相同且下車也相同（或其中一邊未填），即視為重貼同單地址
  const nd = normalizeAddressForCompare(newDropoff);
  const ed = normalizeAddressForCompare(existingDropoff);
  if (!nd || !ed) return true;
  return nd === ed || (nd.length >= 3 && ed.includes(nd)) || (ed.length >= 3 && nd.includes(ed));
}

/**
 * 偵測超出服務範圍地區詢問（目前服務：基隆、雙北、桃園含機場、新竹）
 */
export function detectOutOfAreaInquiry(rawText: string): { isOutOfArea: boolean; region?: string } {
  if (!rawText) return { isOutOfArea: false };
  const trimmed = rawText.trim();

  // 找出是否提到超範圍縣市
  const matchedRegion = OUT_OF_AREA_REGIONS.find((r) => trimmed.includes(r));
  if (!matchedRegion) {
    return { isOutOfArea: false };
  }

  // 若同時帶有「上車/下車」標準跨縣市長途包車表單（例如台北上車到台中），不要誤判成純詢問
  const looksLikeFullOrderForm =
    (trimmed.includes('上車') && (trimmed.includes('下車') || trimmed.includes('目的'))) ||
    trimmed.includes('乘車預約單');
  if (looksLikeFullOrderForm) {
    return { isOutOfArea: false };
  }

  // 詢問型語氣或短句提到該縣市（例：「請問花蓮有車嗎」「台中可以叫車嗎」「宜蘭有跑嗎」）
  const isInquiry =
    /[嗎?？呢]/.test(trimmed) ||
    /(?:請問|有車|有跑|有派|有服務|可以叫|能叫|有沒有|支援)/.test(trimmed) ||
    trimmed.length <= 16;

  if (isInquiry) {
    return { isOutOfArea: true, region: matchedRegion.replace('臺', '台') };
  }

  return { isOutOfArea: false };
}

export function recordOutOfAreaReply(userId: string, region: string, now: number = Date.now()): void {
  outOfAreaMemory.set(userId, { region, notifiedAt: now });
}

export function getRecentOutOfAreaReply(
  userId: string,
  now: number = Date.now()
): { region: string; notifiedAt: number } | null {
  const rec = outOfAreaMemory.get(userId);
  if (!rec) return null;
  if (now - rec.notifiedAt > OUT_OF_AREA_MEMORY_MS) {
    outOfAreaMemory.delete(userId);
    return null;
  }
  return rec;
}

export function clearOutOfAreaReply(userId: string): void {
  outOfAreaMemory.delete(userId);
}

/**
 * 判斷是否點擊了催單按鈕或明確催單語句
 */
export function isExplicitUrgeTrigger(rawText: string): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trim();
  return (
    trimmed === '催單加急' ||
    trimmed === '幫我催單加急' ||
    trimmed === '🔔 幫我催單加急' ||
    trimmed.startsWith('催單加急')
  );
}

/**
 * 記錄並決定催單加急行為：
 * - 第 1 次：通知司機群組（發一則催單提醒）
 * - 第 2 次起：不再洗版司機群組，只通知幹部群組由人工處理
 */
export function recordOrderUrge(orderId: string): {
  urgeNumber: number;
  action: 'notify_driver_group' | 'notify_admin_only';
} {
  const nextCount = (orderUrgeCountMap.get(orderId) || 0) + 1;
  orderUrgeCountMap.set(orderId, nextCount);
  return {
    urgeNumber: nextCount,
    action: nextCount === 1 ? 'notify_driver_group' : 'notify_admin_only',
  };
}

export function getOrderUrgeCount(orderId: string): number {
  return orderUrgeCountMap.get(orderId) || 0;
}

export function clearOrderUrge(orderId: string): void {
  orderUrgeCountMap.delete(orderId);
}

/**
 * 重置記憶體追蹤狀態（供單元測試使用）
 */
export function resetCustomerIntentState(): void {
  outOfAreaMemory.clear();
  orderUrgeCountMap.clear();
  allowSecondOrderUntil.clear();
}

export type LlmIntentCategory =
  | 'implicit_cancel'
  | 'waiting_inquiry'
  | 'second_car'
  | 'out_of_area'
  | 'other';

/**
 * 輕量 Claude 輔助意圖分類（僅在規則未命中且客人有進行中訂單時作為第二層備援）
 * 嚴格 2.5 秒逾時、任何錯誤皆平滑回傳 'other'，且敏感動作（取消）一律只觸發確認按鈕，絕不自動刪單。
 */
export async function classifyAmbiguousWithClaude(
  text: string,
  orderStatus: string
): Promise<LlmIntentCategory> {
  if (!env.ANTHROPIC_API_KEY || process.env.NODE_ENV === 'test') {
    return 'other';
  }
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > 80) {
    return 'other';
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-haiku-latest',
        max_tokens: 24,
        temperature: 0,
        system:
          '你是計程車叫車客服意圖分類器。只輸出以下五個英文標籤之一，不要其他文字：\n' +
          'implicit_cancel（乘客沒有直接說取消，但意思是不需要車了、已經搭到車、不想等了）\n' +
          'waiting_inquiry（乘客在詢問有沒有車、還要等多久、請幫忙催單）\n' +
          'second_car（乘客想另外再叫第二台車）\n' +
          'out_of_area（詢問非基隆/雙北/桃園/新竹地區有沒有車）\n' +
          'other（其他一般對話或位置說明）',
        messages: [
          {
            role: 'user',
            content: `目前訂單狀態：${orderStatus}\n乘客訊息：${trimmed}`,
          },
        ],
      }),
    });

    if (!res.ok) return 'other';
    const data: any = await res.json();
    const raw = String(data?.content?.[0]?.text || '').trim().toLowerCase();
    if (
      raw === 'implicit_cancel' ||
      raw === 'waiting_inquiry' ||
      raw === 'second_car' ||
      raw === 'out_of_area'
    ) {
      return raw;
    }
    return 'other';
  } catch {
    return 'other';
  } finally {
    clearTimeout(timeout);
  }
}
