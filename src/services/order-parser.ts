/**
 * 乘客叫車與預約單文字解析服務 (Order Parser)
 *
 * 支援格式：
 * 1. 官方標準 [1-4] 範本：
 *    1. 上車地點：台北車站
 *    2. 下車地點：板橋車站
 *    3. 人數：2
 *    4. 乘車時間：明天上午9點
 *
 * 2. 自由格式 / 群組乘車預約單範本：
 *    ⋱ ⋮ ⋰ 乘車預約單 ⋰ ⋮ ⋱
 *    暱稱：鍾志偉
 *    日期：11/14
 *    時間：現在要車免填
 *    上車：中山區雙城街18號上車時間04:50
 *    下車：三重區溪尾街跟仁愛路口05:15
 *    人數：3
 *    備註：（請加上區域，方便小編快速尋車）
 *
 * 3. 智慧容錯能力：
 *    - 自動剝離上車/下車地點末端夾帶的時間字串（例如「上車時間04:50」、「05:15」），還原純淨實體地址。
 *    - 遇到「時間：現在要車免填」等提示詞時，若地址或其他欄位有指定時間，以指定時間為準。
 *    - 支援「日期」與「時間」跨行合併（如 日期：11/14 + 上車時間 04:50 -> 11/14 04:50）。
 */

export interface ParsedCustomerOrder {
  customerName?: string;
  phone?: string;
  serviceType: 'city' | 'airport';
  airportTransferType?: string;
  flightNumber?: string;
  luggage?: string;
  pickupAddress: string;
  dropoffAddress?: string;
  passengerCount: number;
  scheduledTimeText?: string;
  note?: string;
  isOrderTemplate: boolean;
}

/**
 * 智慧清洗地址並提取尾端夾帶的時間字串 (例如「上車時間04:50」或「05:15」)
 */
export function cleanAddressAndExtractTime(raw: string): { address: string; extractedTime: string | null } {
  if (!raw) return { address: '', extractedTime: null };
  let addr = raw.trim();
  let extractedTime: string | null = null;

  // 1. 匹配尾端或夾帶的「上車時間 04:50」、「出發時間 04:50」、「時間: 04:50」、「04:50」
  // 支援格式：04:50 / 4:50 / 04點50分 / 4點半 / 4點
  const timeRegex = /[\s,，]*(?:上車時間|下車時間|出發時間|到達時間|預約時間|乘車時間|時間)?[\s:：]*([0-2]?\d[:：點時][0-5]\d(?:分)?|[0-2]?\d[點時](?:[0-5]\d(?:分)?)?|[0-2]?\d[點時]半)\s*$/;
  const match = addr.match(timeRegex);
  if (match) {
    extractedTime = match[1].replace('：', ':').replace('時', '點');
    addr = addr.slice(0, match.index).trim();
  }

  // 清除尾端殘留的「上車時間」、「時間」等空標籤
  addr = addr.replace(/[\s,，]*(?:上車時間|下車時間|出發時間|到達時間|預約時間|乘車時間|時間)[\s:：]*$/, '').trim();

  return { address: addr, extractedTime };
}

/**
 * 解析乘客送出的叫車或預約單文字
 */
export function parseCustomerOrderMessage(text: string): ParsedCustomerOrder {
  if (!text || typeof text !== 'string') {
    return { serviceType: 'city', pickupAddress: '', passengerCount: 1, isOrderTemplate: false };
  }

  const lines = text.split(/\r?\n/);
  let pickupRaw = '';
  let dropoffRaw = '';
  let passengerCount: number | undefined = undefined;
  let customerName: string | undefined = undefined;
  let phone: string | undefined = undefined;
  let airportTransferType: string | undefined = undefined;
  let flightNumber: string | undefined = undefined;
  let luggage: string | undefined = undefined;
  let rawDate: string | undefined = undefined;
  let rawTime: string | undefined = undefined;
  let customNote: string | undefined = undefined;
  let matchedKeysCount = 0;
  let hasAirportField = false;

  for (const line of lines) {
    const cleaned = line.trim();
    if (!cleaned) continue;

    // 0a. 送機 / 接機
    const transferMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:送機\s*[/／]\s*接機|接機\s*[/／]\s*送機|接送類型)[\s：:]*(.*)$/i);
    if (transferMatch) {
      hasAirportField = true;
      const val = transferMatch[1].trim();
      if (val) airportTransferType = val;
      matchedKeysCount++;
      continue;
    }

    // 0b. 航班 (過濾「（接機必填）（出國免填）」等提示文字)
    const flightMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:航班|航班編號|班機)[\s：:]*(.*)$/i);
    if (flightMatch) {
      hasAirportField = true;
      const val = flightMatch[1]
        .replace(/[（(]接機必填[）)]/g, '')
        .replace(/[（(]出國免填[）)]/g, '')
        .replace(/[（(]送機免填[）)]/g, '')
        .trim();
      if (val && val !== '無' && val !== '免填') {
        flightNumber = val;
      }
      matchedKeysCount++;
      continue;
    }

    // 0c. 行李件數及尺寸 / 行李及尺吋 / 行李件數 / 行李
    const luggageMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:行李件數及尺[吋寸]|行李及尺[吋寸]|行李件數|行李數量|行李)[\s：:]*(.*)$/i);
    if (luggageMatch) {
      hasAirportField = true;
      const val = luggageMatch[1]
        .replace(/[（(]例[:：][^）)]*[）)]/g, '')
        .trim();
      if (val && val !== '無' && val !== '免填') {
        luggage = val;
      }
      matchedKeysCount++;
      continue;
    }

    // 0d. 電話 / 手機
    const phoneMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:電話|聯絡電話|手機)[\s：:]+(.+)$/i);
    if (phoneMatch) {
      const val = phoneMatch[1].trim();
      if (val && !val.includes('免填')) {
        phone = val;
        matchedKeysCount++;
      }
      continue;
    }

    // 1. 暱稱 / 姓名 / 稱呼
    const nameMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:暱稱|姓名|稱呼|乘客|聯絡人)[\s：:]+(.+)$/i);
    if (nameMatch) {
      const val = nameMatch[1].trim();
      if (val && !val.includes('免填')) {
        customerName = val;
        matchedKeysCount++;
      }
      continue;
    }

    // 2. 日期 (如: 11/14 或 2026/11/14 或 明天)
    const dateMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:日期|乘車日期|預約日期)[\s：:]+(.+)$/i);
    if (dateMatch) {
      const val = dateMatch[1].trim();
      if (val && !val.includes('免填') && val !== '現在') {
        rawDate = val;
        matchedKeysCount++;
      }
      continue;
    }

    // 3. 上車地點
    if (
      cleaned.includes('上車地點') ||
      cleaned.includes('上車：') ||
      cleaned.includes('上車:') ||
      /^[0-9一二三四五六七八九十\.\s]*上車[\s：:]*/.test(cleaned)
    ) {
      pickupRaw = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*[上車地點]+[\s：:]*/, '').trim();
      matchedKeysCount++;
      continue;
    }

    // 4. 下車地點 / 目的 / 目的地
    if (
      cleaned.includes('下車地點') ||
      cleaned.includes('下車：') ||
      cleaned.includes('下車:') ||
      /^[0-9一二三四五六七八九十\.\s]*(?:下車|目的地?)[\s：:]*/.test(cleaned)
    ) {
      dropoffRaw = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*(?:下車地點|下車|目的地|目的)[\s：:]*/, '').trim();
      matchedKeysCount++;
      continue;
    }

    // 5. 人數
    if (cleaned.includes('人數') && !cleaned.includes('乘車時間')) {
      const countStr = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*[人數]+[\s：:]*/, '').trim();
      const match = countStr.match(/\d+/);
      if (match) passengerCount = parseInt(match[0], 10);
      matchedKeysCount++;
      continue;
    }

    // 6. 乘車時間與人數 (複合舊格式)
    if (cleaned.includes('乘車時間與人數')) {
      const oldStr = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*[乘車時間與人數]+[\s：:]*/, '').trim();
      const match = oldStr.match(/\d+/);
      if (match) passengerCount = parseInt(match[0], 10);
      if (oldStr.includes('分') || oldStr.includes('點') || oldStr.includes(':')) {
        rawTime = oldStr;
      }
      matchedKeysCount++;
      continue;
    }

    // 7. 時間 / 乘車時間
    const timeMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:乘車時間|時間|預約時間|出發時間)[\s：:]+(.+)$/i);
    if (timeMatch) {
      const val = timeMatch[1].trim();
      if (val && !val.includes('現在要車免填') && val !== '免填' && val !== '現在') {
        rawTime = val;
      }
      matchedKeysCount++;
      continue;
    }

    // 8. 備註 (支援前方帶有 ⚠️ / 📌 等符號)
    const noteMatch = cleaned.match(/^(?:[0-9一二三四五六七八九十\.\s⚠️📌📝]+)?(?:備註事項|備註|附註)[\s：:]*(.*)$/i);
    if (noteMatch) {
      const val = noteMatch[1].trim();
      // 過濾公版預設提示句（如「（請加上區域，方便小編快速尋車）」）
      if (val && !val.includes('請加上區域') && !val.includes('方便小編快速尋車') && val !== '無') {
        customNote = val;
      }
      matchedKeysCount++;
      continue;
    }
  }

  // 智慧清洗地址並提取尾端附帶之時間
  const pickupClean = cleanAddressAndExtractTime(pickupRaw);
  const cleanPickupAddr = pickupClean.address;
  const pickupExtractedTime = pickupClean.extractedTime;

  const dropoffClean = cleanAddressAndExtractTime(dropoffRaw);
  const cleanDropoffAddr = dropoffClean.address;

  // 決定最終預約時間字串
  // 優先順序：顯式填寫的時間 > 從上車地址提取到的時間
  const effectiveTime = rawTime || pickupExtractedTime;
  let scheduledTimeText: string | undefined = undefined;

  if (rawDate && effectiveTime) {
    if (rawDate.includes(':') || rawDate.includes('點')) {
      scheduledTimeText = rawDate;
    } else {
      scheduledTimeText = `${rawDate} ${effectiveTime}`;
    }
  } else if (effectiveTime) {
    scheduledTimeText = effectiveTime;
  } else if (rawDate) {
    scheduledTimeText = rawDate;
  }

  // 判斷服務類型（是否為機場接送/預約單）
  const isAirport =
    hasAirportField ||
    Boolean(airportTransferType || flightNumber || luggage) ||
    text.includes('福露機場') ||
    text.includes('機場表格');

  // 判斷是否為叫車模版訊息
  const isOrderTemplate =
    matchedKeysCount >= 2 ||
    Boolean(cleanPickupAddr) ||
    text.includes('乘車預約單') ||
    text.includes('上車地點') ||
    (text.includes('上車') && (text.includes('下車') || text.includes('目的')));

  return {
    customerName,
    phone,
    serviceType: isAirport ? 'airport' : 'city',
    airportTransferType,
    flightNumber,
    luggage,
    pickupAddress: cleanPickupAddr,
    dropoffAddress: cleanDropoffAddr || undefined,
    passengerCount: passengerCount || 1,
    scheduledTimeText,
    note: customNote,
    isOrderTemplate,
  };
}

