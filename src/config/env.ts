import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const envSchema = z.object({
  // LINE
  LINE_CHANNEL_SECRET: z.string().optional().default(''),
  LINE_CHANNEL_ACCESS_TOKEN: z.string().optional().default(''),
  LIFF_ID: z.string().optional().default(''),
  DRIVER_GROUP_ID: z.string().optional().default('C5179346ac8b2f3312cabe051ca818355'),
  ADMIN_GROUP_ID: z.string().optional().default(''),
  ADMIN_USER_IDS: z.string().optional().default(''), // 逗號分隔的管理員 LINE User ID（選填，可在司機群組執行管理員指令）
  DAILY_REPORT_TIME: z.string().optional().default('23:00'), // 格式 HH:mm，預設每晚 23:00
  DRIVER_RICH_MENU_ID: z.string().optional().default('richmenu-ba11011f94290fc2d2b2d28aa0a93916'), // 司機專屬圖文選單 ID
  PASSENGER_RICH_MENU_ID: z.string().optional().default(''), // 乘客預設圖文選單 ID
  OFFICIAL_ACCOUNT_URL: z.string().optional().default('https://line.me/R/ti/p/@688muuaw'), // 1:1 OA 連結 (目前為 TAXI測試MAPI，未來可換回福露 https://lin.ee/AOp42u7)

  // Database / Supabase
  DATABASE_URL: z.string().optional(),
  SUPABASE_URL: z.string().optional().default(''),
  SUPABASE_SERVICE_KEY: z.string().optional().default(''),

  // Claude & Google
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  GOOGLE_MAPS_API_KEY: z.string().optional().default(''),

  // Redis
  REDIS_URL: z.string().optional().default('redis://localhost:6379'),

  // Business Parameters
  DISPATCH_WINDOW_SECONDS: z.coerce.number().default(30),
  NO_DRIVER_EXPAND_SECONDS: z.coerce.number().default(30),

  // Server & Multi-Service Deployment
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  APP_BASE_URL: z.string().optional().default(''),
  RAILWAY_PUBLIC_DOMAIN: z.string().optional().default(''),
  ENABLE_MOCK_ORDERS: z.string().optional().default('false'),
  // 預設派單／自動回覆模式：auto = 開啟機器人自動回覆與派單，manual = 關閉自動回覆（人工接管）
  DEFAULT_DISPATCH_MODE: z.enum(['auto', 'manual']).optional().default('auto'),
});

export type Env = z.infer<typeof envSchema>;

export const env = envSchema.parse(process.env);

/**
 * 動態取得目前服務的對外 Base URL（優先使用 APP_BASE_URL，次取 Railway 內建的 RAILWAY_PUBLIC_DOMAIN）
 */
export function getAppBaseUrl(): string {
  if (env.APP_BASE_URL && env.APP_BASE_URL.trim()) {
    return env.APP_BASE_URL.trim().replace(/\/+$/, '');
  }
  if (env.RAILWAY_PUBLIC_DOMAIN && env.RAILWAY_PUBLIC_DOMAIN.trim()) {
    const cleanDomain = env.RAILWAY_PUBLIC_DOMAIN
      .trim()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    return `https://${cleanDomain}`;
  }
  return 'https://flow-taxi-production.up.railway.app';
}
