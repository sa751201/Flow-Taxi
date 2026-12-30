import IORedis from 'ioredis';
import { messagingApi } from '@line/bot-sdk';
import { env } from '../config/env.js';
import { isGroupAllowed } from './group-whitelist.js';

export interface ObservedGroupRecord {
  groupId: string;
  groupName: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  lastEventType: string;
  allowed: boolean;
}

const REDIS_OBSERVED_GROUPS_KEY = 'admin:observed_groups';
const MAX_OBSERVED_GROUPS = 50;

const memoryObservedGroups = new Map<string, ObservedGroupRecord>();

let redisClient: any = null;

function getObservedGroupsRedisClient() {
  if (env.NODE_ENV === 'test' || !env.REDIS_URL || env.REDIS_URL.includes('localhost')) {
    return null;
  }
  if (!redisClient) {
    const Redis = (IORedis as any).default || IORedis;
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      commandTimeout: 600,
      connectTimeout: 800,
      lazyConnect: false,
    });
    redisClient.on('error', (err: any) => {
      console.warn('[Observed Groups Redis] Redis 連線異常:', err.message);
    });
  }
  return redisClient;
}

async function persistObservedGroupToRedis(record: ObservedGroupRecord): Promise<void> {
  const client = getObservedGroupsRedisClient();
  if (!client) return;
  try {
    await client.hset(REDIS_OBSERVED_GROUPS_KEY, record.groupId, JSON.stringify(record));
    // 保留 7 天，避免無限累積
    await client.expire(REDIS_OBSERVED_GROUPS_KEY, 7 * 24 * 60 * 60);
  } catch (err: any) {
    console.warn('[Observed Groups Redis] 寫入失敗:', err.message);
  }
}

/**
 * 靜默記錄官方帳號加入或接收到事件的群組 ID（不在群組發言、不暴露給群組成員）
 */
export async function recordObservedGroup(
  groupId: string,
  options?: {
    eventType?: string;
    groupName?: string | null;
    lineClient?: messagingApi.MessagingApiClient;
  }
): Promise<ObservedGroupRecord> {
  const now = new Date().toISOString();
  const existing = memoryObservedGroups.get(groupId);
  let resolvedName = options?.groupName ?? existing?.groupName ?? null;

  // 若尚未取得群組名稱，嘗試靜默呼叫 LINE API 查詢群組名稱（失敗則忽略）
  if (!resolvedName && options?.lineClient) {
    try {
      const summary = await options.lineClient.getGroupSummary(groupId);
      if (summary?.groupName) {
        resolvedName = summary.groupName;
      }
    } catch {
      // 忽略查詢失敗（例如權限不足或已退群）
    }
  }

  const record: ObservedGroupRecord = {
    groupId,
    groupName: resolvedName,
    firstSeenAt: existing?.firstSeenAt || now,
    lastSeenAt: now,
    lastEventType: options?.eventType || existing?.lastEventType || 'unknown',
    allowed: isGroupAllowed(groupId),
  };

  memoryObservedGroups.set(groupId, record);

  // 記憶體上限清理
  if (memoryObservedGroups.size > MAX_OBSERVED_GROUPS) {
    const oldestKey = memoryObservedGroups.keys().next().value;
    if (oldestKey) memoryObservedGroups.delete(oldestKey);
  }

  await persistObservedGroupToRedis(record);
  return record;
}

/**
 * 查詢所有靜默捕捉到的群組（依最近活躍時間由新到舊排序）
 */
export async function getObservedGroups(): Promise<ObservedGroupRecord[]> {
  const merged = new Map<string, ObservedGroupRecord>();

  const client = getObservedGroupsRedisClient();
  if (client) {
    try {
      const all = await client.hgetall(REDIS_OBSERVED_GROUPS_KEY);
      if (all && typeof all === 'object') {
        for (const [gid, raw] of Object.entries(all)) {
          try {
            const parsed = JSON.parse(String(raw)) as ObservedGroupRecord;
            if (parsed?.groupId) {
              merged.set(gid, {
                ...parsed,
                allowed: isGroupAllowed(parsed.groupId),
              });
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }
    } catch (err: any) {
      console.warn('[Observed Groups Redis] 讀取失敗:', err.message);
    }
  }

  for (const [gid, rec] of memoryObservedGroups.entries()) {
    const prev = merged.get(gid);
    if (!prev || rec.lastSeenAt >= prev.lastSeenAt) {
      merged.set(gid, {
        ...rec,
        allowed: isGroupAllowed(rec.groupId),
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}

/**
 * 清除暫存的群組觀測紀錄（取得完 Group ID 後可呼叫清空）
 */
export async function clearObservedGroups(): Promise<void> {
  memoryObservedGroups.clear();
  const client = getObservedGroupsRedisClient();
  if (client) {
    try {
      await client.del(REDIS_OBSERVED_GROUPS_KEY);
    } catch (err: any) {
      console.warn('[Observed Groups Redis] 清除失敗:', err.message);
    }
  }
}
