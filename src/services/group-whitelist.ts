import fs from 'fs';
import path from 'path';
import pkg from 'xlsx';
import { env } from '../config/env.js';

const { readFile, utils } = pkg;

export interface AllowedGroup {
  name: string;
  groupId: string;
  status: 'active' | 'inactive';
  note?: string;
}

/**
 * 從 Excel 參數表「允許群組白名單」頁籤讀取授權群組清單
 */
export function getAllowedGroups(): AllowedGroup[] {
  const allowedGroups: AllowedGroup[] = [];

  // 保底：若環境變數有 DRIVER_GROUP_ID，自動視為預設白名單
  if (env.DRIVER_GROUP_ID) {
    allowedGroups.push({
      name: '預設司機群組 (Env)',
      groupId: env.DRIVER_GROUP_ID,
      status: 'active',
      note: '來自環境變數 DRIVER_GROUP_ID',
    });
  }

  // 幹部群組保底白名單
  if (env.ADMIN_GROUP_ID) {
    allowedGroups.push({
      name: '預設幹部群組 (Env)',
      groupId: env.ADMIN_GROUP_ID,
      status: 'active',
      note: '來自環境變數 ADMIN_GROUP_ID',
    });
  }

  const excelPath = path.resolve(process.cwd(), 'config/派單系統參數表.xlsx');
  if (!fs.existsSync(excelPath)) {
    return allowedGroups;
  }

  try {
    const wb = readFile(excelPath);
    const sheetName = '允許群組白名單';
    if (!wb.SheetNames.includes(sheetName)) {
      return allowedGroups;
    }

    const ws = wb.Sheets[sheetName];
    // 轉為二維陣列 (跳過標題前2行)
    const rawData: any[][] = utils.sheet_to_json(ws, { header: 1 });
    
    // 第 0 列: 說明標題, 第 1 列: 欄位表頭 ['群組名稱', 'LINE Group ID', '狀態', '備註']
    for (let i = 2; i < rawData.length; i++) {
      const row = rawData[i];
      if (!row || row.length < 2) continue;

      const name = String(row[0] || '').trim();
      const groupId = String(row[1] || '').trim();
      const status = String(row[2] || 'active').trim().toLowerCase();
      const note = String(row[3] || '').trim();

      if (groupId && groupId.startsWith('C')) {
        allowedGroups.push({
          name: name || '未命名群組',
          groupId,
          status: status === 'inactive' ? 'inactive' : 'active',
          note,
        });
      }
    }
  } catch (err: any) {
    console.warn('[Group Whitelist] 讀取參數表群組白名單失敗，使用保底名單:', err.message);
  }

  return allowedGroups;
}

/**
 * 檢查指定的 groupId 是否在參數表的啟用白名單中
 */
export function isGroupAllowed(groupId: string): boolean {
  if (!groupId) return false;
  const groups = getAllowedGroups();
  const matched = groups.find((g) => g.groupId === groupId && g.status === 'active');
  return Boolean(matched);
}

/**
 * 檢查指定的 groupId 是否為幹部管理群組
 */
export function isAdminGroup(groupId: string): boolean {
  if (!groupId) return false;
  if (env.ADMIN_GROUP_ID && env.ADMIN_GROUP_ID === groupId) {
    return true;
  }
  const groups = getAllowedGroups();
  const matched = groups.find(
    (g) => g.groupId === groupId && g.status === 'active' && (g.name.includes('幹部') || g.name.includes('管理') || g.note?.includes('admin'))
  );
  return Boolean(matched);
}

/**
 * 檢查是否已設定專屬的幹部／管理員群組
 */
export function hasDedicatedAdminGroup(): boolean {
  if (env.ADMIN_GROUP_ID && env.ADMIN_GROUP_ID.trim()) {
    return true;
  }
  const groups = getAllowedGroups();
  return groups.some(
    (g) => g.status === 'active' && (g.name.includes('幹部') || g.name.includes('管理') || g.note?.includes('admin'))
  );
}

/**
 * 檢查指定 LINE User ID 是否列於 ADMIN_USER_IDS 管理員名單
 */
export function isAdminUser(userId?: string): boolean {
  if (!userId || !env.ADMIN_USER_IDS) return false;
  const ids = env.ADMIN_USER_IDS
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(userId);
}

/**
 * 檢查在該群組中是否允許執行管理員查詢／控制指令：
 * 1. 專屬幹部群組（isAdminGroup）：群內皆可執行
 * 2. 若有設定 ADMIN_USER_IDS：僅名單內管理員可在任一授權群組執行
 * 3. 若尚未設定獨立 ADMIN_GROUP_ID 與 ADMIN_USER_IDS（例如測試群階段）：允許於預設群組（getAdminGroupId()）執行
 */
export function canRunAdminCommandInGroup(groupId: string, userId?: string): boolean {
  if (!groupId || !isGroupAllowed(groupId)) return false;
  if (isAdminGroup(groupId)) return true;

  const hasConfiguredAdminUsers = Boolean(env.ADMIN_USER_IDS && env.ADMIN_USER_IDS.trim());
  if (hasConfiguredAdminUsers) {
    return isAdminUser(userId);
  }

  if (!hasDedicatedAdminGroup() && groupId === getAdminGroupId()) {
    return true;
  }

  return false;
}

/**
 * 取得管理群組 Group ID（優先讀取 env.ADMIN_GROUP_ID，次取白名單中之幹部/管理群組，保底使用 DRIVER_GROUP_ID）
 */
export function getAdminGroupId(): string {
  if (env.ADMIN_GROUP_ID && env.ADMIN_GROUP_ID.trim()) {
    return env.ADMIN_GROUP_ID.trim();
  }
  const groups = getAllowedGroups();
  const adminGroup = groups.find(
    (g) => g.status === 'active' && (g.name.includes('幹部') || g.name.includes('管理') || g.note?.includes('admin'))
  );
  if (adminGroup?.groupId) {
    return adminGroup.groupId;
  }
  return env.DRIVER_GROUP_ID || '';
}
