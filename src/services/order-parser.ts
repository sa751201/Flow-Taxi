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
  let explicitImmediateTime = false;
  let customNote: string | undefined = undefined;
  const extraNotes: string[] = [];
  let matchedKeysCount = 0;
  let hasAirportField = false;
  let pendingField: 'pickup' | 'dropoff' | 'note' | null = null;

  // 常見叫車開場白或分隔線，不應誤收入備註
  const isIgnorableFillerLine = (s: string) =>
    /^[—\-_=~～⋱⋮⋰\s]+$/.test(s) ||
    /^(?:我要一台車|給我一台車|我要叫車|叫車|派一台車|麻煩派一台車|乘車預約單|福露機場表格|🥇|🌊)/.test(s) ||
    s.includes('請加上區域') ||
    s.includes('方便小編快速尋車');

  for (const line of lines) {
    const cleaned = line.trim();
    if (!cleaned) continue;

    // 0a. 送機 / 接機
    const transferMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:送機\s*[/／]\s*接機|接機\s*[/／]\s*送機|接送類型)[\s：:]*(.*)$/i);
    if (transferMatch) {
      pendingField = null;
      hasAirportField = true;
      const val = transferMatch[1].trim();
      if (val) airportTransferType = val;
      matchedKeysCount++;
      continue;
    }

    // 0b. 航班 (過濾「（接機必填）（出國免填）」等提示文字)
    const flightMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:航班|航班編號|班機)[\s：:]*(.*)$/i);
    if (flightMatch) {
      pendingField = null;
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

    // 0c. 行李件數及尺寸 / 行李及尺吋 / 行李件數 / 行李數量 / 行李
    const luggageMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:行李件數及尺[吋寸]|行李及尺[吋寸]|行李件數|行李數量|行李)[\s：:]*(.*)$/i);
    if (luggageMatch) {
      pendingField = null;
      const val = luggageMatch[1]
        .replace(/[（(]例[:：][^）)]*[）)]/g, '')
        .trim();
      if (val && val !== '無' && val !== '免填') {
        luggage = val;
        if (cleaned.includes('尺寸') || cleaned.includes('尺吋')) {
          hasAirportField = true;
        }
      }
      matchedKeysCount++;
      continue;
    }

    // 0d. 電話 / 手機 / 手機號碼
    const phoneMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:電話號碼|聯絡電話|手機號碼|電話|手機)[\s：:]+(.+)$/i);
    if (phoneMatch) {
      pendingField = null;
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
      pendingField = null;
      const val = nameMatch[1].trim();
      if (val && !val.includes('免填')) {
        customerName = val;
        matchedKeysCount++;
      }
      continue;
    }

    // 2. 日期 (如: 11/14 或 2026/11/14 或 115/12/20 或 明天；空白亦正常略過不落入備註)
    const dateMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:乘車日期|預約日期|日期)[\s：:]*(.*)$/i);
    if (dateMatch) {
      pendingField = null;
      const val = dateMatch[1].trim();
      if (val && !val.includes('免填') && val !== '現在' && val !== '當日' && val !== '今日' && val !== '今天') {
        rawDate = val;
      }
      matchedKeysCount++;
      continue;
    }

    // 3. 上車地點 / 上車地址 / 上車點 / 上車（支援換行填寫值）
    const pickupLabelMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:上車地點|上車地址|上車點|上車)[\s：:]*(.*)$/);
    if (pickupLabelMatch) {
      const val = pickupLabelMatch[1].trim();
      if (val) {
        pickupRaw = val;
        pendingField = null;
      } else {
        pendingField = 'pickup';
      }
      matchedKeysCount++;
      continue;
    }

    // 4. 下車地點 / 下車地址 / 下車點 / 下車 / 目的地 / 目的（支援換行填寫值）
    const dropoffLabelMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:下車地點|下車地址|下車點|下車|目的地|目的)[\s：:]*(.*)$/);
    if (dropoffLabelMatch) {
      const val = dropoffLabelMatch[1].trim();
      if (val) {
        dropoffRaw = val;
        pendingField = null;
      } else {
        pendingField = 'dropoff';
      }
      matchedKeysCount++;
      continue;
    }

    // 5. 人數 / 乘坐人數 / 乘車人數
    if (cleaned.includes('人數') && !cleaned.includes('乘車時間')) {
      pendingField = null;
      const countStr = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*(?:乘坐人數|乘車人數|搭乘人數|人數)[\s：:]*/, '').trim();
      const match = countStr.match(/\d+/);
      if (match) passengerCount = parseInt(match[0], 10);
      matchedKeysCount++;
      continue;
    }

    // 6. 乘車時間與人數 (複合舊格式)
    if (cleaned.includes('乘車時間與人數')) {
      pendingField = null;
      const oldStr = cleaned.replace(/^[0-9一二三四五六七八九十\.\s]*乘車時間與人數[\s：:]*/, '').trim();
      const match = oldStr.match(/\d+/);
      if (match) passengerCount = parseInt(match[0], 10);
      if (oldStr.includes('分') || oldStr.includes('點') || oldStr.includes(':')) {
        rawTime = oldStr;
      }
      matchedKeysCount++;
      continue;
    }

    // 7. 時間 / 乘車時間（允許空白值如「4. 乘車時間：」，不落入備註且判定為即時單）
    const timeMatch = cleaned.match(/^[0-9一二三四五六七八九十\.\s]*(?:乘車時間|預約時間|出發時間|時間)[\s：:]*(.*)$/i);
    if (timeMatch) {
      pendingField = null;
      const val = timeMatch[1].trim();
      if (
        !val ||
        val === '現在' ||
        val === '現在要車' ||
        val === '馬上' ||
        val === '立刻' ||
        val === '無' ||
        val === '免填' ||
        val.includes('現在要車免填') ||
        val.includes('免填')
      ) {
        explicitImmediateTime = true;
      } else {
        rawTime = val;
      }
      matchedKeysCount++;
      continue;
    }

    // 8. 備註 / 其他備註 / 備註事項 (支援前方帶有 ⚠️ / 📌 等符號與換行填寫)
    const noteMatch = cleaned.match(/^(?:[0-9一二三四五六七八九十\.\s⚠️📌📝]+)?(?:其他備註|備註事項|特殊需求|備註|附註)[\s：:]*(.*)$/i);
    if (noteMatch) {
      const val = noteMatch[1].trim();
      if (!val) {
        pendingField = 'note';
      } else {
        pendingField = null;
        if (!val.includes('請加上區域') && !val.includes('方便小編快速尋車') && val !== '無') {
          customNote = val;
        }
      }
      matchedKeysCount++;
      continue;
    }

    // 9. 處理換行欄位值（例如「上車地點\n板橋民生路三段323號」或「下車地點\n板橋南雅夜市」）
    if (pendingField === 'pickup') {
      pickupRaw = cleaned;
      pendingField = null;
      continue;
    }
    if (pendingField === 'dropoff') {
      dropoffRaw = cleaned;
      pendingField = null;
      continue;
    }
    if (pendingField === 'note') {
      pendingField = null;
      if (!isIgnorableFillerLine(cleaned) && cleaned !== '無') {
        customNote = cleaned;
      }
      continue;
    }

    // 10. 若已識別出叫車表單，尾端未標註標籤的補充說明（如「不要改裝車」「來回來回」）自動收錄進備註
    if (matchedKeysCount >= 1 && !isIgnorableFillerLine(cleaned)) {
      extraNotes.push(cleaned);
    }
  }

  // 11. 口語單句 / 兩行自然語句叫車解析（無明確欄位標籤時）：
  // 例 1: 「在台北市敬業三路11號上車\n到天母」
  // 例 2: 「，林森北路147號全家，到新莊區福德二街45號。」
  // 例 3: 「從台北車站到板橋南雅夜市」
  if (!pickupRaw) {
    const flattened = text
      .replace(/\r?\n/g, ' ')
      .replace(/^[，,、。\s]+/, '')
      .replace(/[。．.\s]+$/, '')
      .trim();

    const isLikelyQuestion =
      /[?？嗎呢]$/.test(flattened) ||
      /(?:請問|有車嗎|有沒有|別台車|另一台|要等多久|還沒)/.test(flattened);

    if (!isLikelyQuestion && flattened.length >= 6 && flattened.length <= 120) {
      // 模式 A：「在 XXX 上車 到/去/往 YYY」
      const oralPickupMatch = flattened.match(
        /^(?:我要一台車|給我一台車|我要叫車|叫車|麻煩)?[\s，,]*在\s*(.+?)\s*上車(?:[\s，,]*(?:到|去|往|開到|送到)\s*(.+))?$/
      );
      if (oralPickupMatch && oralPickupMatch[1]) {
        pickupRaw = oralPickupMatch[1].replace(/[，,。]+$/, '').trim();
        if (oralPickupMatch[2]) {
          dropoffRaw = oralPickupMatch[2].replace(/[，,。]+$/, '').trim();
        }
      } else {
        // 模式 B：「[從] <地址A> [，,] 到/去/往 <地址B>」
        const addrIndicator = /(?:路|街|段|巷|弄|號|站|機場|全家|7-11|超商|飯店|酒店|醫院|夜市|廣場|公園|大樓|學校|大學|高中|市場|捷運|高鐵|區|市|鄉|鎮|門口|大門)/;
        const oralToMatch = flattened.match(
          /^(?:我要一台車|給我一台車|我要叫車|叫車|從)?[\s，,]*(.+?)[\s，,]+(?:到|去|往|送到)\s*(.+)$/
        );
        if (oralToMatch && oralToMatch[1] && oralToMatch[2] && addrIndicator.test(oralToMatch[1])) {
          pickupRaw = oralToMatch[1].replace(/[，,。]+$/, '').trim();
          dropoffRaw = oralToMatch[2].replace(/[，,。]+$/, '').trim();
        }
      }
    }
  }

  // 清除首尾多餘標點
  pickupRaw = pickupRaw.replace(/[。．]+$/, '').trim();
  dropoffRaw = dropoffRaw.replace(/[。．]+$/, '').trim();

  // 合併額外備註
  if (extraNotes.length > 0) {
    const mergedExtra = extraNotes.join(' · ');
    customNote = customNote ? `${customNote} · ${mergedExtra}` : mergedExtra;
  }

  // 智慧清洗地址並提取尾端附帶之時間
  const pickupClean = cleanAddressAndExtractTime(pickupRaw);
  const cleanPickupAddr = pickupClean.address;
  const pickupExtractedTime = pickupClean.extractedTime;

  const dropoffClean = cleanAddressAndExtractTime(dropoffRaw);
  const cleanDropoffAddr = dropoffClean.address;

  // 決定最終預約時間字串
  // 優先順序：若明確填寫「時間：現在」且地址無指定時間，強制為即時單 (undefined)
  // 否則：顯式填寫的時間 > 從上車地址提取到的時間
  const effectiveTime = rawTime || pickupExtractedTime;
  let scheduledTimeText: string | undefined = undefined;

  if (explicitImmediateTime && !pickupExtractedTime) {
    scheduledTimeText = undefined;
  } else if (rawDate && effectiveTime) {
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
    text.includes('上車地址') ||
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

