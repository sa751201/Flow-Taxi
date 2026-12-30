import { describe, it, expect, beforeEach } from 'vitest';
import {
  getDispatchMode,
  isManualTakeoverActive,
  setDispatchMode,
  handleAdminGroupCommand,
} from '../../src/services/admin-control.js';

describe('admin-control 自動回覆與人工接管開關', () => {
  beforeEach(async () => {
    await setDispatchMode('auto', 'test');
  });

  it('預設為 auto（自動回覆開啟），切換 manual 後 isManualTakeoverActive 為 true', async () => {
    expect(await getDispatchMode()).toBe('auto');
    expect(await isManualTakeoverActive()).toBe(false);

    await setDispatchMode('manual', 'tester', '測試關閉');
    expect(await getDispatchMode()).toBe('manual');
    expect(await isManualTakeoverActive()).toBe(true);
  });

  it('支援幹部群組指令「關閉自動回覆」與「開啟自動回覆」切換狀態', async () => {
    const offMsg = await handleAdminGroupCommand('關閉自動回覆', '王幹部');
    expect(offMsg).not.toBeNull();
    expect(await getDispatchMode()).toBe('manual');
    expect(await isManualTakeoverActive()).toBe(true);

    const statusOff = await handleAdminGroupCommand('狀態', '王幹部');
    expect(statusOff && statusOff.type === 'text' ? statusOff.text : '').toContain('自動回覆已關閉');

    const onMsg = await handleAdminGroupCommand('開啟自動回覆', '王幹部');
    expect(onMsg).not.toBeNull();
    expect(await getDispatchMode()).toBe('auto');
    expect(await isManualTakeoverActive()).toBe(false);

    const statusOn = await handleAdminGroupCommand('狀態', '王幹部');
    expect(statusOn && statusOn.type === 'text' ? statusOn.text : '').toContain('自動回覆開啟');
  });
});
