import IORedis from 'ioredis';
import { messagingApi } from '@line/bot-sdk';
import { env } from '../config/env.js';
import type { ParsedCustomerOrder } from './order-parser.js';

export interface AmbiguousLandmarkMatch {
  landmarkName: string;
  options: string[];
  source: 'curated' | 'redis_cached' | 'custom' | 'ai' | 'generic';
}

export interface PermanentLandmarkEntry {
  landmarkName: string;
  options: string[];
  source: 'curated' | 'ai' | 'custom';
  hitCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PendingPickupClarification {
  customerId: string;
  rawText: string;
  parsedOrder: ParsedCustomerOrder;
  landmarkName: string;
  options: string[];
  createdAt: number;
}

const CLARIFICATION_TTL_MS = 5 * 60 * 1000; // 草稿保留 5 分鐘
const REDIS_PERMANENT_LANDMARKS_KEY = 'pickup:landmarks:v1'; // 永久保存（無 TTL），全體客人共用
const pendingClarifications = new Map<string, PendingPickupClarification>();
const permanentLandmarkCache = new Map<string, PermanentLandmarkEntry>();

let landmarkRedisClient: any = null;
let landmarkRedisHydrated = false;

function getLandmarkRedisClient() {
  if (env.NODE_ENV === 'test' || !env.REDIS_URL || env.REDIS_URL.includes('localhost')) {
    return null;
  }
  if (!landmarkRedisClient) {
    const Redis = (IORedis as any).default || IORedis;
    landmarkRedisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      commandTimeout: 600,
      connectTimeout: 800,
      lazyConnect: false,
    });
    landmarkRedisClient.on('error', (err: any) => {
      console.warn('[Landmarks Redis] Redis 連線異常:', err.message);
    });
  }
  return landmarkRedisClient;
}

function normalizeLandmarkKey(raw: string): string {
  return (
    raw
      .trim()
      .replace(/^(?:台灣|臺灣)?(?:台北市|臺北市|新北市|基隆市|桃園市|新竹市|新竹縣)?(?:[一-龥]{1,3}區)?/, '')
      .trim() || raw.trim()
  );
}

async function hydratePermanentLandmarksIfNeeded(): Promise<void> {
  if (landmarkRedisHydrated) return;
  landmarkRedisHydrated = true;

  const client = getLandmarkRedisClient();
  if (!client) return;

  try {
    const all = await client.hgetall(REDIS_PERMANENT_LANDMARKS_KEY);
    if (all && typeof all === 'object') {
      for (const [key, raw] of Object.entries(all)) {
        try {
          const parsed = JSON.parse(String(raw)) as PermanentLandmarkEntry;
          if (parsed?.landmarkName && Array.isArray(parsed.options) && parsed.options.length > 0) {
            permanentLandmarkCache.set(key, parsed);
          }
        } catch {
          // ignore malformed entry
        }
      }
      console.log(`[Pickup Clarification] ✅ 已自 Redis 載入 ${permanentLandmarkCache.size} 筆永久大地標快取`);
    }
  } catch (err: any) {
    console.warn('[Landmarks Redis] 讀取永久地標庫失敗:', err.message);
  }
}

async function persistPermanentLandmark(key: string, entry: PermanentLandmarkEntry): Promise<void> {
  permanentLandmarkCache.set(key, entry);
  const client = getLandmarkRedisClient();
  if (!client) return;
  try {
    // 永久寫入（不設定 EXPIRE），跨部署保留給全體客人共用
    await client.hset(REDIS_PERMANENT_LANDMARKS_KEY, key, JSON.stringify(entry));
  } catch (err: any) {
    console.warn('[Landmarks Redis] 寫入永久地標失敗:', err.message);
  }
}

// 北北基桃竹高頻大型地標：提供司機實戰最常用的具體出入口與周圍路名
const LARGE_LANDMARK_GUIDES: Array<{
  name: string;
  keywords: string[];
  options: string[];
}> = [
  {
    name: '大安森林公園',
    keywords: ['大安森林公園'],
    options: ['信義路側(捷運站)', '新生南路側', '建國南路側', '和平東路側'],
  },
  {
    name: '台北車站',
    keywords: ['台北車站', '臺北車站', '台北火車站', '北車'],
    options: ['東三門', '西一門', '北二門', '南二門', '市民大道側'],
  },
  {
    name: '台北101',
    keywords: ['台北101', '臺北101', '101大樓'],
    options: ['松智路大門', '市府路側', '信義路側(捷運站)', '松廉路側'],
  },
  {
    name: '板橋車站',
    keywords: ['板橋車站', '板橋火車站', '板橋高鐵'],
    options: ['縣民大道側(南門)', '新府路側(西門)', '站前路側(北門)', '新站路側(東門)'],
  },
  {
    name: '南港車站',
    keywords: ['南港車站', '南港火車站', '南港高鐵'],
    options: ['忠孝東路側(南門)', '市民大道側(北門)', '興中路側', '興華路側'],
  },
  {
    name: '松山車站',
    keywords: ['松山車站', '松山火車站'],
    options: ['市民大道側(南門)', '八德路側(北門)', '松山路側', '松隆路側'],
  },
  {
    name: '台北小巨蛋',
    keywords: ['台北小巨蛋', '小巨蛋'],
    options: ['南京東路側(正門)', '敦化北路側', '北寧路側'],
  },
  {
    name: '台北大巨蛋',
    keywords: ['台北大巨蛋', '大巨蛋'],
    options: ['忠孝東路側', '光復南路側', '市民大道側', '逸仙路側'],
  },
  {
    name: '中正紀念堂',
    keywords: ['中正紀念堂', '自由廣場'],
    options: ['中山南路側(自由廣場)', '愛國東路側', '信義路側', '杭州南路側'],
  },
  {
    name: '國父紀念館',
    keywords: ['國父紀念館'],
    options: ['仁愛路側', '光復南路側', '忠孝東路側', '逸仙路側'],
  },
  {
    name: '華山文創園區',
    keywords: ['華山1914', '華山文創', '華山文創園區'],
    options: ['八德路一段側', '忠孝東路側', '金山北路側'],
  },
  {
    name: '松山文創園區',
    keywords: ['松山文創', '松山文創園區', '松菸'],
    options: ['光復南路側', '菸廠路側(誠品)', '忠孝東路553巷側'],
  },
  {
    name: '西門町',
    keywords: ['西門町'],
    options: ['西門站6號出口', '中華路側', '成都路側', '昆明街/電影街側'],
  },
  {
    name: '士林夜市',
    keywords: ['士林夜市'],
    options: ['基河路側(大門)', '文林路側(陽明戲院)', '劍潭站1號出口', '大東路側'],
  },
  {
    name: '饒河街夜市',
    keywords: ['饒河夜市', '饒河街夜市', '饒河街觀光夜市'],
    options: ['八德路四段(慈祐宮)', '塔悠路側(西口)', '松河街側'],
  },
  {
    name: '寧夏夜市',
    keywords: ['寧夏夜市'],
    options: ['民生西路側(南口)', '南京西路側', '平陽街側'],
  },
  {
    name: '通化夜市',
    keywords: ['通化夜市', '臨江街夜市'],
    options: ['通化街口', '基隆路二段側', '信義路四段側'],
  },
  {
    name: '台大醫院',
    keywords: ['台大醫院', '臺大醫院'],
    options: ['中山南路側(東址)', '常德街側(西址)', '徐州路側', '兒童醫院側'],
  },
  {
    name: '台北榮總',
    keywords: ['台北榮總', '臺北榮總', '榮民總醫院', '榮總'],
    options: ['石牌路二段(中正樓)', '振興街側', '思源樓/急診側'],
  },
  {
    name: '林口長庚',
    keywords: ['林口長庚', '林口長庚醫院'],
    options: ['復興一路(醫學大樓)', '文化二路側', '兒童大樓側'],
  },
  {
    name: '三軍總醫院',
    keywords: ['三軍總醫院', '內湖三總', '三總'],
    options: ['成功路二段(正門)', '民權東路六段側', '急診室側'],
  },
  {
    name: '台灣大學',
    keywords: ['台灣大學', '臺灣大學', '台大'],
    options: ['羅斯福路(正門)', '新生南路側門', '辛亥路後門', '基隆路側'],
  },
  {
    name: '政治大學',
    keywords: ['政治大學', '政大'],
    options: ['指南路二段(正門)', '萬壽路側門', '木新路側'],
  },
  {
    name: '師範大學',
    keywords: ['師範大學', '台灣師大', '師大'],
    options: ['和平東路側(正門)', '師大路側', '金山南路側'],
  },
  {
    name: '南港展覽館',
    keywords: ['南港展覽館'],
    options: ['一館(經貿二路)', '二館(經貿二路)', '南港路一段側'],
  },
  {
    name: '內湖科技園區',
    keywords: ['內湖科技園區', '內科'],
    options: ['瑞光路側', '洲子街側', '堤頂大道側', '基湖路側'],
  },
  {
    name: '板橋大遠百',
    keywords: ['板橋大遠百'],
    options: ['新站路側(大門)', '漢生東路側', '中山路側'],
  },
  {
    name: '林口三井 Outlet',
    keywords: ['林口三井', '三井Outlet', '三井outlet'],
    options: ['文化三路一段側', '忠孝二路側', '文化二路側'],
  },
  {
    name: '高鐵桃園站',
    keywords: ['高鐵桃園站', '桃園高鐵', '桃園高鐵站'],
    options: ['高鐵北路(5號出口)', '高鐵南路(1號出口)', '華泰名品城側'],
  },
  {
    name: '華泰名品城',
    keywords: ['華泰名品城'],
    options: ['高鐵連通道大門', '春德路側', '領航北路側'],
  },
  {
    name: '高鐵新竹站',
    keywords: ['高鐵新竹站', '新竹高鐵', '新竹高鐵站'],
    options: ['高鐵七路(4號出口)', '復興三路側', '六家車站連通口'],
  },
  {
    name: '新竹巨城',
    keywords: ['新竹巨城', '巨城購物中心', '巨城'],
    options: ['中央路側(噴水池)', '民權路側', '錦華街側'],
  },
  {
    name: '基隆廟口',
    keywords: ['基隆廟口', '基隆夜市'],
    options: ['仁三路/愛四路口', '忠一路(海洋廣場)', '仁二路側'],
  },
  {
    name: '淡水老街',
    keywords: ['淡水老街'],
    options: ['捷運淡水站廣場', '中正路老街口', '渡船頭/水岸側'],
  },
  {
    name: '桃園國際機場',
    keywords: ['桃園機場', '桃園國際機場'],
    options: ['第一航廈', '第二航廈'],
  },
];

// 若上車地點已經具備具體門牌、路名、出入口或超商等明確標記，就不需要再追問
const SPECIFIC_PICKUP_REGEX =
  /(?:\d+\s*號|[東南西北]\s*[一二三四五六七八九十\d]*\s*門|\d+\s*號?出口|[一二三四]號?航廈|[一二三四]館|[路街道巷弄](?:口|側|段|\d|$)|大門|正門|側門|後門|急診|門診|車道|對面|旁邊|門口|前廣場|站前|後站|連通道|轉運站|7-11|711|全家|萊爾富|OK超商|星巴克|麥當勞|摩斯|肯德基)/i;

// 未在快查表內、但明顯屬於大面積場域的通用名詞
const GENERIC_LARGE_VENUE_REGEX =
  /(?:森林公園|運動公園|河濱公園|都會公園|公園|醫院|大學|夜市|科學園區|科技園區|軟體園區|文創園區|工業區|購物中心|Outlet|百貨|火車站|高鐵站|體育場|運動中心)$/i;

/**
 * 判斷上車地點是否過於籠統／範圍過大（已含門牌、側門、路名、出口等具體描述則回傳 false）
 */
export function hasSpecificPickupDetail(pickupAddress: string): boolean {
  if (!pickupAddress) return false;
  const trimmed = pickupAddress.trim();
  if (!trimmed) return false;
  // 若已帶括號補充（例如「台北101 (松智路大門)」）視為明確
  if (/[（(][^）)]{2,}[）)]/.test(trimmed)) return true;
  return SPECIFIC_PICKUP_REGEX.test(trimmed);
}

/**
 * 使用 Claude 快速查詢未收錄大地標的周圍常見路名／上車口（1.8 秒超時保護）
 */
async function suggestSurroundingRoadsWithClaude(landmarkName: string): Promise<string[] | null> {
  if (!env.ANTHROPIC_API_KEY || env.NODE_ENV === 'test') return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-haiku-latest',
        max_tokens: 150,
        system:
          '你是台灣計程車派單助手。使用者只輸入了一個大範圍台灣地標作為上車點。請回傳 3 到 4 個該地點周圍最常見的馬路名稱或主要出入口（每個選項限 10 個中文字以內，繁體中文），只輸出純 JSON 字串陣列，例如 ["信義路側","新生南路側","建國南路側"]，不要其他文字。',
        messages: [{ role: 'user', content: `上車地點：${landmarkName}` }],
      }),
      signal: controller.signal,
    });

    if (!res.ok) return null;
    const data: any = await res.json();
    const text = data?.content?.[0]?.text || '';
    const match = text.match(/\[[\s\S]*\]/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed)) {
        const cleaned = parsed
          .map((s) => String(s || '').trim())
          .filter((s) => s.length >= 2 && s.length <= 16)
          .slice(0, 4);
        if (cleaned.length >= 2) return cleaned;
      }
    }
  } catch (err: any) {
    console.warn('[Pickup Clarification] Claude 查詢周圍路名失敗，改用通用選項:', err.message);
  } finally {
    clearTimeout(timer);
  }
  return null;
}

/**
 * 檢查上車地點是否需要向乘客追問細部方位／側門／路名
 * （下車地點不呼叫此函式，上車後由司機口頭確認）
 */
export async function detectAmbiguousPickupLandmark(
  pickupAddress: string
): Promise<AmbiguousLandmarkMatch | null> {
  if (!pickupAddress || typeof pickupAddress !== 'string') return null;
  const trimmed = pickupAddress.trim();
  if (!trimmed || trimmed.length > 24) return null;

  // 已有門牌、路名、出入口、超商等精準描述 ➔ 不追問
  if (hasSpecificPickupDetail(trimmed)) {
    return null;
  }

  await hydratePermanentLandmarksIfNeeded();
  const normalized = normalizeLandmarkKey(trimmed);

  // 1. 優先比對 Redis 永久學習／管理員自訂地標庫（0 延遲、0 API 費，且可覆寫內建選項）
  const cachedDirect =
    permanentLandmarkCache.get(normalized) ||
    permanentLandmarkCache.get(trimmed) ||
    Array.from(permanentLandmarkCache.values()).find(
      (entry) =>
        normalized === entry.landmarkName ||
        (normalized.includes(entry.landmarkName) && normalized.length <= entry.landmarkName.length + 3)
    );
  if (cachedDirect) {
    const updated: PermanentLandmarkEntry = {
      ...cachedDirect,
      hitCount: (cachedDirect.hitCount || 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    persistPermanentLandmark(normalizeLandmarkKey(cachedDirect.landmarkName), updated).catch(() => {});
    return {
      landmarkName: cachedDirect.landmarkName,
      options: cachedDirect.options,
      source: cachedDirect.source === 'custom' ? 'custom' : 'redis_cached',
    };
  }

  // 2. 比對內建 35 個北北基桃竹高頻大地標快查表
  for (const guide of LARGE_LANDMARK_GUIDES) {
    const matched = guide.keywords.some(
      (kw) => normalized === kw || trimmed === kw || (normalized.includes(kw) && normalized.length <= kw.length + 3)
    );
    if (matched) {
      return {
        landmarkName: guide.name,
        options: guide.options,
        source: 'curated',
      };
    }
  }

  // 3. 通用大型場域（例如「青年公園」「新光三越百貨」「陽明交通大學」等）
  if (GENERIC_LARGE_VENUE_REGEX.test(normalized) && normalized.length >= 3) {
    const aiOptions = await suggestSurroundingRoadsWithClaude(trimmed);
    if (aiOptions && aiOptions.length >= 2) {
      const nowIso = new Date().toISOString();
      // 永久保存進 Redis，讓之後所有客人重複使用、不再重複呼叫 AI
      await persistPermanentLandmark(normalized, {
        landmarkName: normalized,
        options: aiOptions,
        source: 'ai',
        hitCount: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      return {
        landmarkName: trimmed,
        options: aiOptions,
        source: 'ai',
      };
    }
    return {
      landmarkName: trimmed,
      options: ['正門 / 大門口', '靠主要馬路側', '靠捷運 / 公車站側'],
      source: 'generic',
    };
  }

  return null;
}

/**
 * 列出所有大地標知識庫（合併 Redis 永久自訂／AI 學習地標 + 內建 35 筆高頻地標）
 */
export async function listAllLandmarks(): Promise<PermanentLandmarkEntry[]> {
  await hydratePermanentLandmarksIfNeeded();
  const merged = new Map<string, PermanentLandmarkEntry>();

  for (const g of LARGE_LANDMARK_GUIDES) {
    const key = normalizeLandmarkKey(g.name);
    merged.set(key, {
      landmarkName: g.name,
      options: [...g.options],
      source: 'curated',
      hitCount: 0,
    });
  }

  for (const [key, entry] of permanentLandmarkCache.entries()) {
    merged.set(key, entry);
  }

  return Array.from(merged.values()).sort((a, b) => {
    // 優先排序：管理員自訂 > AI 永久學習 > 內建預設
    const rank = (s: string) => (s === 'custom' ? 0 : s === 'ai' ? 1 : 2);
    const diff = rank(a.source) - rank(b.source);
    if (diff !== 0) return diff;
    return (b.hitCount || 0) - (a.hitCount || 0);
  });
}

/**
 * 管理員新增或更新永久大地標與周圍路名選項（寫入 Redis 永久保存）
 */
export async function upsertPermanentLandmark(
  landmarkName: string,
  options: string[],
  source: 'custom' | 'ai' = 'custom'
): Promise<PermanentLandmarkEntry> {
  await hydratePermanentLandmarksIfNeeded();
  const cleanName = landmarkName.trim();
  const cleanOptions = options
    .map((s) => String(s || '').trim())
    .filter((s) => s.length > 0)
    .slice(0, 6);

  if (!cleanName || cleanOptions.length === 0) {
    throw new Error('請提供地標名稱與至少一個周圍路名或出入口選項');
  }

  const key = normalizeLandmarkKey(cleanName);
  const existing = permanentLandmarkCache.get(key);
  const nowIso = new Date().toISOString();

  const entry: PermanentLandmarkEntry = {
    landmarkName: cleanName,
    options: cleanOptions,
    source,
    hitCount: existing?.hitCount || 0,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await persistPermanentLandmark(key, entry);
  return entry;
}

/**
 * 管理員刪除 Redis 中自訂或 AI 學習之永久地標（若屬內建 35 筆則還原為內建預設）
 */
export async function deletePermanentLandmark(landmarkName: string): Promise<boolean> {
  await hydratePermanentLandmarksIfNeeded();
  const key = normalizeLandmarkKey(landmarkName);
  const existed = permanentLandmarkCache.delete(key) || permanentLandmarkCache.delete(landmarkName.trim());

  const client = getLandmarkRedisClient();
  if (client) {
    try {
      await client.hdel(REDIS_PERMANENT_LANDMARKS_KEY, key, landmarkName.trim());
    } catch (err: any) {
      console.warn('[Landmarks Redis] 刪除永久地標失敗:', err.message);
    }
  }
  return existed;
}

export function clearPermanentLandmarkMemoryCache(): void {
  permanentLandmarkCache.clear();
  landmarkRedisHydrated = false;
}

/**
 * 暫存乘客待確認上車細節的叫車草稿（5 分鐘有效）
 */
export function setPendingClarification(
  customerId: string,
  draft: Omit<PendingPickupClarification, 'createdAt'>
): void {
  pendingClarifications.set(customerId, {
    ...draft,
    createdAt: Date.now(),
  });
}

export function getPendingClarification(
  customerId: string,
  nowMs: number = Date.now()
): PendingPickupClarification | null {
  const entry = pendingClarifications.get(customerId);
  if (!entry) return null;
  if (nowMs - entry.createdAt > CLARIFICATION_TTL_MS) {
    pendingClarifications.delete(customerId);
    return null;
  }
  return entry;
}

export function clearPendingClarification(customerId: string): void {
  pendingClarifications.delete(customerId);
}

/**
 * 將原上車地點與乘客補充的細部位置合併為清晰地址
 */
export function mergePickupWithClarification(basePickup: string, detail: string): string {
  const cleanBase = basePickup.trim();
  const cleanDetail = detail.trim();
  if (!cleanDetail) return cleanBase;
  if (cleanDetail.includes(cleanBase)) return cleanDetail;
  return `${cleanBase}（${cleanDetail}）`;
}

/**
 * 建立追問乘客上車細部位置的 LINE TextMessage + Quick Reply
 * 包含：周圍路名/出入口選項 + 📍傳送目前位置 + ✍️打字詳細說明(拉起鍵盤) + ⚡略過直接叫車
 */
export function createPickupClarificationMessage(
  landmarkName: string,
  options: string[]
): messagingApi.TextMessage {
  const quickReplyItems: messagingApi.QuickReplyItem[] = options.slice(0, 6).map((opt) => ({
    type: 'action',
    action: {
      type: 'postback',
      label: opt.length > 20 ? opt.slice(0, 20) : opt,
      data: `action=clarify_pickup&detail=${encodeURIComponent(opt)}`,
      displayText: `${landmarkName} ${opt}`,
    },
  }));

  // 加上 LINE 原生定位按鈕（最精準、免打字）
  quickReplyItems.push({
    type: 'action',
    action: {
      type: 'location',
      label: '📍 傳送目前位置',
    },
  });

  // 加上拉起鍵盤按鈕（支援乘客自由打字描述周圍地標或超商）
  quickReplyItems.push({
    type: 'action',
    action: {
      type: 'postback',
      label: '✍️ 打字詳細說明',
      data: 'action=clarify_pickup_type',
      inputOption: 'openKeyboard',
    },
  });

  // 加上略過直接叫車，避免趕時間乘客卡關
  quickReplyItems.push({
    type: 'action',
    action: {
      type: 'postback',
      label: '⚡ 略過直接叫車',
      data: 'action=clarify_pickup_skip',
      displayText: '略過，直接叫車',
    },
  });

  return {
    type: 'text',
    text: `📍 您填的上車地點是「${landmarkName}」，範圍比較大，為了避免司機繞路多等 5～10 分鐘，請問您靠近哪一側或哪條路呢？\n\n可直接點選下方選項、傳送目前位置，或直接打字補充（例如門口、超商、交叉路口）喔！`,
    quickReply: {
      items: quickReplyItems,
    },
  };
}
