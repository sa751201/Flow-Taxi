import fs from 'fs';
import path from 'path';
import IORedis from 'ioredis';
import pkg from 'xlsx';
import { env } from '../config/env.js';
import { getSilentRules, loadSilentRulesFromExcel } from './silent-questions.js';

const { readFile, utils } = pkg;

export interface SystemSettings {
  driverCancelPenaltyAmount: number;
  driverCancelPenaltyPoints: number;
  driverCancelModalTitle: string;
  driverCancelModalTemplate: string;
  cityBaseFare: number;
  cityPerKmFare: number;
  cityMinFare: number;
  cityMountainSurcharge: number;
  shortTripThresholdKm: number;
  shortTripRewardCount: number;
  shortTripDiscountAmount: number;
  dispatchWindowSeconds: number;
  reservationLeadMinutes: number;
  updatedAt: string;
  updatedBy?: string;
}

export interface ExcelSheetPreview {
  name: string;
  description: string;
  headers: string[];
  rows: string[][];
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  driverCancelPenaltyAmount: 100,
  driverCancelPenaltyPoints: 1,
  driverCancelModalTitle: '確定要取消這筆訂單嗎？',
  driverCancelModalTemplate: '此訂單已媒合成功，主動取消將記違規 {points} 點，並酌收取消違約金 NT$ {amount}。',
  cityBaseFare: 50,
  cityPerKmFare: 20,
  cityMinFare: 120,
  cityMountainSurcharge: 100,
  shortTripThresholdKm: 5,
  shortTripRewardCount: 3,
  shortTripDiscountAmount: 50,
  dispatchWindowSeconds: 30,
  reservationLeadMinutes: 30,
  updatedAt: new Date(0).toISOString(),
  updatedBy: 'default',
};

const REDIS_SYSTEM_SETTINGS_KEY = 'system:settings:v1';

let cachedSettings: SystemSettings = { ...DEFAULT_SYSTEM_SETTINGS };
let settingsRedisClient: any = null;
let settingsHydrated = false;
let settingsHydratePromise: Promise<void> | null = null;

function getSettingsRedisClient() {
  if (env.NODE_ENV === 'test' || !env.REDIS_URL || env.REDIS_URL.includes('localhost')) {
    return null;
  }
  if (!settingsRedisClient) {
    const Redis = (IORedis as any).default || IORedis;
    settingsRedisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      commandTimeout: 800,
      connectTimeout: 1000,
      lazyConnect: false,
    });
    settingsRedisClient.on('error', (err: any) => {
      console.warn('[System Settings Redis] Redis 連線異常:', err.message);
    });
  }
  return settingsRedisClient;
}

function sanitizeNumber(val: any, fallback: number, min: number = 0, max: number = 100000): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function mergeSettings(raw: Partial<SystemSettings>, base: SystemSettings = DEFAULT_SYSTEM_SETTINGS): SystemSettings {
  return {
    driverCancelPenaltyAmount: sanitizeNumber(raw.driverCancelPenaltyAmount, base.driverCancelPenaltyAmount, 0, 50000),
    driverCancelPenaltyPoints: sanitizeNumber(raw.driverCancelPenaltyPoints, base.driverCancelPenaltyPoints, 0, 100),
    driverCancelModalTitle:
      typeof raw.driverCancelModalTitle === 'string' && raw.driverCancelModalTitle.trim()
        ? raw.driverCancelModalTitle.trim().slice(0, 80)
        : base.driverCancelModalTitle,
    driverCancelModalTemplate:
      typeof raw.driverCancelModalTemplate === 'string' && raw.driverCancelModalTemplate.trim()
        ? raw.driverCancelModalTemplate.trim().slice(0, 300)
        : base.driverCancelModalTemplate,
    cityBaseFare: sanitizeNumber(raw.cityBaseFare, base.cityBaseFare, 0, 10000),
    cityPerKmFare: sanitizeNumber(raw.cityPerKmFare, base.cityPerKmFare, 0, 1000),
    cityMinFare: sanitizeNumber(raw.cityMinFare, base.cityMinFare, 0, 10000),
    cityMountainSurcharge: sanitizeNumber(raw.cityMountainSurcharge, base.cityMountainSurcharge, 0, 5000),
    shortTripThresholdKm: sanitizeNumber(raw.shortTripThresholdKm, base.shortTripThresholdKm, 1, 50),
    shortTripRewardCount: sanitizeNumber(raw.shortTripRewardCount, base.shortTripRewardCount, 1, 100),
    shortTripDiscountAmount: sanitizeNumber(raw.shortTripDiscountAmount, base.shortTripDiscountAmount, 0, 5000),
    dispatchWindowSeconds: sanitizeNumber(raw.dispatchWindowSeconds, base.dispatchWindowSeconds, 5, 300),
    reservationLeadMinutes: sanitizeNumber(raw.reservationLeadMinutes, base.reservationLeadMinutes, 5, 240),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : base.updatedBy,
  };
}

export async function hydrateSystemSettingsIfNeeded(): Promise<void> {
  if (settingsHydrated) return;
  if (settingsHydratePromise) return settingsHydratePromise;

  const client = getSettingsRedisClient();
  if (!client) {
    settingsHydrated = true;
    return;
  }

  settingsHydratePromise = (async () => {
    try {
      const raw = await client.get(REDIS_SYSTEM_SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        cachedSettings = mergeSettings(parsed, DEFAULT_SYSTEM_SETTINGS);
      }
      settingsHydrated = true;
    } catch (err: any) {
      console.warn('[System Settings] 從 Redis 讀取系統參數失敗:', err.message);
      settingsHydratePromise = null;
    }
  })();

  return settingsHydratePromise;
}

export async function getSystemSettings(): Promise<SystemSettings> {
  await hydrateSystemSettingsIfNeeded();
  return { ...cachedSettings };
}

export async function updateSystemSettings(
  patch: Partial<SystemSettings>,
  updatedBy: string = 'admin'
): Promise<SystemSettings> {
  await hydrateSystemSettingsIfNeeded();
  const next = mergeSettings(
    {
      ...patch,
      updatedAt: new Date().toISOString(),
      updatedBy,
    },
    cachedSettings
  );

  cachedSettings = next;
  settingsHydrated = true;

  const client = getSettingsRedisClient();
  if (client) {
    try {
      await client.set(REDIS_SYSTEM_SETTINGS_KEY, JSON.stringify(next));
    } catch (err: any) {
      console.warn('[System Settings] 寫入 Redis 系統參數失敗:', err.message);
    }
  }

  console.log(
    `[System Settings] ✅ 已更新系統參數 (取消罰款: $${next.driverCancelPenaltyAmount} / ${next.driverCancelPenaltyPoints} 點, 操作者: ${updatedBy})`
  );
  return { ...next };
}

export function resetSystemSettingsForTest(): void {
  cachedSettings = { ...DEFAULT_SYSTEM_SETTINGS };
  settingsHydrated = false;
  settingsHydratePromise = null;
}

/**
 * 將取消確認視窗文案範本中的 {amount} / {points} 替換為目前生效數值
 */
export function formatDriverCancelModalMessage(
  settings: Pick<SystemSettings, 'driverCancelPenaltyAmount' | 'driverCancelPenaltyPoints' | 'driverCancelModalTemplate'>
): string {
  const tpl = settings.driverCancelModalTemplate || DEFAULT_SYSTEM_SETTINGS.driverCancelModalTemplate;
  return tpl
    .replace(/\{amount\}/g, String(settings.driverCancelPenaltyAmount))
    .replace(/\{points\}/g, String(settings.driverCancelPenaltyPoints));
}

/**
 * 讀取專案中 config/派單系統參數表.xlsx 的各頁籤內容，供管理後台統一檢視 Excel 定義規則
 */
export function getExcelParameterSheets(reload: boolean = false): {
  fileExists: boolean;
  fileName: string;
  sheets: ExcelSheetPreview[];
} {
  const fileName = 'config/派單系統參數表.xlsx';
  const excelPath = path.resolve(process.cwd(), fileName);
  const sheets: ExcelSheetPreview[] = [];

  if (reload) {
    loadSilentRulesFromExcel();
  }

  const fileExists = fs.existsSync(excelPath);
  if (fileExists) {
    try {
      const wb = readFile(excelPath);
      const targetOrder = [
        '系統參數',
        '計費邏輯',
        '司機獎勵邏輯',
        '服務項目與表單',
        '會員與優惠券',
        '允許群組白名單',
      ];
      const sheetNames = [
        ...targetOrder.filter((n) => wb.SheetNames.includes(n)),
        ...wb.SheetNames.filter((n) => !targetOrder.includes(n) && n !== '說明' && n !== '司機資訊'),
      ];

      for (const name of sheetNames) {
        const ws = wb.Sheets[name];
        const raw: any[][] = utils.sheet_to_json(ws, { header: 1, defval: '' });
        const nonEmpty = raw
          .map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '').trim()) : []))
          .filter((row) => row.some((cell) => cell !== ''));

        if (nonEmpty.length === 0) continue;

        let description = '';
        let headerIdx = 0;

        // 偵測標題與說明列（本專案 Excel 多數在第 1 列標題、第 2 列說明、第 3~4 列才是表頭）
        if (nonEmpty.length >= 2 && nonEmpty[0].filter(Boolean).length === 1) {
          headerIdx = 1;
          if (nonEmpty.length >= 3 && nonEmpty[1].filter(Boolean).length === 1) {
            description = nonEmpty[1][0];
            headerIdx = 2;
          }
        }

        const rawHeaders = nonEmpty[headerIdx] || [];
        let maxCols = rawHeaders.length;
        for (let i = headerIdx + 1; i < nonEmpty.length; i++) {
          if (nonEmpty[i].length > maxCols) maxCols = nonEmpty[i].length;
        }
        // 去掉尾端全空欄位
        while (
          maxCols > 1 &&
          nonEmpty.slice(headerIdx).every((r) => !(r[maxCols - 1] || '').trim())
        ) {
          maxCols -= 1;
        }

        const headers = Array.from({ length: maxCols }, (_, idx) => rawHeaders[idx] || `欄位 ${idx + 1}`);
        const rows = nonEmpty
          .slice(headerIdx + 1)
          .map((r) => Array.from({ length: maxCols }, (_, idx) => r[idx] || ''));

        sheets.push({
          name,
          description,
          headers,
          rows,
        });
      }
    } catch (err: any) {
      console.warn('[System Settings] 解析 Excel 參數表失敗:', err.message);
    }
  }

  // 一併附加目前生效的靜默關鍵字規則表
  const silentRules = getSilentRules();
  sheets.push({
    name: '靜默問題關鍵字',
    description: '乘客訊息命中以下關鍵字時，機器人靜默並通知幹部群組轉由真人客服處理',
    headers: ['關鍵字', '分類', '通知幹部', '說明'],
    rows: silentRules.map((r) => [r.keyword, r.category, r.notifyAdmin ? '是' : '否', r.note || '']),
  });

  return { fileExists, fileName, sheets };
}
