import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordObservedGroup,
  getObservedGroups,
  clearObservedGroups,
} from '../../src/services/observed-groups.js';

describe('observed-groups 靜默群組捕捉', () => {
  beforeEach(async () => {
    await clearObservedGroups();
  });

  it('應可靜默記錄群組 ID 與群組名稱，並依最新時間排序回傳', async () => {
    await recordObservedGroup('C_group_alpha_111', {
      eventType: 'join',
      groupName: '福露正式司機群',
    });

    // 稍後記錄第二個群組
    await new Promise((r) => setTimeout(r, 10));
    await recordObservedGroup('C_group_beta_222', {
      eventType: 'join',
      groupName: '福露幹部群組',
    });

    const groups = await getObservedGroups();
    expect(groups).toHaveLength(2);
    expect(groups[0].groupId).toBe('C_group_beta_222');
    expect(groups[0].groupName).toBe('福露幹部群組');
    expect(groups[1].groupId).toBe('C_group_alpha_111');
    expect(groups[1].groupName).toBe('福露正式司機群');

    await clearObservedGroups();
    expect(await getObservedGroups()).toHaveLength(0);
  });
});
