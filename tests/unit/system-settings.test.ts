import { describe, it, expect, beforeEach } from 'vitest';
import {
  getSystemSettings,
  updateSystemSettings,
  resetSystemSettingsForTest,
  formatDriverCancelModalMessage,
  getExcelParameterSheets,
} from '../../src/services/system-settings.js';

describe('System Settings & Excel Parameter Table Tests', () => {
  beforeEach(() => {
    resetSystemSettingsForTest();
  });

  it('預設應提供合理的取消確認視窗文案與 NT$ 100 / 1 點罰則', async () => {
    const s = await getSystemSettings();
    expect(s.driverCancelPenaltyAmount).toBe(100);
    expect(s.driverCancelPenaltyPoints).toBe(1);
    expect(s.driverCancelModalTitle).toBe('確定要取消這筆訂單嗎？');

    const msg = formatDriverCancelModalMessage(s);
    expect(msg).toContain('1 點');
    expect(msg).toContain('NT$ 100');
  });

  it('後台更新取消違約金金額、計點與文案範本後應即時反映到格式化訊息', async () => {
    const updated = await updateSystemSettings(
      {
        driverCancelPenaltyAmount: 250,
        driverCancelPenaltyPoints: 2,
        driverCancelModalTitle: '請再次確認是否取消行程',
        driverCancelModalTemplate: '媒合後取消將計違規 {points} 點並酌收違約金 NT$ {amount}，確定繼續嗎？',
      },
      'admin-boss'
    );

    expect(updated.driverCancelPenaltyAmount).toBe(250);
    expect(updated.driverCancelPenaltyPoints).toBe(2);
    expect(updated.updatedBy).toBe('admin-boss');

    const fetched = await getSystemSettings();
    expect(fetched.driverCancelPenaltyAmount).toBe(250);
    expect(formatDriverCancelModalMessage(fetched)).toBe(
      '媒合後取消將計違規 2 點並酌收違約金 NT$ 250，確定繼續嗎？'
    );
  });

  it('應正確讀取 config/派單系統參數表.xlsx 各頁籤並附帶靜默問題關鍵字表', () => {
    const excel = getExcelParameterSheets(false);
    expect(excel.fileExists).toBe(true);
    const names = excel.sheets.map((s) => s.name);
    expect(names).toContain('計費邏輯');
    expect(names).toContain('司機獎勵邏輯');
    expect(names).toContain('服務項目與表單');
    expect(names).toContain('系統參數');
    expect(names).toContain('靜默問題關鍵字');

    const fareSheet = excel.sheets.find((s) => s.name === '計費邏輯');
    expect(fareSheet?.headers.length).toBeGreaterThanOrEqual(4);
    expect(fareSheet?.rows.length).toBeGreaterThanOrEqual(3);
  });
});
