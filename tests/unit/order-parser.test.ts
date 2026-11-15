import { describe, it, expect } from 'vitest';
import { parseCustomerOrderMessage, cleanAddressAndExtractTime } from '../../src/services/order-parser.js';
import { parseScheduledTimeString } from '../../src/services/reservation.js';

describe('Customer Order Parser Unit Tests', () => {
  it('應正確解析包含時間後綴與群組範本之預約單（使用者附圖真實案例）', () => {
    const rawText = `⋱ ⋮ ⋰ 乘車預約單 ⋰ ⋮ ⋱
—————————————
暱稱：鍾志偉
日期：11/14
時間：現在要車免填
上車：中山區雙城街18號上車時間04:50
下車：三重區溪尾街跟仁愛路口05:15
人數：3
備註：
（請加上區域，方便小編快速尋車）`;

    const parsed = parseCustomerOrderMessage(rawText);

    expect(parsed.isOrderTemplate).toBe(true);
    expect(parsed.customerName).toBe('鍾志偉');
    // 上車地址應被清洗，移除「上車時間04:50」
    expect(parsed.pickupAddress).toBe('中山區雙城街18號');
    // 下車地址應被清洗，移除「05:15」
    expect(parsed.dropoffAddress).toBe('三重區溪尾街跟仁愛路口');
    expect(parsed.passengerCount).toBe(3);
    // 日期 11/14 與上車時間 04:50 應成功組合
    expect(parsed.scheduledTimeText).toBe('11/14 04:50');
    // 公版提示備註應被過濾，不存為髒資料
    expect(parsed.note).toBeUndefined();

    // 驗證時間能被 parseScheduledTimeString 正確解析為指定日期時間
    const reservation = parseScheduledTimeString(parsed.scheduledTimeText);
    expect(reservation).not.toBeNull();
    expect(reservation?.formattedText).toContain('11/14 04:50');
  });

  it('應正確解析官方標準 1-4 點叫車格式', () => {
    const rawText = `1. 上車地點：台北車站東三門
2. 下車地點：板橋車站西門
3. 人數：2
4. 乘車時間：明天上午9點`;

    const parsed = parseCustomerOrderMessage(rawText);

    expect(parsed.isOrderTemplate).toBe(true);
    expect(parsed.pickupAddress).toBe('台北車站東三門');
    expect(parsed.dropoffAddress).toBe('板橋車站西門');
    expect(parsed.passengerCount).toBe(2);
    expect(parsed.scheduledTimeText).toBe('明天上午9點');
  });

  it('即時單（填寫現在要車免填且無指定時間）應正確判定為即時單', () => {
    const rawText = `上車地點：台北市信義區市府路1號
下車地點：松山車站
人數：1
乘車時間：現在要車免填`;

    const parsed = parseCustomerOrderMessage(rawText);

    expect(parsed.isOrderTemplate).toBe(true);
    expect(parsed.pickupAddress).toBe('台北市信義區市府路1號');
    expect(parsed.dropoffAddress).toBe('松山車站');
    expect(parsed.passengerCount).toBe(1);
    expect(parsed.scheduledTimeText).toBeUndefined();
  });

  it('cleanAddressAndExtractTime 應能精確分離地址與各式時間格式', () => {
    expect(cleanAddressAndExtractTime('中山區雙城街18號上車時間04:50')).toEqual({
      address: '中山區雙城街18號',
      extractedTime: '04:50',
    });

    expect(cleanAddressAndExtractTime('內湖高中 17點30分')).toEqual({
      address: '內湖高中',
      extractedTime: '17點30分',
    });

    expect(cleanAddressAndExtractTime('台北車站 出發時間 8:00')).toEqual({
      address: '台北車站',
      extractedTime: '8:00',
    });

    expect(cleanAddressAndExtractTime('南港展覽館一館')).toEqual({
      address: '南港展覽館一館',
      extractedTime: null,
    });
  });
});
