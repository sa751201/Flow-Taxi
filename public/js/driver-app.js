// Flow Taxi 司機全螢幕調度中心 PWA 核心腳本
// 整合 Leaflet 100% 穩定出圖、車牌/電話秒速登入、避免 LINE 400 Bad Request

(function () {
  'use strict';

  // 系統設定
  let config = {
    googleMapsApiKey: '',
    oaUrl: 'https://lin.ee/AOp42u7',
    dispatchPhone: '02-23456789',
    liffId: '',
    driverCancelPenaltyAmount: 100,
    driverCancelPenaltyPoints: 1,
    driverCancelModalTitle: '確定要取消這筆訂單嗎？',
    driverCancelModalMessage: '此訂單已媒合成功，主動取消將記違規 1 點，並酌收取消違約金 NT$ 100。',
  };

  function syncDriverCancelModalCopy() {
    const titleEl = document.getElementById('driver-cancel-modal-title');
    const msgEl = document.getElementById('driver-cancel-modal-msg');
    if (titleEl && config.driverCancelModalTitle) {
      titleEl.textContent = config.driverCancelModalTitle;
    }
    if (msgEl && config.driverCancelModalMessage) {
      msgEl.textContent = config.driverCancelModalMessage;
    }
  }

  // 司機身分狀態
  let currentDriver = {
    userId: 'driver_guest',
    displayName: '未登入',
    plateNumber: '點此驗證車牌',
    carBrand: '',
    carColor: '',
    phone: '',
    notes: '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
    isVerified: false,
  };

  let currentGps = {
    lat: 25.0478, // 台北車站預設
    lng: 121.5170,
    hasRealGps: false,
  };

  let nearbyOrders = [];
  let knownOrderIds = new Set();
  let freshPopOrderIds = new Set();
  let hasInitialOrdersLoaded = false;
  let isDriverOnline = localStorage.getItem('flow_taxi_driver_online') !== 'false';
  let currentOrderFilter = 'all'; // 'all' | 'instant' | 'scheduled' | 'airport'
  let currentDistanceFilter = 'all'; // 'all' | '5' | '15' | '30' | '50'
  let driverHomeLocation = null; // { address: string, lat: number, lng: number }
  try {
    const rawHome = localStorage.getItem('flow_taxi_driver_home_location');
    if (rawHome) {
      const parsedHome = JSON.parse(rawHome);
      if (parsedHome && parsedHome.address && !isNaN(Number(parsedHome.lat)) && !isNaN(Number(parsedHome.lng))) {
        driverHomeLocation = {
          address: String(parsedHome.address),
          lat: Number(parsedHome.lat),
          lng: Number(parsedHome.lng),
        };
      }
    }
  } catch (e) {}

  const savedSort = localStorage.getItem('flow_taxi_driver_order_sort');
  let currentOrderSort =
    savedSort === 'distance' || savedSort === 'price' || (savedSort === 'home' && driverHomeLocation)
      ? savedSort
      : 'latest'; // 'latest' | 'distance' | 'price' | 'home'
  let activeTrip = null;
  let tripStage = 'accepted';
  let pollTimer = null;
  let currentActiveView = 'dashboard';
  let previousViewBeforeTracking = 'dashboard';

  // 追蹤本司機已送出出價（媒合中）的訂單，避免重複誤按接單
  const SUBMITTED_BIDS_STORAGE_KEY = 'flow_taxi_submitted_bids';
  const SUBMITTED_BID_TTL_MS = 10 * 60 * 1000;

  function readSubmittedBidsMap() {
    try {
      const raw = localStorage.getItem(SUBMITTED_BIDS_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return {};
      const now = Date.now();
      let changed = false;
      for (const [k, ts] of Object.entries(parsed)) {
        if (typeof ts !== 'number' || now - ts > SUBMITTED_BID_TTL_MS) {
          delete parsed[k];
          changed = true;
        }
      }
      if (changed) {
        localStorage.setItem(SUBMITTED_BIDS_STORAGE_KEY, JSON.stringify(parsed));
      }
      return parsed;
    } catch (_) {
      return {};
    }
  }

  function markOrderAsSubmittedBid(orderId) {
    if (!orderId) return;
    try {
      const map = readSubmittedBidsMap();
      map[orderId] = Date.now();
      localStorage.setItem(SUBMITTED_BIDS_STORAGE_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function unmarkOrderAsSubmittedBid(orderId) {
    if (!orderId) return;
    try {
      const map = readSubmittedBidsMap();
      if (orderId in map) {
        delete map[orderId];
        localStorage.setItem(SUBMITTED_BIDS_STORAGE_KEY, JSON.stringify(map));
      }
    } catch (_) {}
  }

  function isOrderBiddingByCurrentDriver(ord) {
    if (!ord || !ord.id) return false;
    const localBids = readSubmittedBidsMap();
    if (localBids[ord.id]) return true;

    if (Array.isArray(ord.bidded_driver_ids) && ord.bidded_driver_ids.length > 0) {
      const myIds = new Set(
        [
          currentDriver.userId,
          currentDriver.plateNumber,
          localStorage.getItem('flow_taxi_driver_id'),
        ].filter((v) => v && v !== 'driver_guest' && v !== '點此驗證車牌')
      );
      if (ord.bidded_driver_ids.some((id) => myIds.has(id))) {
        return true;
      }
    }
    return false;
  }

  // 統一保留清晰大字版樣式 (緩解長時間駕駛視覺疲勞 - Pilo 配色規範)
  const largeCardStyle = {
    distNumClass: 'text-3xl font-black text-[#C7FF2E] tracking-tight',
    distUnitClass: 'text-xs font-bold text-neutral-400 tracking-wider',
    pickupTextClass: 'font-black text-white text-lg leading-snug break-words tracking-tight',
    pickupDetailClass: 'font-light text-neutral-400 text-xs sm:text-sm leading-snug break-words mt-0.5',
    dropoffTextClass: 'font-extrabold text-neutral-200 text-base leading-snug break-words',
    dropoffDetailClass: 'font-light text-neutral-400 text-xs leading-snug break-words mt-0.5',
    noteTextClass: 'text-xs sm:text-sm font-bold',
    btnNavClass: 'py-2.5 px-1.5 text-xs font-bold',
    btnBidClass: 'py-3 px-1 text-base font-black',
    pillClass: 'w-6 h-6 text-xs font-black',
    cardPadding: 'p-4 sm:p-5',
  };

  function calcHaversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function getOrderHomeDistanceInfo(ord) {
    if (!driverHomeLocation) return null;
    const hLat = driverHomeLocation.lat;
    const hLng = driverHomeLocation.lng;
    // 順路回家優先比較「下車地點」離家距離
    if (ord.dropoff_lat != null && ord.dropoff_lng != null && !isNaN(Number(ord.dropoff_lat)) && !isNaN(Number(ord.dropoff_lng))) {
      const km = calcHaversineKm(Number(ord.dropoff_lat), Number(ord.dropoff_lng), hLat, hLng);
      return { km, kind: 'dropoff', sortScore: km };
    }
    // 若下車未填，退而參考「上車地點」離家距離（排在有明確下車離家近的訂單之後）
    if (ord.pickup_lat != null && ord.pickup_lng != null && !isNaN(Number(ord.pickup_lat)) && !isNaN(Number(ord.pickup_lng))) {
      const km = calcHaversineKm(Number(ord.pickup_lat), Number(ord.pickup_lng), hLat, hLng);
      return { km, kind: 'pickup', sortScore: km + 500 };
    }
    return { km: 999, kind: 'unknown', sortScore: 9999 };
  }

  function updateHomeLocationDisplays() {
    const profHomeEl = document.getElementById('prof-item-home-info');
    const sortHintEl = document.getElementById('sort-home-location-hint');
    if (driverHomeLocation) {
      if (profHomeEl) profHomeEl.textContent = `${driverHomeLocation.address} · 已啟用離家近排序`;
      if (sortHintEl) sortHintEl.textContent = `目前住家：${driverHomeLocation.address}`;
    } else {
      if (profHomeEl) profHomeEl.textContent = '尚未設定 · 點此輸入家裡區域、地址或地標';
      if (sortHintEl) sortHintEl.textContent = '尚未設定住家位置，點擊立即設定';
    }
  }

  // Leaflet 地圖物件
  let radarMap = null;
  let radarDriverMarker = null;
  let radarCircle = null;
  let radarOrderMarkers = [];
  let hasAutoFittedCurrentMapVisit = false;
  let trackingMap = null;
  let trackingMarkers = [];
  let trackingPolyline = null;

  // -------------------------------------------------------------
  // 0. React Bits 觸覺與動效輔助 (Tactile Haptic & Spring Number Ticker)
  // -------------------------------------------------------------
  function triggerHaptic(type = 'light') {
    if (typeof navigator === 'undefined' || !('vibrate' in navigator)) return;
    try {
      if (type === 'light') navigator.vibrate(10);
      else if (type === 'medium') navigator.vibrate(22);
      else if (type === 'success') navigator.vibrate([15, 45, 20]);
      else if (type === 'heavy') navigator.vibrate(40);
    } catch (_) {}
  }
  window.__triggerHaptic = triggerHaptic;

  function animateNumberTicker(el, fromVal, toVal, duration = 160, prefix = '', suffix = '') {
    if (!el) return;
    const end = Number(toVal) || 0;
    const nextText = `${prefix}${end}${suffix}`;
    if (el.textContent === nextText) return;
    el.style.transition = `opacity ${Math.min(duration, 200)}ms ease-out`;
    el.style.opacity = '0.35';
    el.textContent = nextText;
    requestAnimationFrame(() => {
      el.style.opacity = '1';
    });
  }
  window.__animateNumberTicker = animateNumberTicker;

  // -------------------------------------------------------------
  // 1. 初始化進入點
  // -------------------------------------------------------------
  async function init() {
    setupDomListeners();
    updateBottomDockUi('dashboard');
    await fetchConfig();
    await initDriverIdentity();
    updateProfileViewUi();
    startGpsTracking();
    startPolling();
    checkUrlParams();
  }

  // -------------------------------------------------------------
  // 2. 取得系統設定
  // -------------------------------------------------------------
  async function fetchConfig() {
    try {
      const res = await fetch('/api/config');
      if (res.ok) {
        const data = await res.json();
        config = { ...config, ...data };
        if (config.dispatchPhone) {
          const phoneEl = document.getElementById('modal-phone-num');
          const phoneBtn = document.getElementById('btn-confirm-phone-modal');
          if (phoneEl) phoneEl.textContent = config.dispatchPhone;
          if (phoneBtn) phoneBtn.href = `tel:${config.dispatchPhone.replace(/-/g, '')}`;
        }
        if (config.oaUrl) {
          const oaBtn = document.getElementById('btn-trip-open-oa');
          if (oaBtn) oaBtn.href = config.oaUrl;
        }
        syncDriverCancelModalCopy();
      }
    } catch (e) {
      console.warn('[Driver App] 載入 /api/config 失敗:', e);
    }
  }

  // -------------------------------------------------------------
  // 3. 司機身分驗證與登入 (支援車牌/電話反查 + LINE In-App 授權)
  // -------------------------------------------------------------
  async function initDriverIdentity() {
    // 步驟 A: 優先讀取 LocalStorage 本機快取
    const cachedProfile = localStorage.getItem('flow_taxi_driver_profile');
    const cachedId = localStorage.getItem('flow_taxi_driver_id');

    if (cachedProfile) {
      try {
        const parsed = JSON.parse(cachedProfile);
        if (parsed && parsed.isVerified) {
          currentDriver = parsed;
          if (cachedId && (!currentDriver.userId || currentDriver.userId === 'driver_guest')) {
            currentDriver.userId = cachedId;
          }
          updateDriverUi();
          checkAuthBar();
          fetchActiveTrip();
          loadHistoryOrders();
          return;
        }
      } catch (e) {}
    }

    if (cachedId && cachedId !== 'driver_guest') {
      try {
        const res = await fetch(`/api/driver/${encodeURIComponent(cachedId)}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.registered) {
            currentDriver = {
              userId: data.line_user_id || cachedId,
              displayName: data.display_name || '司機夥伴',
              plateNumber: data.plate_number || '已驗證車牌',
              carBrand: data.car_brand || 'TOYOTA',
              carColor: data.car_color || '黑色',
              phone: data.phone || '',
              notes: data.notes || '',
              isVerified: true,
            };
            saveCurrentDriver();
            updateDriverUi();
            checkAuthBar();
            fetchActiveTrip();
            loadHistoryOrders();
            return;
          }
        }
      } catch (e) {}
    }

    // 步驟 B: 若在 LINE 內部開啟 (LIFF)，嘗試靜默自動登入
    if (typeof liff !== 'undefined' && config.liffId) {
      try {
        await liff.init({ liffId: config.liffId });
        if (liff.isLoggedIn()) {
          const profile = await liff.getProfile();
          currentDriver.userId = profile.userId;

          const res = await fetch(`/api/driver/${encodeURIComponent(profile.userId)}`);
          if (res.ok) {
            const data = await res.json();
            if (data && data.registered) {
              currentDriver = {
                userId: data.line_user_id || profile.userId,
                displayName: data.display_name || profile.displayName,
                plateNumber: data.plate_number || 'TDC-8888',
                carBrand: data.car_brand || 'TOYOTA',
                carColor: data.car_color || '黑色',
                phone: data.phone || '',
                notes: data.notes || '',
                isVerified: true,
              };
              saveCurrentDriver();
              updateDriverUi();
              checkAuthBar();
              fetchActiveTrip();
              loadHistoryOrders();
              return;
            }
          }
        }
      } catch (liffErr) {
        console.warn('[Driver App] LIFF 靜默登入跳過:', liffErr);
      }
    }

    // 步驟 C: 若尚未登入，更新 UI 為未登入狀態並顯示提示
    updateDriverUi();
    checkAuthBar();
  }

  function saveCurrentDriver() {
    localStorage.setItem('flow_taxi_driver_id', currentDriver.userId);
    localStorage.setItem('flow_taxi_driver_profile', JSON.stringify(currentDriver));
  }

  function checkAuthBar() {
    const authBar = document.getElementById('auth-reminder-bar');
    if (!authBar) return;
    if (currentDriver.isVerified) {
      authBar.classList.add('hidden');
    } else {
      authBar.classList.remove('hidden');
    }
  }

  function updateDriverUi() {
    const nameEl = document.getElementById('driver-card-name');
    const plateEl = document.getElementById('driver-card-plate');
    const avatarTxt = document.getElementById('driver-card-avatar-text');
    const headerAvatar = document.getElementById('header-avatar-initial');
    const drawerTitle = document.getElementById('drawer-driver-title');
    const drawerAvatar = document.getElementById('drawer-avatar-txt');
    const statusOnline = document.getElementById('stat-online-status');
    const statusBadgeWrap = document.getElementById('driver-status-badge-wrap');
    const statusDot = document.getElementById('driver-status-ping-dot');
    const avatarDot = document.getElementById('driver-avatar-online-dot');

    const name = currentDriver.displayName || '未登入';
    const plate = currentDriver.plateNumber || '點此驗證車牌';
    const initial = currentDriver.isVerified && name ? name.slice(0, 1) : '？';

    if (nameEl) nameEl.textContent = name;
    if (plateEl) plateEl.textContent = plate;
    if (avatarTxt) avatarTxt.textContent = initial;
    if (headerAvatar) headerAvatar.textContent = initial;
    if (drawerTitle) drawerTitle.textContent = `${name} (司機中心)`;
    if (drawerAvatar) drawerAvatar.textContent = initial;

    if (!isDriverOnline) {
      if (statusOnline) statusOnline.textContent = '已下線';
      if (statusBadgeWrap) {
        statusBadgeWrap.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-800 border border-slate-700 text-slate-400 text-xs font-bold shadow-sm';
      }
      if (statusDot) {
        statusDot.className = 'w-2 h-2 rounded-full bg-slate-500';
      }
      if (avatarDot) {
        avatarDot.className = 'absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-slate-500 ring-2 ring-[#121214]';
      }
    } else if (currentDriver.isVerified) {
      if (statusOnline) statusOnline.textContent = '在線上';
      if (statusBadgeWrap) {
        statusBadgeWrap.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#C7FF2E]/15 border border-[#C7FF2E]/50 text-[#C7FF2E] text-xs font-black shadow-sm group-hover:bg-[#C7FF2E]/25 status-pulse-active';
      }
      if (statusDot) {
        statusDot.className = 'w-2 h-2 rounded-full bg-[#C7FF2E] animate-ping';
      }
      if (avatarDot) {
        avatarDot.className = 'absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-[#C7FF2E] ring-2 ring-[#121214]';
      }
    } else {
      if (statusOnline) statusOnline.textContent = '在線上';
      if (statusBadgeWrap) {
        statusBadgeWrap.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/20 border border-amber-500/50 text-amber-300 text-xs font-black shadow-sm status-pulse-active';
      }
      if (statusDot) {
        statusDot.className = 'w-2 h-2 rounded-full bg-amber-400';
      }
      if (avatarDot) {
        avatarDot.className = 'absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-amber-400 ring-2 ring-[#121214]';
      }
    }

    // 車型車色標籤
    const modelTagEl = document.getElementById('driver-card-model-tag');
    if (modelTagEl) {
      if (currentDriver.carBrand || currentDriver.carColor) {
        modelTagEl.textContent = [currentDriver.carBrand, currentDriver.carColor].filter(Boolean).join(' · ');
        modelTagEl.classList.remove('hidden');
      } else {
        modelTagEl.classList.add('hidden');
      }
    }

    // 首頁車卡備註 / 注意事項顯示
    const cardNotesEl = document.getElementById('driver-card-notes-display');
    if (cardNotesEl) {
      cardNotesEl.textContent = currentDriver.notes?.trim() || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000';
    }

    // 即時車卡預覽 (乘客視角)
    const prevName = document.getElementById('preview-card-name');
    const prevPlate = document.getElementById('preview-card-plate');
    const prevBrand = document.getElementById('preview-card-brand');
    const prevColor = document.getElementById('preview-card-color');
    const prevNotes = document.getElementById('preview-card-notes');

    if (prevName) prevName.textContent = currentDriver.displayName || '未登入';
    if (prevPlate) prevPlate.textContent = currentDriver.plateNumber && currentDriver.plateNumber !== '點此驗證車牌' ? currentDriver.plateNumber : 'TDC-8888';
    if (prevBrand) prevBrand.textContent = currentDriver.carBrand || 'TOYOTA';
    if (prevColor) prevColor.textContent = currentDriver.carColor || '黑色';
    if (prevNotes) prevNotes.textContent = currentDriver.notes?.trim() || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000';

    // 表單同步
    const inputName = document.getElementById('input-display-name');
    const inputPlate = document.getElementById('input-plate-number');
    const inputBrand = document.getElementById('input-car-brand');
    const inputColor = document.getElementById('input-car-color');
    const inputPhone = document.getElementById('input-driver-phone');
    const inputNotes = document.getElementById('input-driver-notes');

    if (inputName) inputName.value = currentDriver.displayName || '';
    if (inputPlate) inputPlate.value = currentDriver.plateNumber === '點此驗證車牌' ? '' : (currentDriver.plateNumber || '');
    if (inputBrand) inputBrand.value = currentDriver.carBrand || '';
    if (inputColor) inputColor.value = currentDriver.carColor || '';
    if (inputPhone) inputPhone.value = currentDriver.phone || '';
    if (inputNotes) {
      inputNotes.value = currentDriver.notes || '';
      updateNotesCountAndPreview();
    }

    updateProfileViewUi();
  }

  function updateProfileViewUi() {
    const profName = document.getElementById('prof-display-name');
    const profPhone = document.getElementById('prof-phone-subtitle');
    const profCarSummary = document.getElementById('prof-item-car-info');
    const profRides = document.getElementById('prof-stat-rides');
    const profDist = document.getElementById('prof-stat-distance');
    const profEarnings = document.getElementById('prof-stat-earnings');
    const profBar = document.getElementById('prof-progress-bar');
    const profProgText = document.getElementById('prof-progress-text');

    const name = currentDriver.displayName ? currentDriver.displayName : 'Alex Kovalenko';
    const phone = currentDriver.phone ? `${currentDriver.phone} · ` : '+886 912-345-678 · ';
    const plate = currentDriver.plateNumber && currentDriver.plateNumber !== '點此驗證車牌' ? currentDriver.plateNumber : 'CEQ-7710';
    const brand = currentDriver.carBrand || 'Kia Stonic';
    const color = currentDriver.carColor ? ` (${currentDriver.carColor})` : ' (綠色)';
    const notes = currentDriver.notes?.trim() || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000';

    if (profName) profName.textContent = name;
    if (profPhone) profPhone.textContent = `${phone}${plate}`;
    if (profCarSummary) profCarSummary.textContent = `${plate} · ${brand}${color} · ${notes}`;
    updateHomeLocationDisplays();

    // 同步統計資訊
    const driverIdentifier = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id');
    if (driverIdentifier && driverIdentifier !== 'driver_guest') {
      fetch(`/api/driver/${encodeURIComponent(driverIdentifier)}/history-orders`)
        .then(r => r.json())
        .then(data => {
          const orders = data.orders || [];
          if (orders.length > 0) {
            if (profRides) profRides.textContent = String(orders.length);
            const totalFare = orders.reduce((sum, o) => sum + (Number(o.fare) || 0), 0);
            if (profEarnings) profEarnings.textContent = totalFare > 0 ? `$${totalFare.toLocaleString()}` : '$1,850';
            const estKm = Math.round(orders.length * 4.2);
            if (profDist) profDist.textContent = `${estKm} km`;
            const pct = Math.min(Math.round((orders.length / 15) * 100), 100);
            if (profBar) profBar.style.width = `${pct}%`;
            if (profProgText) profProgText.textContent = `今日目標進度 · ${pct}%`;
          }
        })
        .catch(() => {});
    }
  }

  function updateNotesCountAndPreview() {
    const inputNotes = document.getElementById('input-driver-notes');
    const countEl = document.getElementById('notes-char-count');
    const prevNotes = document.getElementById('preview-card-notes');
    const cardNotes = document.getElementById('driver-card-notes-display');

    if (!inputNotes) return;
    const val = inputNotes.value;
    if (countEl) countEl.textContent = `${val.length} / 150`;

    const displayVal = val.trim() ? val : '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000';
    if (prevNotes) prevNotes.textContent = displayVal;
    if (cardNotes) cardNotes.textContent = displayVal;
  }

  function appendQuickNote(tag) {
    const inputNotes = document.getElementById('input-driver-notes');
    if (!inputNotes) return;

    const currentVal = inputNotes.value.trim();
    if (!currentVal || currentVal === '🚭 禁菸 🚯 禁食' || currentVal === '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000') {
      inputNotes.value = tag;
    } else if (!currentVal.includes(tag)) {
      if ((currentVal + ' ' + tag).length <= 150) {
        inputNotes.value = currentVal + ' ' + tag;
      }
    }
    updateNotesCountAndPreview();
    inputNotes.focus();
  }

  // 司機車牌 / 電話快速反查與登入
  async function performDriverLookup(queryStr) {
    const errorEl = document.getElementById('lookup-modal-error');
    if (errorEl) errorEl.classList.add('hidden');

    if (!queryStr || queryStr.trim().length < 2) {
      if (errorEl) {
        errorEl.textContent = '請輸入至少 2 碼車牌或電話號碼';
        errorEl.classList.remove('hidden');
      }
      return;
    }

    const cleanQ = queryStr.trim();

    try {
      const res = await fetch(`/api/driver/lookup?q=${encodeURIComponent(cleanQ)}`);
      const data = await res.json();

      if (res.ok && data.driver) {
        const d = data.driver;
        currentDriver = {
          userId: d.line_user_id || `driver_${Date.now()}`,
          displayName: d.display_name || '優質司機',
          plateNumber: d.plate_number || cleanQ.toUpperCase(),
          carBrand: d.car_brand || 'TOYOTA',
          carColor: d.car_color || '黑色',
          phone: d.phone || '',
          notes: d.notes || '',
          isVerified: true,
        };

        saveCurrentDriver();
        updateDriverUi();
        checkAuthBar();
        document.getElementById('driver-lookup-modal')?.classList.add('hidden');
        alert(`🎉 登入成功！歡迎回來，${currentDriver.displayName}（車牌：${currentDriver.plateNumber}）！`);

        fetchNearbyOrders();
        fetchActiveTrip();
        return;
      }

      // 若查無資料，提供快速以該車牌建立並登入（絕不讓司機卡住）
      const confirmCreate = confirm(`查無車牌/電話「${cleanQ}」的歷史紀錄。\n是否要直接以車號【${cleanQ.toUpperCase()}】立即登入並開通接單權限？`);
      if (confirmCreate) {
        const newUserId = `driver_${Date.now()}`;
        const newPlate = cleanQ.toUpperCase();
        const newName = `${newPlate} 司機`;

        const regRes = await fetch('/api/driver/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: newUserId,
            displayName: newName,
            plateNumber: newPlate,
            carBrand: 'TOYOTA',
            carColor: '黑色',
            phone: cleanQ.startsWith('09') ? cleanQ : '',
            notes: '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
          }),
        });

        if (regRes.ok) {
          currentDriver = {
            userId: newUserId,
            displayName: newName,
            plateNumber: newPlate,
            carBrand: 'TOYOTA',
            carColor: '黑色',
            phone: '',
            notes: '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000',
            isVerified: true,
          };
          saveCurrentDriver();
          updateDriverUi();
          checkAuthBar();
          document.getElementById('driver-lookup-modal')?.classList.add('hidden');
          alert(`✅ 已成功以車號【${newPlate}】建立並登入！祝您出車平安！`);
          fetchNearbyOrders();
        }
      }
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = '查詢時發生網路錯誤，請稍後重試';
        errorEl.classList.remove('hidden');
      }
    }
  }

  // -------------------------------------------------------------
  // 4. 地圖樣式設定 (使用者自訂 Google Maps JavaScript Style Array)
  // -------------------------------------------------------------
  const CUSTOM_MAP_STYLES = [
    {
      "featureType": "all",
      "elementType": "labels.text",
      "stylers": [
        {
          "color": "#878787"
        }
      ]
    },
    {
      "featureType": "all",
      "elementType": "labels.text.stroke",
      "stylers": [
        {
          "visibility": "off"
        }
      ]
    },
    {
      "featureType": "landscape",
      "elementType": "all",
      "stylers": [
        {
          "color": "#f9f5ed"
        }
      ]
    },
    {
      "featureType": "road.highway",
      "elementType": "all",
      "stylers": [
        {
          "color": "#f5f5f5"
        }
      ]
    },
    {
      "featureType": "road.highway",
      "elementType": "geometry.stroke",
      "stylers": [
        {
          "color": "#c9c9c9"
        }
      ]
    },
    {
      "featureType": "water",
      "elementType": "all",
      "stylers": [
        {
          "color": "#aee0f4"
        }
      ]
    }
  ];

  function createCustomStyledTileLayer() {
    // 直接使用原生 Google Maps 繁體中文街道圖磚（避免 GoogleMutant 在隱藏容器/新版 SDK 下出現空白圖面）
    // 並附帶自動 fallback：若圖磚載入異常自動切換 CartoDB Voyager 確保 100% 出圖
    const primaryLayer = L.tileLayer('https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}&hl=zh-TW', {
      maxZoom: 20,
      subdomains: ['0', '1', '2', '3'],
      attribution: '© Google Maps',
    });

    let tileErrorCount = 0;
    let switchedToFallback = false;
    primaryLayer.on('tileerror', () => {
      tileErrorCount += 1;
      if (!switchedToFallback && tileErrorCount >= 4 && primaryLayer._map) {
        switchedToFallback = true;
        console.warn('[Map Layer] Google 圖磚載入受限，自動切換至 CartoDB Voyager 備援圖磚');
        const mapRef = primaryLayer._map;
        L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
          maxZoom: 20,
          subdomains: 'abcd',
          attribution: '© OpenStreetMap © CARTO',
        }).addTo(mapRef);
      }
    });

    return primaryLayer;
  }

  function initLeafletRadarMap() {
    if (typeof L === 'undefined') {
      console.warn('[Map] Leaflet 庫加載中，300ms 後重試...');
      setTimeout(initLeafletRadarMap, 300);
      return;
    }

    if (radarMap) {
      radarMap.invalidateSize(true);
      return;
    }

    try {
      radarMap = L.map('radar-map-canvas', {
        center: [currentGps.lat, currentGps.lng],
        zoom: 15,
        zoomControl: false,
        attributionControl: false,
      });

      // 套用自訂地圖樣式（Google Maps Style Array / CartoDB 備援）
      createCustomStyledTileLayer().addTo(radarMap);

      // 司機車輛即時呼吸光圈 Marker
      const driverIcon = L.divIcon({
        className: 'custom-driver-pin',
        html: `
          <div class="relative w-8 h-8 flex items-center justify-center">
            <span class="absolute inset-0 rounded-full bg-emerald-500/40 animate-ping"></span>
            <div class="w-8 h-8 rounded-full bg-slate-900 ring-2 ring-emerald-400 shadow-xl flex items-center justify-center text-sm font-bold text-amber-400">
              🚖
            </div>
          </div>
        `,
        iconSize: [32, 32],
        iconAnchor: [16, 16],
      });

      radarDriverMarker = L.marker([currentGps.lat, currentGps.lng], { icon: driverIcon }).addTo(radarMap);

      // 1.5km 半徑覆蓋光圈
      radarCircle = L.circle([currentGps.lat, currentGps.lng], {
        radius: 1500,
        color: '#10b981',
        weight: 1.5,
        opacity: 0.8,
        fillColor: '#10b981',
        fillOpacity: 0.08,
      }).addTo(radarMap);

      updateRadarOrderMarkers(nearbyOrders);

      setTimeout(() => {
        if (radarMap) radarMap.invalidateSize(true);
      }, 150);

      console.log('[Leaflet Map] 1.5km 雷達地圖載入成功！');
    } catch (e) {
      console.error('[Leaflet Map Init Error]', e);
    }
  }

  function updateRadarDriverGps(lat, lng) {
    if (!radarMap) return;
    if (radarDriverMarker) radarDriverMarker.setLatLng([lat, lng]);
    if (radarCircle) radarCircle.setLatLng([lat, lng]);
  }

  function updateRadarOrderMarkers(orders) {
    if (!radarMap || typeof L === 'undefined') return;

    radarOrderMarkers.forEach(m => radarMap.removeLayer(m));
    radarOrderMarkers = [];

    // 接單狀態的地圖模式中，保留所有「其他可搶訂單」，僅排除目前執行中那筆訂單避免重複標記
    const openOrders = (Array.isArray(orders) ? orders : []).filter(
      (ord) => !activeTrip || ord.id !== activeTrip.id
    );

    openOrders.forEach(ord => {
      const lat = ord.pickup_lat || (currentGps.lat + (Math.random() - 0.5) * 0.015);
      const lng = ord.pickup_lng || (currentGps.lng + (Math.random() - 0.5) * 0.015);
      const isBidding = isOrderBiddingByCurrentDriver(ord);
      const isAirport = ord.service_type === 'airport' || Boolean(ord.note && ord.note.includes('機場'));
      const accentColor = isBidding ? '#fbbf24' : (isAirport ? '#fbbf24' : '#C7FF2E');
      const pinText = isBidding ? '接單中' : '搶單';
      const distKm = ord.distance_to_driver_km != null ? Number(ord.distance_to_driver_km) : (ord.distance_km != null ? Number(ord.distance_km) : null);
      const distText = distKm != null && !isNaN(distKm)
        ? (distKm < 1 ? `距離我 ${Math.round(distKm * 1000)} 公尺` : `距離我 ${distKm.toFixed(1)} 公里`)
        : '附近可接訂單';

      const orderIcon = L.divIcon({
        className: 'custom-order-pin',
        html: `
          <div style="position:relative; width:0; height:0;">
            <!-- 地面脈衝定位光圈 -->
            <span style="position:absolute; left:0; top:0; transform:translate(-50%,-50%); width:26px; height:26px; border-radius:9999px; background:${accentColor}; opacity:0.45;" class="animate-ping"></span>
            <span style="position:absolute; left:0; top:0; transform:translate(-50%,-50%); width:12px; height:12px; border-radius:9999px; background:${accentColor}; border:2.5px solid #0F0F0F; box-shadow:0 2px 6px rgba(0,0,0,0.45);"></span>

            <!-- 大型醒目乘客搶單氣泡標記（移除金額，已出價顯示「接單中」） -->
            <div style="position:absolute; left:0; bottom:10px; transform:translateX(-50%); display:flex; flex-direction:column; align-items:center; pointer-events:auto;" class="cursor-pointer group">
              <div style="background:#0F0F0F; border:2.5px solid ${accentColor}; box-shadow:0 8px 22px rgba(0,0,0,0.5), 0 0 0 2px rgba(15,15,15,0.25); border-radius:9999px; padding:5px 14px 5px 6px; display:flex; align-items:center; gap:8px; white-space:nowrap;" class="transform group-hover:scale-105 transition">
                <!-- 乘客招手 Icon 圓形徽章 -->
                <div style="width:32px; height:32px; border-radius:9999px; background:${accentColor}; color:#0F0F0F; display:flex; align-items:center; justify-content:center; flex-shrink:0; box-shadow:0 2px 6px rgba(0,0,0,0.25);">
                  <svg style="width:20px; height:20px; fill:currentColor;" viewBox="0 0 24 24">
                    <circle cx="12" cy="5.5" r="3"/>
                    <path d="M18.5 8.5c-.6-.4-1.4-.2-1.8.4l-1.9 2.9H9.5C7.6 11.8 6 13.4 6 15.3V21h2.5v-5.2c0-.5.4-.8.8-.8h1.2V21h3v-6h1.3c.6 0 1.2-.3 1.5-.8l2.6-3.9c.4-.6.2-1.4-.4-1.8z"/>
                  </svg>
                </div>
                <span style="color:${isBidding ? '#fde68a' : '#FFFFFF'}; font-size:15px; font-weight:900; letter-spacing:0.04em; line-height:1;">${pinText}</span>
              </div>
              <!-- 底部指向尖角 -->
              <div style="width:0; height:0; border-left:8px solid transparent; border-right:8px solid transparent; border-top:9px solid ${accentColor}; margin-top:-1px; filter:drop-shadow(0 3px 3px rgba(0,0,0,0.3));"></div>
            </div>
          </div>
        `,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });

      const marker = L.marker([lat, lng], { icon: orderIcon, zIndexOffset: 500 }).addTo(radarMap);
      const popupActionHtml = isBidding
        ? `<button type="button" disabled class="map-order-popup-btn py-3 px-4 bg-amber-500/20 border-2 border-amber-400/60 text-amber-300 rounded-2xl text-base font-black text-center cursor-not-allowed tracking-wide">⏳ 接單中（媒合中）</button>`
        : `<a href="/driver/bid?orderId=${encodeURIComponent(ord.id)}&source=web"
             class="map-order-popup-btn py-3 px-4 bg-[#16a34a] hover:bg-[#15803d] active:scale-95 text-white rounded-2xl text-base font-black text-center shadow-lg transition tracking-wide">立刻搶單</a>`;
      marker.bindPopup(`
        <div class="w-[248px] max-w-full box-border space-y-3">
          <div class="space-y-2 pr-4">
            <div class="flex items-start gap-2.5">
              <span class="w-7 h-7 rounded-full border-2 border-[#C7FF2E]/75 bg-[#C7FF2E]/10 text-[#C7FF2E] text-sm font-black inline-flex items-center justify-center shrink-0 mt-0.5">上</span>
              <p class="font-black text-white text-base leading-snug break-words min-w-0 flex-1">${escapeHtml(ord.pickup_address || '上車點')}</p>
            </div>
            <div class="flex items-start gap-2.5">
              <span class="w-7 h-7 rounded-full border-2 border-neutral-500/75 bg-neutral-800/80 text-neutral-300 text-sm font-black inline-flex items-center justify-center shrink-0 mt-0.5">下</span>
              ${ord.dropoff_address
                ? `<p class="text-sm font-bold text-neutral-200 leading-snug break-words min-w-0 flex-1">${escapeHtml(ord.dropoff_address)}</p>`
                : '<p class="text-sm font-bold text-neutral-400 leading-snug min-w-0 flex-1">未填（上車後告知）</p>'}
            </div>
          </div>
          <p class="text-sm font-extrabold text-[#C7FF2E] pt-1 border-t border-[#2A2A34]">${distText}</p>
          ${popupActionHtml}
        </div>
      `, { offset: [0, -54], minWidth: 260, maxWidth: 290 });

      radarOrderMarkers.push(marker);
    });

    // 若司機目前正在地圖頁且本次進入尚未自動縮放：無執行中訂單時縮放至最近訂單；有單時由 updateRadarActiveTripMode 處理路線視角
    const mapSection = document.getElementById('view-map');
    if (mapSection && !mapSection.classList.contains('hidden') && !hasAutoFittedCurrentMapVisit) {
      if (activeTrip) {
        updateRadarActiveTripMode(true);
      } else if (openOrders.length > 0) {
        fitRadarMapToNearestOrder();
      }
    }
  }

  // -------------------------------------------------------------
  // 5.5 地圖頁籤：有單執行中時的即時路線繪製、狀態列切換與開啟 Google Maps App
  // -------------------------------------------------------------
  let radarRouteBgLine = null;
  let radarRouteMainLine = null;
  let radarActiveDestMarker = null;
  let radarRouteRenderKey = '';

  function clearRadarActiveTripRouteLayers() {
    if (!radarMap) return;
    if (radarRouteBgLine) { radarMap.removeLayer(radarRouteBgLine); radarRouteBgLine = null; }
    if (radarRouteMainLine) { radarMap.removeLayer(radarRouteMainLine); radarRouteMainLine = null; }
    if (radarActiveDestMarker) { radarMap.removeLayer(radarActiveDestMarker); radarActiveDestMarker = null; }
    radarRouteRenderKey = '';
  }

  function getActiveTripStageLabel(stage) {
    if (stage === 'arrived') return '🚕 司機已到點・等待乘客上車';
    if (stage === 'picked_up') return '🏁 行程進行中・前往目的地';
    return '🔔 任務已接單・前往上車點';
  }

  function launchGoogleMapsAppNavigation(destLat, destLng, destAddress) {
    const destParam =
      destLat != null && destLng != null && !isNaN(Number(destLat)) && !isNaN(Number(destLng))
        ? `${Number(destLat)},${Number(destLng)}`
        : (destAddress || '');
    if (!destParam) {
      alert('⚠️ 尚無有效的導航目的地地址');
      return;
    }

    const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destParam)}&travelmode=driving&dir_action=navigate`;
    try {
      if (typeof liff !== 'undefined' && liff.isInClient && liff.isInClient()) {
        liff.openWindow({ url: navUrl, external: true });
        return;
      }
    } catch (_) {}

    const opened = window.open(navUrl, '_blank', 'noopener');
    if (!opened) {
      window.location.href = navUrl;
    }
  }

  function openExternalGoogleMapsForActiveTrip() {
    if (!activeTrip) return;
    triggerHaptic('medium');
    const stage = activeTrip.status || tripStage || 'accepted';
    const isPickedUp = stage === 'picked_up';

    if (!isPickedUp) {
      launchGoogleMapsAppNavigation(activeTrip.pickup_lat, activeTrip.pickup_lng, activeTrip.pickup_address);
      return;
    }

    if (isDropoffMissing(activeTrip.dropoff_address)) {
      openDropoffInputModal((newDropoff) => {
        activeTrip.dropoff_address = newDropoff;
        renderActiveTripCard(activeTrip);
        renderActiveTripUi(activeTrip);
        updateRadarActiveTripMode(true);
        launchGoogleMapsAppNavigation(activeTrip.dropoff_lat, activeTrip.dropoff_lng, newDropoff);
      });
      return;
    }

    launchGoogleMapsAppNavigation(activeTrip.dropoff_lat, activeTrip.dropoff_lng, activeTrip.dropoff_address);
  }

  function updateRadarTooltipBar(etaText) {
    const idleBar = document.getElementById('map-tooltip-idle-bar');
    const activeBar = document.getElementById('map-tooltip-active-bar');
    const statusLabelEl = document.getElementById('map-active-status-label');
    const destSummaryEl = document.getElementById('map-active-dest-summary');
    const openGmapsBtn = document.getElementById('btn-map-open-gmaps');

    if (!activeTrip) {
      if (idleBar) idleBar.classList.remove('hidden');
      if (activeBar) activeBar.classList.add('hidden');
      return;
    }

    if (idleBar) idleBar.classList.add('hidden');
    if (activeBar) activeBar.classList.remove('hidden');

    const stage = activeTrip.status || tripStage || 'accepted';
    const isPickedUp = stage === 'picked_up';
    if (statusLabelEl) {
      statusLabelEl.textContent = getActiveTripStageLabel(stage);
    }

    if (destSummaryEl) {
      const targetAddr = isPickedUp
        ? (isDropoffMissing(activeTrip.dropoff_address) ? '尚未填寫下車地點' : activeTrip.dropoff_address)
        : (activeTrip.pickup_address || '上車地點');
      const shortAddr = targetAddr.length > 16 ? `${targetAddr.slice(0, 16)}…` : targetAddr;
      destSummaryEl.textContent = etaText ? `${etaText} · ${shortAddr}` : shortAddr;
    }

    if (openGmapsBtn) {
      openGmapsBtn.onclick = (e) => {
        if (e) e.stopPropagation();
        openExternalGoogleMapsForActiveTrip();
      };
    }

    if (activeBar) {
      activeBar.onclick = (e) => {
        if (e.target && e.target.closest('button, a')) return;
        triggerHaptic('light');
        handleFullScreenNav();
      };
    }
  }

  async function updateRadarActiveTripMode(forceFit = false) {
    updateRadarTooltipBar('');

    if (!activeTrip || !radarMap || typeof L === 'undefined') {
      clearRadarActiveTripRouteLayers();
      return;
    }

    const stage = activeTrip.status || tripStage || 'accepted';
    const isPickedUp = stage === 'picked_up';
    let destLat = isPickedUp ? Number(activeTrip.dropoff_lat) : Number(activeTrip.pickup_lat);
    let destLng = isPickedUp ? Number(activeTrip.dropoff_lng) : Number(activeTrip.pickup_lng);
    const destAddress = isPickedUp ? activeTrip.dropoff_address : activeTrip.pickup_address;

    if ((!destLat || !destLng || isNaN(destLat) || isNaN(destLng)) && destAddress && !isDropoffMissing(destAddress)) {
      const geo = await fetchGeocode(destAddress);
      if (geo && geo.lat != null && geo.lng != null) {
        destLat = Number(geo.lat);
        destLng = Number(geo.lng);
        if (isPickedUp) {
          activeTrip.dropoff_lat = destLat;
          activeTrip.dropoff_lng = destLng;
        } else {
          activeTrip.pickup_lat = destLat;
          activeTrip.pickup_lng = destLng;
        }
      }
    }

    if (!destLat || !destLng || isNaN(destLat) || isNaN(destLng)) {
      clearRadarActiveTripRouteLayers();
      updateRadarTooltipBar(isPickedUp ? '請點右側輸入目的地導航' : '');
      return;
    }

    const renderKey = `${activeTrip.id}:${stage}:${currentGps.lat.toFixed(4)},${currentGps.lng.toFixed(4)}->${destLat.toFixed(4)},${destLng.toFixed(4)}`;
    if (!forceFit && renderKey === radarRouteRenderKey && radarRouteMainLine) {
      return;
    }
    radarRouteRenderKey = renderKey;

    clearRadarActiveTripRouteLayers();
    radarRouteRenderKey = renderKey;

    const routeColor = isPickedUp ? '#38bdf8' : '#C7FF2E';
    const badgeChar = isPickedUp ? '下' : '上';
    const badgeTitle = isPickedUp ? '前往目的地' : '前往上車點';

    const destIcon = L.divIcon({
      className: 'custom-active-dest-pin',
      html: `
        <div style="position:relative; width:0; height:0;">
          <span style="position:absolute; left:0; top:0; transform:translate(-50%,-50%); width:34px; height:34px; border-radius:9999px; background:${routeColor}; opacity:0.35;" class="animate-ping"></span>
          <div style="position:absolute; left:0; bottom:6px; transform:translateX(-50%); display:flex; flex-direction:column; align-items:center;">
            <div style="background:#0F0F0F; border:2.5px solid ${routeColor}; border-radius:9999px; padding:4px 12px 4px 5px; display:flex; align-items:center; gap:6px; white-space:nowrap; box-shadow:0 8px 20px rgba(0,0,0,0.55);">
              <span style="width:26px; height:26px; border-radius:9999px; background:${routeColor}; color:#0F0F0F; font-size:13px; font-weight:900; display:inline-flex; align-items:center; justify-content:center;">${badgeChar}</span>
              <span style="color:#FFFFFF; font-size:13px; font-weight:900;">${badgeTitle}</span>
            </div>
            <div style="width:0; height:0; border-left:7px solid transparent; border-right:7px solid transparent; border-top:8px solid ${routeColor}; margin-top:-1px;"></div>
          </div>
        </div>
      `,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    });

    radarActiveDestMarker = L.marker([destLat, destLng], { icon: destIcon, zIndexOffset: 900 }).addTo(radarMap);
    radarActiveDestMarker.on('click', () => {
      triggerHaptic('light');
      handleFullScreenNav();
    });

    const routeRes = await fetchDrivingRoute(currentGps.lat, currentGps.lng, destLat, destLng);
    let coords = [
      [currentGps.lat, currentGps.lng],
      [destLat, destLng],
    ];
    let etaText = '';

    if (routeRes && Array.isArray(routeRes.coordinates) && routeRes.coordinates.length > 1) {
      coords = routeRes.coordinates;
      const mins = Math.max(1, Math.round((Number(routeRes.durationSeconds) || 0) / 60));
      const km = ((Number(routeRes.distanceMeters) || 0) / 1000).toFixed(1);
      etaText = `約 ${mins} 分鐘 · ${km} km`;
    } else {
      const straightKm = calcHaversineKm(currentGps.lat, currentGps.lng, destLat, destLng);
      etaText = `約 ${straightKm.toFixed(1)} km`;
    }

    updateRadarTooltipBar(etaText);

    // 導航預覽雙層路線（深色外框 + 高亮霓虹綠/天藍主路徑）
    radarRouteBgLine = L.polyline(coords, {
      color: '#09090b',
      weight: 10,
      opacity: 0.78,
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(radarMap);

    radarRouteMainLine = L.polyline(coords, {
      color: routeColor,
      weight: 5,
      opacity: 0.96,
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(radarMap);

    if (forceFit) {
      const bounds = radarRouteMainLine.getBounds();
      if (bounds && bounds.isValid()) {
        radarMap.fitBounds(bounds, {
          paddingTopLeft: [54, 96],
          paddingBottomRight: [54, 210],
          maxZoom: 16,
          animate: true,
        });
        hasAutoFittedCurrentMapVisit = true;
      }
    }
  }

  /**
   * 自動調整雷達地圖縮放 (Scale)，確保司機目前位置與距離最近的第一張訂單皆完整落在可視範圍內
   */
  function fitRadarMapToNearestOrder() {
    if (!radarMap || typeof L === 'undefined') return;
    const validOrders = (Array.isArray(nearbyOrders) ? nearbyOrders : []).filter(
      (o) => o && o.pickup_lat != null && o.pickup_lng != null && !isNaN(Number(o.pickup_lat)) && !isNaN(Number(o.pickup_lng))
    );

    if (validOrders.length === 0) {
      radarMap.setView([currentGps.lat, currentGps.lng], 15, { animate: true });
      return;
    }

    // 找出距離司機目前位置最近的第一張訂單
    let nearest = validOrders[0];
    let minDist = calcHaversineKm(currentGps.lat, currentGps.lng, Number(nearest.pickup_lat), Number(nearest.pickup_lng));
    for (let i = 1; i < validOrders.length; i++) {
      const o = validOrders[i];
      const d = calcHaversineKm(currentGps.lat, currentGps.lng, Number(o.pickup_lat), Number(o.pickup_lng));
      if (d < minDist) {
        minDist = d;
        nearest = o;
      }
    }

    const bounds = L.latLngBounds([
      [currentGps.lat, currentGps.lng],
      [Number(nearest.pickup_lat), Number(nearest.pickup_lng)],
    ]);

    radarMap.fitBounds(bounds, {
      paddingTopLeft: [56, 100],     // 上方保留足夠空間讓大型乘客搶單氣泡不被切到
      paddingBottomRight: [56, 195], // 下方避開底部狀態卡片與浮動導覽列
      maxZoom: 15,
      animate: true,
    });
    hasAutoFittedCurrentMapVisit = true;
  }

  async function fetchGeocode(address) {
    if (!address) return null;
    try {
      const res = await fetch(`/api/geocode?address=${encodeURIComponent(address)}`);
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn('[Geocode Error]', e);
    }
    return null;
  }

  // 取得真實道路行車路網 (優先呼叫後端 API ➔ 前端 OSRM 備援)
  async function fetchDrivingRoute(originLat, originLng, destLat, destLng) {
    try {
      const res = await fetch(`/api/route?originLat=${originLat}&originLng=${originLng}&destLat=${destLat}&destLng=${destLng}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.coordinates) && data.coordinates.length > 1) {
          return data;
        }
      }
    } catch (e) {
      console.warn('[Route API Error, fallback to OSRM]', e);
    }

    try {
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${originLng},${originLat};${destLng},${destLat}?overview=full&geometries=geojson`;
      const osrmRes = await fetch(osrmUrl);
      if (osrmRes.ok) {
        const osrmData = await osrmRes.json();
        if (osrmData.code === 'Ok' && osrmData.routes && osrmData.routes[0]) {
          const route = osrmData.routes[0];
          const coords = (route.geometry?.coordinates || []).map((c) => [c[1], c[0]]);
          return {
            success: true,
            coordinates: coords,
            distanceMeters: Math.round(route.distance || 0),
            durationSeconds: Math.round(route.duration || 0),
            provider: 'osrm',
          };
        }
      }
    } catch (err) {
      console.warn('[Direct OSRM Error]', err);
    }

    return null;
  }

  function calculateCoordDistanceMeters(lat1, lon1, lat2, lon2) {
    const R = 6371e3;
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
  }

  let lastRouteFetchTime = 0;
  let lastRouteDriverPos = null;

  function initTrackingMap(order) {
    const mapContainer = document.getElementById('tracking-map-canvas');
    if (!mapContainer || typeof L === 'undefined' || !order) return;

    const driverLat = Number(currentGps.lat) || 25.0478;
    const driverLng = Number(currentGps.lng) || 121.5170;

    if (!trackingMap) {
      trackingMap = L.map('tracking-map-canvas', {
        center: [driverLat, driverLng],
        zoom: 15,
        zoomControl: false,
        attributionControl: false,
      });

      // 套用自訂地圖樣式（Google Maps Style Array / CartoDB 備援）
      createCustomStyledTileLayer().addTo(trackingMap);
    }

    trackingMarkers.forEach(m => trackingMap.removeLayer(m));
    trackingMarkers = [];
    if (trackingPolyline) {
      trackingMap.removeLayer(trackingPolyline);
      trackingPolyline = null;
    }

    // 依據行程階段決定目的地 (客上前前往上車點，客上後前往下車點)
    const isPickedUp = (tripStage === 'picked_up');
    let targetLat = isPickedUp ? Number(order.dropoff_lat) : Number(order.pickup_lat);
    let targetLng = isPickedUp ? Number(order.dropoff_lng) : Number(order.pickup_lng);
    const targetAddress = isPickedUp ? (order.dropoff_address || '下車地點') : (order.pickup_address || '上車地點');

    const isValidCoord = (lat, lng) => typeof lat === 'number' && !isNaN(lat) && typeof lng === 'number' && !isNaN(lng) && lat > 15 && lng > 100;

    if (!isValidCoord(targetLat, targetLng) && targetAddress && !isDropoffMissing(targetAddress)) {
      console.log(`[Tracking Map] 訂單 ${order.id} 尚無座標，嘗試即時查詢地理座標: "${targetAddress}"`);
      fetchGeocode(targetAddress).then((geo) => {
        if (geo && isValidCoord(geo.lat, geo.lng)) {
          if (isPickedUp) {
            order.dropoff_lat = geo.lat;
            order.dropoff_lng = geo.lng;
          } else {
            order.pickup_lat = geo.lat;
            order.pickup_lng = geo.lng;
          }
          initTrackingMap(order);
        }
      });
      // 暫時保底以司機座標微偏呈現避免出錯
      targetLat = driverLat + 0.003;
      targetLng = driverLng + 0.003;
    }

    // 1. 司機車輛 Marker (帶有呼吸光圈)
    const driverIcon = L.divIcon({
      className: 'tracking-driver-pin',
      html: `
        <div class="relative w-8 h-8 flex items-center justify-center">
          <span class="absolute inset-0 rounded-full bg-emerald-500/40 animate-ping"></span>
          <div class="w-8 h-8 rounded-full bg-slate-900 ring-2 ring-emerald-400 shadow-xl flex items-center justify-center text-sm font-bold text-amber-400">
            🚖
          </div>
        </div>
      `,
      iconSize: [32, 32],
      iconAnchor: [16, 16],
    });
    const dMarker = L.marker([driverLat, driverLng], { icon: driverIcon }).addTo(trackingMap);
    dMarker.bindPopup('<div class="text-xs font-bold text-[#F3F4F6] p-1">🚖 您的車輛位置</div>');
    trackingMarkers.push(dMarker);

    // 2. 目標地點 Marker (客上前：上車地點 / 客上後：下車目的地)
    const targetIcon = L.divIcon({
      className: 'tracking-target-pin',
      html: isPickedUp ? `
        <div class="flex flex-col items-center">
          <div class="px-2.5 py-1 rounded-full bg-slate-900 text-amber-400 text-[11px] font-black shadow-xl ring-2 ring-amber-400 flex items-center gap-1 whitespace-nowrap">
            <span>🏁</span>
            <span>下車地點</span>
          </div>
          <div class="w-2 h-2 bg-slate-900 rotate-45 -mt-1 ring-1 ring-amber-400"></div>
        </div>
      ` : `
        <div class="flex flex-col items-center">
          <div class="px-2.5 py-1 rounded-full bg-emerald-600 text-white text-[11px] font-black shadow-xl ring-2 ring-emerald-300 flex items-center gap-1 whitespace-nowrap">
            <span>🟢</span>
            <span>上車地點</span>
          </div>
          <div class="w-2 h-2 bg-emerald-600 rotate-45 -mt-1 ring-1 ring-emerald-300"></div>
        </div>
      `,
      iconSize: [80, 28],
      iconAnchor: [40, 28],
    });
    const tMarker = L.marker([targetLat, targetLng], { icon: targetIcon }).addTo(trackingMap);
    tMarker.bindPopup(`
      <div class="text-xs space-y-1 p-1">
        <p class="font-extrabold text-[#F3F4F6]">${isPickedUp ? '🏁 目的地（下車地點）' : '上車地點'}</p>
        <p class="text-[11px] text-[#A1A1AA]">${escapeHtml(targetAddress)}</p>
      </div>
    `);
    trackingMarkers.push(tMarker);

    // 3. 初始路線折線（先以兩點線起手，隨即由路網引擎替換為真實道路貼地線）
    trackingPolyline = L.polyline([
      [driverLat, driverLng],
      [targetLat, targetLng]
    ], {
      color: isPickedUp ? '#f59e0b' : '#10b981',
      weight: 5,
      dashArray: '6, 8',
      opacity: 0.7,
    }).addTo(trackingMap);

    // 4. 自動適應全螢幕視野
    try {
      trackingMap.fitBounds([[driverLat, driverLng], [targetLat, targetLng]], {
        padding: [50, 50],
        maxZoom: 16,
      });
    } catch {}

    // 5. 立即計算真實道路行車路網 (Real Road Geometry)
    lastRouteFetchTime = Date.now();
    lastRouteDriverPos = { lat: driverLat, lng: driverLng };
    fetchDrivingRoute(driverLat, driverLng, targetLat, targetLng).then((route) => {
      if (!trackingMap || !route || !route.coordinates || route.coordinates.length < 2) return;

      if (trackingPolyline) {
        trackingPolyline.setLatLngs(route.coordinates);
        trackingPolyline.setStyle({
          color: isPickedUp ? '#f59e0b' : '#059669', // 真實道路：翡翠綠 / 琥珀黃實線
          weight: 6,
          dashArray: null, // 實線，貼合真實公路
          opacity: 0.9,
          lineJoin: 'round',
        });
        try {
          trackingMap.fitBounds(trackingPolyline.getBounds(), {
            padding: [50, 50],
            maxZoom: 16,
          });
        } catch {}
      }

      // 更新介面上的即時里程與預估時間
      if (route.distanceMeters) {
        const distKm = (route.distanceMeters / 1000).toFixed(1);
        const mins = Math.max(1, Math.round(route.durationSeconds / 60));
        const etaEl = document.getElementById('trip-eta-text');
        if (etaEl && !isPickedUp) {
          etaEl.textContent = `預計 ${mins} 分鐘抵達 (${distKm} km)`;
        }
        const distEl = document.getElementById('trip-progress-dist-text');
        if (distEl) {
          distEl.textContent = `${distKm} km`;
        }
      }
    });

    setTimeout(() => {
      if (trackingMap) trackingMap.invalidateSize(true);
    }, 150);
  }

  function updateTrackingDriverGps(lat, lng) {
    if (!trackingMap || trackingMarkers.length === 0) return;
    const dMarker = trackingMarkers[0];
    if (dMarker && dMarker.setLatLng) {
      dMarker.setLatLng([lat, lng]);
    }
    if (trackingPolyline && trackingMarkers.length > 1) {
      const targetLatLng = trackingMarkers[1].getLatLng();
      const now = Date.now();
      const distMoved = lastRouteDriverPos
        ? calculateCoordDistanceMeters(lat, lng, lastRouteDriverPos.lat, lastRouteDriverPos.lng)
        : 999;

      // 移動超過 100 公尺或每隔 25 秒重新微調真實道路路徑
      if (distMoved > 100 || (now - lastRouteFetchTime > 25000 && distMoved > 30)) {
        lastRouteFetchTime = now;
        lastRouteDriverPos = { lat, lng };
        fetchDrivingRoute(lat, lng, targetLatLng.lat, targetLatLng.lng).then((route) => {
          if (route && route.coordinates && trackingPolyline) {
            trackingPolyline.setLatLngs(route.coordinates);
          }
        });
      } else {
        const latLngs = trackingPolyline.getLatLngs();
        if (Array.isArray(latLngs) && latLngs.length > 1) {
          latLngs[0] = L.latLng(lat, lng);
          trackingPolyline.setLatLngs(latLngs);
        }
      }
    }
  }

  // -------------------------------------------------------------
  // 5. GPS 定位追蹤
  // -------------------------------------------------------------
  function startGpsTracking() {
    if ('geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        onGpsSuccess,
        onGpsError,
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 5000 }
      );

      navigator.geolocation.watchPosition(
        (pos) => {
          currentGps.lat = pos.coords.latitude;
          currentGps.lng = pos.coords.longitude;
          currentGps.hasRealGps = true;
          updateRadarDriverGps(currentGps.lat, currentGps.lng);
          updateTrackingDriverGps(currentGps.lat, currentGps.lng);
          if (activeTrip) updateRadarActiveTripMode(false);
        },
        null,
        { enableHighAccuracy: true, maximumAge: 10000 }
      );
    }
  }

  function onGpsSuccess(pos) {
    currentGps.lat = pos.coords.latitude;
    currentGps.lng = pos.coords.longitude;
    currentGps.hasRealGps = true;
    updateRadarDriverGps(currentGps.lat, currentGps.lng);
    updateTrackingDriverGps(currentGps.lat, currentGps.lng);
    if (activeTrip) {
      updateRadarActiveTripMode(false);
    } else if (radarMap) {
      radarMap.panTo([currentGps.lat, currentGps.lng]);
    }
    fetchNearbyOrders();
  }

  function onGpsError(err) {
    console.warn('[GPS] 瀏覽器回報定位超時，使用預設座標:', err.message);
    fetchNearbyOrders();
  }

  // -------------------------------------------------------------
  // 6. 輪詢 1.5km 訂單與活躍任務
  // -------------------------------------------------------------
  function startPolling() {
    fetchNearbyOrders();
    fetchActiveTrip();

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      fetchNearbyOrders();
      fetchActiveTrip();
    }, 4000);
  }

  let lastOrdersRenderKey = '';

  function isAnyOverlayModalOpen() {
    const ids = ['order-filter-modal', 'order-sort-modal', 'home-location-modal', 'driver-cancel-order-modal'];
    return ids.some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains('hidden');
    });
  }

  async function fetchNearbyOrders() {
    if (!isDriverOnline) {
      renderOrdersList([]);
      return;
    }
    try {
      const url = `/api/dispatch/nearby-orders?lat=${currentGps.lat}&lng=${currentGps.lng}&radiusKm=100`;
      const res = await fetch(url);
      if (!res.ok) return;

      const data = await res.json();
      const orders = data.orders || [];
      nearbyOrders = orders;

      checkNewOrdersNotification(orders);
      // 開啟篩選／排序選單期間暫緩背景清單重繪，避免行動裝置瀏覽器圖層閃爍
      if (!isAnyOverlayModalOpen()) {
        renderOrdersList(orders);
      }
      updateRadarOrderMarkers(orders);

      const countBadge = document.getElementById('orders-count-badge');
      if (countBadge && !isAnyOverlayModalOpen()) {
        const prev = parseInt(countBadge.textContent) || 0;
        animateNumberTicker(countBadge, prev, orders.length, 160);
      }

      const mapCountEl = document.getElementById('map-radar-order-count');
      if (mapCountEl) {
        mapCountEl.textContent = String(orders.length);
      } else {
        const mapSubtext = document.getElementById('map-status-subtext');
        if (mapSubtext) mapSubtext.textContent = `半徑 1.5 km 內，${orders.length} 張可搶訂單`;
      }
    } catch (e) {
      console.warn('[Driver App] 查詢周邊訂單失敗:', e);
    }
  }

  function checkNewOrdersNotification(orders) {
    const brandNewIds = [];

    orders.forEach((ord) => {
      if (!knownOrderIds.has(ord.id)) {
        knownOrderIds.add(ord.id);
        if (hasInitialOrdersLoaded) {
          brandNewIds.push(ord.id);
          freshPopOrderIds.add(ord.id);
          setTimeout(() => {
            freshPopOrderIds.delete(ord.id);
          }, 4000);
        }
      }
    });

    if (!hasInitialOrdersLoaded) {
      hasInitialOrdersLoaded = true;
      return;
    }

    if (brandNewIds.length > 0) {
      triggerNewOrderAlert();
    }
  }

  function triggerNewOrderAlert() {
    playChime();

    const bellDot = document.getElementById('bell-dot');
    const navDot = document.getElementById('nav-dashboard-badge');
    if (bellDot) bellDot.classList.remove('hidden');
    if (navDot) navDot.classList.remove('hidden');
  }

  function playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.5);
    } catch (e) {}
  }

  // -------------------------------------------------------------
  // 7. 渲染可接單清單 (依即時/預約篩選，呈現導航與接單按鈕，支援線上/線下狀態)
  // -------------------------------------------------------------
  function formatWaitTime(isoStr) {
    if (!isoStr) return '剛剛';
    try {
      const diffMs = Date.now() - new Date(isoStr).getTime();
      const diffMins = Math.floor(diffMs / 60000);
      if (diffMins <= 0) return '剛剛';
      if (diffMins < 60) return `${diffMins} 分鐘前`;
      const diffHours = Math.floor(diffMins / 60);
      if (diffHours < 24) return `${diffHours} 小時前`;
      return `${Math.floor(diffHours / 24)} 天前`;
    } catch (e) {
      return '剛剛';
    }
  }

  function renderOrdersList(orders) {
    const container = document.getElementById('orders-list-container');
    const heroEmptyBanner = document.getElementById('hero-radar-empty-banner');
    const offlineState = document.getElementById('orders-offline-state');
    const countBadge = document.getElementById('orders-count-badge');

    // 1. 如果司機處於「已下線」狀態
    if (!isDriverOnline) {
      if (offlineState) offlineState.classList.remove('hidden');
      if (heroEmptyBanner) heroEmptyBanner.classList.add('hidden');
      if (container) {
        container.classList.add('hidden');
        container.innerHTML = '';
      }
      if (countBadge) countBadge.textContent = '0';
      return;
    }

    if (offlineState) offlineState.classList.add('hidden');

    // 2. 依照分類與距離篩選 (全部 / ⚡ 即時 / 📅 預約 / ✈️ 機場 & 距離限制)
    const list = Array.isArray(orders) ? orders : [];
    const filtered = list.filter((ord) => {
      // 類別篩選
      const isAirport = ord.service_type === 'airport' || Boolean(ord.note && ord.note.includes('機場'));
      const isSched = Boolean(ord.scheduled_time || (ord.note && ord.note.includes('預約')));
      if (currentOrderFilter === 'instant' && (isSched || isAirport)) return false;
      if (currentOrderFilter === 'scheduled' && !isSched) return false;
      if (currentOrderFilter === 'airport' && !isAirport) return false;

      // 距離篩選 (全部 / 5km / 15km / 30km / 50km)
      if (currentDistanceFilter !== 'all') {
        const maxDist = parseFloat(currentDistanceFilter);
        const dist = ord.distance_to_driver_km != null ? Number(ord.distance_to_driver_km) : (ord.distance_km != null ? Number(ord.distance_km) : 1.2);
        if (!isNaN(maxDist) && dist > maxDist) return false;
      }

      return true;
    });

    // 2.5 依照選取的排序模式排序 (最新 / 離我最近 / 價格最高 / 離家近)
    filtered.sort((a, b) => {
      if (currentOrderSort === 'distance') {
        const da = a.distance_to_driver_km != null ? Number(a.distance_to_driver_km) : 9999;
        const db = b.distance_to_driver_km != null ? Number(b.distance_to_driver_km) : 9999;
        return da - db;
      }
      if (currentOrderSort === 'price') {
        const fa = a.fare != null ? Number(a.fare) : -1;
        const fb = b.fare != null ? Number(b.fare) : -1;
        if (fb !== fa) return fb - fa;
        const da = a.distance_to_driver_km != null ? Number(a.distance_to_driver_km) : 9999;
        const db = b.distance_to_driver_km != null ? Number(b.distance_to_driver_km) : 9999;
        return da - db;
      }
      if (currentOrderSort === 'home' && driverHomeLocation) {
        const ha = getOrderHomeDistanceInfo(a);
        const hb = getOrderHomeDistanceInfo(b);
        return (ha ? ha.sortScore : 9999) - (hb ? hb.sortScore : 9999);
      }
      // 預設 latest：依建立時間由新到舊
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return String(b.id || '').localeCompare(String(a.id || ''));
    });

    if (countBadge) {
      const prev = parseInt(countBadge.textContent) || 0;
      animateNumberTicker(countBadge, prev, filtered.length, 160);
    }

    // 若清單內容、篩選、排序與新進單狀態皆無變化，略過 innerHTML 重寫以消除畫面閃爍
    const renderKey = [
      currentOrderFilter,
      currentDistanceFilter,
      currentOrderSort,
      driverHomeLocation ? `${driverHomeLocation.lat},${driverHomeLocation.lng}` : '',
      filtered.map((o) => `${o.id}:${o.status}:${o.fare || ''}:${freshPopOrderIds.has(o.id) ? '1' : '0'}:${isOrderBiddingByCurrentDriver(o) ? 'B' : '0'}`).join('|'),
    ].join('::');
    if (renderKey === lastOrdersRenderKey && container && container.children.length > 0) {
      return;
    }
    lastOrdersRenderKey = renderKey;

    // 3. 若無符合訂單，顯示輕量雷達掃描卡片
    if (filtered.length === 0) {
      if (heroEmptyBanner) heroEmptyBanner.classList.remove('hidden');
      if (container) {
        container.classList.add('hidden');
        container.innerHTML = '';
      }
      return;
    }

    // 4. 有符合訂單，渲染精緻可接單卡片清單 (統一保留大字版)
    if (heroEmptyBanner) heroEmptyBanner.classList.add('hidden');
    if (container) {
      container.classList.remove('hidden');
      const activeSizeStyle = largeCardStyle;

      // 輔助函式：拆分「主地標 (詳細地址)」為粗體主標題 + 細體副地址；若僅有地址或區域名稱則直接粗體顯示
      function splitLocationDisplay(rawAddr) {
        const trimmed = (rawAddr || '').trim();
        if (!trimmed) return { primary: '', detail: '' };
        const match = trimmed.match(/^(.+?)\s*[（(]([^（）()]+)[）)]\s*$/);
        if (match && match[1].trim() && match[2].trim()) {
          return { primary: match[1].trim(), detail: match[2].trim() };
        }
        return { primary: trimmed, detail: '' };
      }

      // 輔助函式：萃取預約單顯示時間 (MM/DD HH:mm)，顯示於類別標籤旁
      function formatOrderScheduledTime(ord) {
        if (ord.scheduled_time) {
          const d = new Date(ord.scheduled_time);
          if (!isNaN(d.getTime())) {
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const hh = String(d.getHours()).padStart(2, '0');
            const min = String(d.getMinutes()).padStart(2, '0');
            return `${mm}/${dd} ${hh}:${min}`;
          }
        }
        if (ord.note) {
          const m = ord.note.match(/預約(?:時間)?\s*[:：]\s*(?:20\d{2}[/-])?(\d{1,2}[/-]\d{1,2}\s+\d{1,2}:\d{2}|\d{1,2}:\d{2})/);
          if (m && m[1]) return m[1].trim();
        }
        return '';
      }

      // 輔助函式：過濾備註中的內部系統標記、重複類別與預約時間，讓備註精簡俐落
      function cleanOrderNoteForDisplay(rawNote) {
        if (!rawNote) return '';
        const noSys = rawNote.replace(/\[[A-Z0-9_]+(?::[^\]]*)?\]/g, '').trim();
        const parts = noSys
          .split(/\s*[·|]\s*/)
          .map((p) => p.trim())
          .filter(Boolean)
          .filter((p) => {
            // 移除重複的訂單類型（如「⚡ 即時」、「✈️ 機場預約(送機)」）
            if (/^(?:⚡\s*)?即時(?:單)?$/.test(p)) return false;
            if (/^(?:✈️\s*)?機場(?:預約|接送)(?:\s*[（(][^）)]+[）)])?$/.test(p)) return false;
            // 移除已搬移至類別標籤旁的預約時間（如「📅 預約: 2026/12/20 18:00」、「預約時間: ...」）
            if (/^(?:📅\s*)?預約(?:時間)?\s*[:：]\s*[\d/:\-\s]+(?:出發)?$/.test(p)) return false;
            return true;
          })
          .map((p) => p.replace(/^(?:📅\s*)?預約(?:時間)?\s*[:：]\s*[\d/:\-\s]+\s*/, '').trim())
          .filter(Boolean);
        return parts.join(' · ');
      }

      container.innerHTML = filtered.map((ord, idx) => {
        const isAirport = ord.service_type === 'airport' || Boolean(ord.note && ord.note.includes('機場'));
        const isScheduled = Boolean(ord.scheduled_time || (ord.note && ord.note.includes('預約')));
        const airportSubMatch = (ord.note || '').match(/機場(?:預約|接送)\s*[（(](送機|接機)[）)]/);
        const airportSubText = airportSubMatch ? ` · ${airportSubMatch[1]}` : '';
        const tagText = isAirport
          ? `✈️ 機場預約${airportSubText}`
          : isScheduled
            ? '預約'
            : '即時';
        const tagPillClass = isAirport
          ? 'bg-amber-400/15 text-amber-300 border border-amber-400/40'
          : isScheduled
            ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/40'
            : 'bg-[#C7FF2E]/15 text-[#C7FF2E] border border-[#C7FF2E]/40';
        const tagDotClass = isAirport
          ? 'bg-amber-400 shadow-[0_0_6px_#fbbf24]'
          : isScheduled
            ? 'bg-cyan-400'
            : 'bg-[#C7FF2E] shadow-[0_0_6px_#C7FF2E]';
        const scheduledTimeLabel = isScheduled ? formatOrderScheduledTime(ord) : '';

        // 司機到上車點距離 (距離我 X 公尺 / 距離我 X 公里)
        const rawDist = ord.distance_to_driver_km != null ? Number(ord.distance_to_driver_km) : (ord.distance_km != null ? Number(ord.distance_km) : 1.2);
        let distNumText = '';
        let distUnitText = '公里';
        if (rawDist < 1) {
          distNumText = Math.round(rawDist * 1000);
          distUnitText = '公尺';
        } else if (rawDist >= 10) {
          distNumText = Math.round(rawDist);
          distUnitText = '公里';
        } else {
          distNumText = rawDist % 1 === 0 ? rawDist : rawDist.toFixed(1);
          distUnitText = '公里';
        }

        // 乘客人數（非必填，移入頂部標籤列）
        const passengerCountVal = Number(ord.passenger_count || ord.passengers || 0);

        // 拆分上下車主地標 (粗體) 與細項地址 (細體)
        const pickupParts = splitLocationDisplay(ord.pickup_address || '未填寫上車地點');
        const dropoffParts = splitLocationDisplay(ord.dropoff_address || '');

        // 精簡乘客備註 (不重複類型與預約時間)
        const noteText = cleanOrderNoteForDisplay(ord.note);

        // 接單出價連結 (接單前無需導航按鈕，接到單後才需導航)
        const bidUrl = `/driver/bid?orderId=${encodeURIComponent(ord.id)}&source=web`;
        const isBidding = isOrderBiddingByCurrentDriver(ord);

        // 新出現的訂單套用明顯 Pop-up 彈出效果；初次載入套用交錯進場，既有訂單輪詢更新不重複抖動
        const isFreshPop = freshPopOrderIds.has(ord.id);
        const animClass = isFreshPop ? 'order-card-popup' : '';
        const animStyle = isFreshPop ? '' : '';

        return `
          <div class="rounded-3xl bg-[#141416] text-white ${activeSizeStyle.cardPadding} shadow-2xl border ${isBidding ? 'border-amber-400/55 bg-[#191612]' : 'border-[#26262b] hover:border-[#383842]'} ${animClass} flex gap-3 items-stretch transition overflow-hidden" ${animStyle}>
            <!-- 左側主要資訊區 (~75%) -->
            <div class="min-w-0 flex-1 flex flex-col justify-between space-y-2">
              <div class="space-y-2">
                <!-- 標籤列：類別膠囊 + 接單中狀態 (若有) + 預約時間 (若有) + 乘客數 (非必填，若有才顯示) -->
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ${tagPillClass} text-xs font-black tracking-wide">
                    <span class="w-1.5 h-1.5 rounded-full ${tagDotClass}"></span>
                    <span>${tagText}</span>
                  </span>
                  ${isBidding ? `
                    <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-400/15 text-amber-300 border border-amber-400/45 text-xs font-black tracking-wide">
                      <span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping"></span>
                      <span>接單中・媒合中</span>
                    </span>
                  ` : ''}
                  ${scheduledTimeLabel ? `
                    <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#1F1F26] border border-[#32323E] text-white text-xs font-black tracking-wide">
                      <span class="text-neutral-400">🕒</span>
                      <span>${escapeHtml(scheduledTimeLabel)}</span>
                    </span>
                  ` : ''}
                  ${passengerCountVal > 0 ? `
                    <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#1C1C22] border border-[#2E2E38] text-neutral-300 text-xs font-bold">
                      <span>👤</span>
                      <span>${passengerCountVal}人</span>
                    </span>
                  ` : ''}
                </div>

                <!-- 醒目距離 (距離我 X 公尺/公里；若為離家近排序則一併顯示距家距離) -->
                <div class="flex items-baseline gap-1.5 pt-0.5 flex-wrap">
                  <span class="${activeSizeStyle.distUnitClass}">距離我</span>
                  <span class="${activeSizeStyle.distNumClass}">${distNumText}</span>
                  <span class="${activeSizeStyle.distUnitClass}">${distUnitText}</span>
                  ${(() => {
                    if (currentOrderSort !== 'home' || !driverHomeLocation) return '';
                    const hInfo = getOrderHomeDistanceInfo(ord);
                    if (!hInfo || hInfo.kind === 'unknown') return '';
                    const hDistStr = hInfo.km < 1 ? `${Math.round(hInfo.km * 1000)} 公尺` : `${hInfo.km.toFixed(1)} 公里`;
                    const hLabel = hInfo.kind === 'dropoff' ? '下車距家' : '上車距家';
                    return `<span class="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#C7FF2E]/12 border border-[#C7FF2E]/35 text-[#C7FF2E] text-[11px] font-black">🏠 ${hLabel} ${hDistStr}</span>`;
                  })()}
                </div>

                <!-- 上下車地點 (有地標+地址時：地標粗體、下方地址細體；僅地址或區域時直接粗體) -->
                <div class="space-y-2">
                  <!-- 上車點 -->
                  <div class="flex items-start gap-2.5">
                    <span class="${activeSizeStyle.pillClass} rounded-full bg-[#C7FF2E]/15 text-[#C7FF2E] border border-[#C7FF2E]/40 flex items-center justify-center shrink-0 mt-0.5 font-black">上</span>
                    <div class="min-w-0 flex-1">
                      <p class="${activeSizeStyle.pickupTextClass}">${escapeHtml(pickupParts.primary)}</p>
                      ${pickupParts.detail ? `<p class="${activeSizeStyle.pickupDetailClass}">${escapeHtml(pickupParts.detail)}</p>` : ''}
                    </div>
                  </div>

                  <!-- 下車點 -->
                  <div class="flex items-start gap-2.5">
                    ${dropoffParts.primary ? `
                      <span class="${activeSizeStyle.pillClass} rounded-full bg-[#222226] text-neutral-300 border border-[#32323a] flex items-center justify-center shrink-0 mt-0.5 font-bold">下</span>
                      <div class="min-w-0 flex-1">
                        <p class="${activeSizeStyle.dropoffTextClass}">${escapeHtml(dropoffParts.primary)}</p>
                        ${dropoffParts.detail ? `<p class="${activeSizeStyle.dropoffDetailClass}">${escapeHtml(dropoffParts.detail)}</p>` : ''}
                      </div>
                    ` : `
                      <span class="${activeSizeStyle.pillClass} rounded-full border border-dashed border-neutral-600 text-neutral-500 flex items-center justify-center shrink-0 mt-0.5 font-bold">下</span>
                      <div class="min-w-0 flex-1">
                        <p class="font-bold text-neutral-500 text-base leading-snug">未填</p>
                        <p class="${activeSizeStyle.dropoffDetailClass} text-neutral-500">乘客上車後告知目的地</p>
                      </div>
                    `}
                  </div>
                </div>

                <!-- 醒目備註 (Amber Accent 高對比警示框，嚴格防止水平溢出並支援自然換行) -->
                ${noteText ? `
                  <div class="rounded-xl bg-[#231e13] border border-amber-500/40 px-2.5 py-1.5 text-amber-300 ${activeSizeStyle.noteTextClass} flex items-start gap-1.5 overflow-hidden">
                    <span class="text-amber-400 font-black shrink-0">備註：</span>
                    <span class="min-w-0 flex-1 font-bold leading-snug break-words [overflow-wrap:anywhere]">${escapeHtml(noteText)}</span>
                  </div>
                ` : ''}
              </div>
            </div>

            <!-- 右側接單主操作按鈕（若已送出出價則鎖定為「接單中」防誤按） -->
            <div class="w-20 sm:w-24 shrink-0 flex items-stretch">
              ${isBidding ? `
                <button type="button" disabled aria-disabled="true"
                  class="w-full rounded-2xl bg-amber-500/20 border-2 border-amber-400/60 text-amber-300 font-black flex flex-col items-center justify-center gap-1 ${activeSizeStyle.btnBidClass} cursor-not-allowed select-none tracking-wider">
                  <span class="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
                  <span class="text-sm sm:text-base font-black leading-tight">接單中</span>
                  <span class="text-[11px] font-bold text-amber-200/80 leading-none">媒合中</span>
                </button>
              ` : `
                <a href="${bidUrl}"
                   class="w-full rounded-2xl bg-[#C7FF2E] hover:bg-[#bbf022] text-[#0F0F0F] font-black flex flex-col items-center justify-center ${activeSizeStyle.btnBidClass} btn-spring shadow-lg shadow-[#C7FF2E]/25 transition tracking-wider"
                   onclick="window.__triggerHaptic && window.__triggerHaptic('medium')">
                  <span class="text-base sm:text-lg font-black leading-tight">接單</span>
                </a>
              `}
            </div>
          </div>
        `;
      }).join('');
    }
  }

  // -------------------------------------------------------------
  // 8. 活躍任務查詢與狀態控制 (Tracking Mode) + 有單執行中自動收合下方可接單區塊
  // -------------------------------------------------------------
  let isAvailableOrdersCollapsed = false;
  let availableOrdersManualOverrideTripId = null;

  function syncAvailableOrdersCollapseUi() {
    const collapsible = document.getElementById('available-orders-collapsible');
    const toggleBtn = document.getElementById('btn-toggle-available-orders');
    const toggleLabel = document.getElementById('available-orders-toggle-label');
    const chevron = document.getElementById('available-orders-chevron');
    if (!collapsible) return;

    if (activeTrip) {
      if (availableOrdersManualOverrideTripId !== activeTrip.id) {
        isAvailableOrdersCollapsed = true;
      }
      if (toggleBtn) toggleBtn.classList.remove('hidden');
      collapsible.classList.toggle('hidden', isAvailableOrdersCollapsed);
      if (toggleLabel) toggleLabel.textContent = isAvailableOrdersCollapsed ? '展開' : '收合';
      if (chevron) chevron.classList.toggle('rotate-180', !isAvailableOrdersCollapsed);
    } else {
      isAvailableOrdersCollapsed = false;
      availableOrdersManualOverrideTripId = null;
      if (toggleBtn) toggleBtn.classList.add('hidden');
      collapsible.classList.remove('hidden');
      if (chevron) chevron.classList.remove('rotate-180');
    }
  }

  function toggleAvailableOrdersSection() {
    if (!activeTrip) return;
    isAvailableOrdersCollapsed = !isAvailableOrdersCollapsed;
    availableOrdersManualOverrideTripId = activeTrip.id;
    syncAvailableOrdersCollapseUi();
  }

  document.getElementById('btn-toggle-available-orders')?.addEventListener('click', toggleAvailableOrdersSection);
  document.getElementById('btn-available-orders-title')?.addEventListener('click', () => {
    if (activeTrip) toggleAvailableOrdersSection();
  });

  async function fetchActiveTrip() {
    const driverIdentifier = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id');
    if (!driverIdentifier || driverIdentifier === 'driver_guest') return;
    try {
      const res = await fetch(`/api/driver/${encodeURIComponent(driverIdentifier)}/active-trip`);
      if (!res.ok) return;

      const data = await res.json();
      const reminder = document.getElementById('active-trip-reminder');
      const reminderText = document.getElementById('active-trip-reminder-text');
      const activeCard = document.getElementById('active-trip-card');

      if (data.hasActiveTrip && data.order) {
        activeTrip = data.order;
        unmarkOrderAsSubmittedBid(activeTrip.id);
        // 優先尊重後端或本地暫存之 arrived 狀態
        const localStage = localStorage.getItem(`active_trip_stage_${activeTrip.id}`);
        if (localStage && activeTrip.status === 'accepted') {
          activeTrip.status = localStage;
        }
        tripStage = activeTrip.status || 'accepted';

        if (reminder) {
          reminder.classList.add('hidden');
        }
        renderActiveTripUi(activeTrip);
        renderActiveTripCard(activeTrip);
        syncAvailableOrdersCollapseUi();
        updateRadarOrderMarkers(nearbyOrders);
        updateRadarActiveTripMode(false);
      } else {
        if (activeTrip) {
          console.log('[Driver App] 活躍任務已結束或由乘客取消');
          activeTrip = null;
          tripStage = 'idle';
          switchView('dashboard');
          fetchNearbyOrders();
          alert('🔔 此筆訂單已結束或由乘客取消，已為您返回接單大廳！');
        }
        activeTrip = null;
        if (reminder) reminder.classList.add('hidden');
        if (activeCard) activeCard.classList.add('hidden');
        syncAvailableOrdersCollapseUi();
        updateRadarOrderMarkers(nearbyOrders);
        updateRadarActiveTripMode(false);
      }
    } catch (e) {
      console.warn('[Driver App] 查詢活躍任務失敗:', e);
    } finally {
      fetchScheduledTrips();
    }
  }

  // -------------------------------------------------------------
  // 8.5 預約行程清單查詢 (Scheduled Trips)
  // -------------------------------------------------------------
  async function fetchScheduledTrips() {
    const driverIdentifier = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id');
    if (!driverIdentifier || driverIdentifier === 'driver_guest') return;

    try {
      const res = await fetch(`/api/driver/${encodeURIComponent(driverIdentifier)}/scheduled-trips`);
      if (!res.ok) return;
      const data = await res.json();
      const sec = document.getElementById('scheduled-trips-section');
      const container = document.getElementById('scheduled-trips-container');
      const badge = document.getElementById('scheduled-count-badge');

      if (!sec || !container) return;

      const orders = data.scheduledOrders || [];
      if (badge) badge.textContent = orders.length;

      if (orders.length === 0) {
        sec.classList.add('hidden');
        container.innerHTML = '';
        return;
      }

      sec.classList.remove('hidden');
      container.innerHTML = orders.map(ord => {
        const timeMatch = ord.note?.match(/預約時間:\s*([^\[]+)/);
        const timeText = timeMatch ? timeMatch[1].trim() : (ord.scheduled_time ? new Date(ord.scheduled_time).toLocaleString('zh-TW', { hour12: false }) : '預約時間');
        const fareText = ord.fare && Number(ord.fare) > 0 ? `$${ord.fare}` : '';
        const mapUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(ord.pickup_address)}&travelmode=driving&openExternalBrowser=1`;

        return `
          <div class="rounded-2xl bg-[#16161A] p-4 shadow-md border border-sky-400/35 space-y-3 relative overflow-hidden">
            <div class="flex items-center justify-between">
              <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-300 text-xs font-black border border-sky-400/35">
                <span>📅</span> ${timeText}
              </span>
              <span class="text-xs text-[#71717A] font-mono font-bold">#${ord.id.slice(-4)}</span>
            </div>

            <div class="space-y-2 text-xs">
              <div class="flex items-start gap-2">
                <span class="driver-badge-pickup !w-6 !h-6 !text-[11px]">上</span>
                <p class="font-bold text-[#F3F4F6] leading-snug text-sm">${ord.pickup_address}</p>
              </div>
              <div class="flex items-start gap-2">
                <span class="driver-badge-dropoff !w-6 !h-6 !text-[11px]">下</span>
                <p class="font-medium text-[#A1A1AA] leading-snug text-sm">${ord.dropoff_address || '乘客上車後說明'}</p>
              </div>
            </div>

            <div class="pt-2 border-t border-[#2A2A32] flex items-center justify-between text-xs">
              <span class="text-[#A1A1AA]">乘客 ${ord.passenger_count || 1} 人</span>
              <span class="font-black text-[#C7FF2E] text-sm">${fareText}</span>
            </div>

            <div class="pt-1 flex items-center gap-2">
              <a href="${mapUrl}" target="_blank" class="flex-1 py-2.5 px-3 rounded-xl bg-[#1E1E24] hover:bg-[#26262F] border border-[#2E2E38] text-[#F3F4F6] text-xs font-bold text-center transition flex items-center justify-center gap-1">
                <span>🗺️</span> 路線預覽
              </a>
              <span class="text-[11px] text-amber-300 font-semibold px-2.5 py-1.5 bg-amber-500/12 border border-amber-400/30 rounded-lg">
                ⏰ 出發前 1 小時提醒出車
              </span>
            </div>
          </div>
        `;
      }).join('');
    } catch (e) {
      console.warn('[Driver App] 查詢預約任務失敗:', e);
    }
  }

  // 判斷下車地址是否未填或為預設占位字
  function isDropoffMissing(addr) {
    if (!addr) return true;
    const clean = addr.trim();
    return clean === '' || clean === '未提供下車地址' || clean === '乘客上車後說明' || clean === '未填' || clean === '---' || clean === '載入中...';
  }

  // 彈出輸入框請司機補填乘客下車地點
  function openDropoffInputModal(onConfirmCallback) {
    const modal = document.getElementById('dropoff-input-modal');
    const input = document.getElementById('input-manual-dropoff');
    const err = document.getElementById('dropoff-modal-error');
    if (!modal) return;
    if (err) err.classList.add('hidden');
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 150);
    }
    modal.classList.remove('hidden');

    const confirmBtn = document.getElementById('btn-confirm-dropoff-modal');
    const cancelBtn = document.getElementById('btn-cancel-dropoff-modal');

    const handleConfirm = async () => {
      const val = input ? input.value.trim() : '';
      if (!val) {
        if (err) {
          err.textContent = '請輸入下車地點！';
          err.classList.remove('hidden');
        }
        return;
      }
      confirmBtn.disabled = true;
      const originalHtml = confirmBtn.innerHTML;
      confirmBtn.innerHTML = '<span>儲存並解析中...</span>';
      try {
        if (activeTrip) {
          activeTrip.dropoff_address = val;
          const res = await fetch(`/api/driver/order/${encodeURIComponent(activeTrip.id)}/destination`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dropoffAddress: val }),
          });
          if (res.ok) {
            const data = await res.json();
            if (data.lat && data.lng) {
              activeTrip.dropoff_lat = data.lat;
              activeTrip.dropoff_lng = data.lng;
            }
          }
        }
        modal.classList.add('hidden');
        if (typeof onConfirmCallback === 'function') {
          onConfirmCallback(val);
        }
      } catch (e) {
        console.warn('[Driver App] 更新下車地點失敗:', e);
        modal.classList.add('hidden');
        if (typeof onConfirmCallback === 'function') {
          onConfirmCallback(val);
        }
      } finally {
        confirmBtn.disabled = false;
        confirmBtn.innerHTML = originalHtml;
      }
    };

    const handleCancel = () => {
      modal.classList.add('hidden');
    };

    if (confirmBtn) confirmBtn.onclick = handleConfirm;
    if (cancelBtn) cancelBtn.onclick = handleCancel;
  }

  // 全螢幕導航點擊處理：接單時導航至上車地點；客上後導航至下車點（若未填則彈窗輸入）
  function handleFullScreenNav() {
    if (!activeTrip) {
      switchView('dashboard');
      return;
    }

    // 進入追蹤畫面前記錄來源頁籤並同步最新階段（確保已到點／客上狀態一致）
    if (currentActiveView && currentActiveView !== 'tracking') {
      previousViewBeforeTracking = currentActiveView;
    }
    tripStage = activeTrip.status || tripStage || 'accepted';

    const isPickedUp = (tripStage === 'picked_up');
    if (!isPickedUp) {
      // 1. 一開始接單時（或已到點等待乘客時）：點擊進入地圖，導航至上車地點
      switchView('tracking');
      renderActiveTripUi(activeTrip);
    } else {
      // 2. 如果回報乘客上車，點開後帶入下車地址，如果客人沒有填，跳出輸入框請司機輸入
      if (isDropoffMissing(activeTrip.dropoff_address)) {
        openDropoffInputModal((newDropoff) => {
          activeTrip.dropoff_address = newDropoff;
          renderActiveTripCard(activeTrip);
          renderActiveTripUi(activeTrip);
          switchView('tracking');
        });
      } else {
        // 客人有填，直接帶入下車地址並切換至地圖導航
        switchView('tracking');
        renderActiveTripUi(activeTrip);
      }
    }
  }

  // 以司機身分開啟官方帳號與指定訂單乘客溝通
  async function openPassengerChatForOrder(order) {
    if (!order || !order.id) return;
    triggerHaptic('light');
    const driverId = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id') || '';
    let targetOaUrl = config.oaUrl || 'https://lin.ee/AOp42u7';

    try {
      const res = await fetch('/api/driver/open-passenger-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id, driverId }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.oaUrl) targetOaUrl = data.oaUrl;
      }
    } catch (e) {
      console.warn('[Open Passenger Chat] 綁定對話失敗，改直接開啟官方帳號:', e);
    }

    try {
      if (typeof liff !== 'undefined' && liff.isInClient && liff.isInClient()) {
        liff.openWindow({ url: targetOaUrl, external: true });
        return;
      }
    } catch (_) {}

    const opened = window.open(targetOaUrl, '_blank', 'noopener');
    if (!opened) {
      window.location.href = targetOaUrl;
    }
  }

  function renderActiveTripCard(order) {
    const card = document.getElementById('active-trip-card');
    if (!card || !order) return;

    card.classList.remove('hidden');

    const stageBadge = document.getElementById('active-card-stage-badge');
    const chatBtn = document.getElementById('btn-active-card-chat');
    const pickupEl = document.getElementById('active-card-pickup');
    const dropoffEl = document.getElementById('active-card-dropoff');
    const passengerEl = document.getElementById('active-card-passenger');
    const fareEl = document.getElementById('active-card-fare');
    const actionBtn = document.getElementById('btn-active-card-action');
    const actionIcon = document.getElementById('active-card-action-icon');
    const actionText = document.getElementById('active-card-action-text');
    const navBtn = document.getElementById('btn-active-card-nav');
    const noShowCardBtn = document.getElementById('btn-active-card-no-show');

    if (chatBtn) {
      chatBtn.onclick = () => openPassengerChatForOrder(order);
    }
    if (pickupEl) pickupEl.textContent = order.pickup_address || '未提供上車地址';

    if (dropoffEl) {
      const isMissing = isDropoffMissing(order.dropoff_address);
      if (isMissing) {
        dropoffEl.innerHTML = `<span class="text-amber-300 font-bold hover:underline cursor-pointer flex items-center gap-1" title="點擊輸入下車地點"><span>未提供下車地址（點此輸入）</span><span class="text-xs">✏️</span></span>`;
        dropoffEl.onclick = () => {
          openDropoffInputModal((newDropoff) => {
            order.dropoff_address = newDropoff;
            renderActiveTripCard(order);
            renderActiveTripUi(order);
          });
        };
      } else {
        dropoffEl.textContent = order.dropoff_address;
        dropoffEl.onclick = null;
      }
    }

    const passCount = order.passenger_count || order.passengers || 1;
    if (passengerEl) passengerEl.textContent = `乘客 ${passCount} 人`;
    if (fareEl) {
      if (order.fare && Number(order.fare) > 0) {
        fareEl.textContent = `$${order.fare} 元`;
        fareEl.classList.remove('hidden');
      } else {
        fareEl.textContent = '';
        fareEl.classList.add('hidden');
      }
    }

    const stage = order.status || tripStage || 'accepted';
    if (stage === 'accepted') {
      if (stageBadge) stageBadge.textContent = '🔔 任務已接單・前往上車點';
      if (actionIcon) actionIcon.textContent = '📍';
      if (actionText) actionText.textContent = '我已抵達上車點';
      if (actionBtn) actionBtn.className = 'w-full py-3.5 px-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white text-base font-black shadow-md transition flex items-center justify-center gap-1.5 active:scale-95 tracking-wide';
      if (noShowCardBtn) noShowCardBtn.classList.add('hidden');
    } else if (stage === 'arrived') {
      if (stageBadge) stageBadge.textContent = '🚕 司機已到點・等待乘客上車';
      if (actionIcon) actionIcon.textContent = '👥';
      if (actionText) actionText.textContent = '乘客已上車';
      if (actionBtn) actionBtn.className = 'w-full py-3.5 px-3 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-base font-black shadow-md transition flex items-center justify-center gap-1.5 active:scale-95 tracking-wide';
      if (noShowCardBtn) {
        noShowCardBtn.classList.remove('hidden');
        noShowCardBtn.onclick = () => performNoShowAction();
      }
    } else if (stage === 'picked_up') {
      if (stageBadge) stageBadge.textContent = '🏁 行程進行中・前往目的地';
      if (actionIcon) actionIcon.textContent = '✅';
      if (actionText) actionText.textContent = '到達目的地（結單）';
      if (actionBtn) actionBtn.className = 'w-full py-3.5 px-3 rounded-2xl bg-[#C7FF2E] hover:bg-[#B8F020] text-[#0F0F0F] text-base font-black shadow-md transition flex items-center justify-center gap-1.5 active:scale-95 tracking-wide';
      if (noShowCardBtn) noShowCardBtn.classList.add('hidden');
    }

    if (navBtn) {
      navBtn.onclick = handleFullScreenNav;
    }

    // 進行中卡片底部向下箭頭：展開 / 收合第三顆「取消訂單」按鈕
    const moreToggleBtn = document.getElementById('btn-active-card-more-toggle');
    const morePanel = document.getElementById('active-card-more-panel');
    const moreChevron = document.getElementById('active-card-more-chevron');
    const cancelOrderBtn = document.getElementById('btn-active-card-cancel');

    if (morePanel && morePanel.dataset.orderId !== order.id) {
      morePanel.classList.add('hidden');
      morePanel.dataset.orderId = order.id || '';
      if (moreChevron) moreChevron.classList.remove('rotate-180');
      if (moreToggleBtn) moreToggleBtn.setAttribute('aria-expanded', 'false');
    }

    if (moreToggleBtn && morePanel) {
      moreToggleBtn.onclick = () => {
        const isHidden = morePanel.classList.toggle('hidden');
        if (moreChevron) moreChevron.classList.toggle('rotate-180', !isHidden);
        moreToggleBtn.setAttribute('aria-expanded', String(!isHidden));
      };
    }

    if (cancelOrderBtn) {
      cancelOrderBtn.onclick = () => openDriverCancelOrderModal(order);
    }

    // 點擊進行中任務卡片本身（排除內部按鈕與未填下車輸入區），直接進入 Tracking Trip 全螢幕追蹤模式
    card.onclick = (e) => {
      if (e.target && e.target.closest('button, a, input, select, textarea')) return;
      if (isDropoffMissing(order.dropoff_address) && e.target && e.target.closest('#active-card-dropoff')) return;
      triggerHaptic('light');
      handleFullScreenNav();
    };
  }

  let pendingCancelOrder = null;

  function openDriverCancelOrderModal(order) {
    if (!order || !order.id) return;
    pendingCancelOrder = order;
    syncDriverCancelModalCopy();
    // 開啟確認視窗時同步拉取最新後台設定（確保罰款金額／文案變更即時生效）
    fetchConfig().catch(() => {});
    const modal = document.getElementById('driver-cancel-order-modal');
    if (modal) {
      modal.classList.remove('hidden');
    }
  }

  function closeDriverCancelOrderModal() {
    pendingCancelOrder = null;
    const modal = document.getElementById('driver-cancel-order-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  async function confirmDriverCancelOrder() {
    const targetOrder = pendingCancelOrder;
    if (!targetOrder || !targetOrder.id) {
      closeDriverCancelOrderModal();
      return;
    }

    const confirmBtn = document.getElementById('btn-confirm-driver-cancel');
    if (confirmBtn) confirmBtn.disabled = true;

    const driverId = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id') || 'driver_guest';
    try {
      const res = await fetch('/api/driver/trip-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: targetOrder.id,
          driverId,
          action: 'driver_cancel',
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        alert(`取消失敗: ${result.error || '伺服器錯誤'}`);
        return;
      }

      closeDriverCancelOrderModal();
      localStorage.removeItem(`active_trip_stage_${targetOrder.id}`);
      expandedHistoryOrderIds.delete(targetOrder.id);

      if (activeTrip && activeTrip.id === targetOrder.id) {
        activeTrip = null;
        tripStage = 'idle';
        const activeCard = document.getElementById('active-trip-card');
        if (activeCard) activeCard.classList.add('hidden');
      }

      alert(result.message || '已取消該筆訂單。');
      await Promise.all([fetchActiveTrip(), fetchNearbyOrders(), loadHistoryOrders()]);
    } catch (e) {
      alert(`網路異常: ${e.message}`);
    } finally {
      if (confirmBtn) confirmBtn.disabled = false;
    }
  }

  const btnAbortDriverCancel = document.getElementById('btn-abort-driver-cancel');
  const btnConfirmDriverCancel = document.getElementById('btn-confirm-driver-cancel');
  const driverCancelModalOverlay = document.getElementById('driver-cancel-order-modal');
  if (btnAbortDriverCancel) btnAbortDriverCancel.addEventListener('click', closeDriverCancelOrderModal);
  if (btnConfirmDriverCancel) btnConfirmDriverCancel.addEventListener('click', confirmDriverCancelOrder);
  if (driverCancelModalOverlay) {
    driverCancelModalOverlay.addEventListener('click', (e) => {
      if (e.target === driverCancelModalOverlay) closeDriverCancelOrderModal();
    });
  }

  function renderActiveTripUi(order) {
    if (!order) return;
    tripStage = order.status || tripStage || 'accepted';
    const pickupEl = document.getElementById('trip-pickup-addr');
    const dropoffEl = document.getElementById('trip-dropoff-addr');
    const extNavBtn = document.getElementById('btn-trip-ext-nav');
    const extNavText = document.getElementById('btn-trip-ext-nav-text');
    const passengerName = document.getElementById('trip-passenger-name');
    const headerTitle = document.getElementById('tracking-header-title');

    const step1Title = document.getElementById('trip-step1-title');
    const step1Eta = document.getElementById('trip-eta-text');
    const step2Title = document.getElementById('trip-step2-title');
    const step2Subtext = document.getElementById('trip-step2-subtext');

    if (pickupEl) pickupEl.textContent = order.pickup_address || '---';

    const isPickedUp = (tripStage === 'picked_up');
    const isMissing = isDropoffMissing(order.dropoff_address);

    if (dropoffEl) {
      if (isMissing) {
        dropoffEl.innerHTML = `<span class="text-amber-600 font-bold hover:underline cursor-pointer flex items-center gap-1"><span>未填寫目的地（點此補填）</span><span>✏️</span></span>`;
        dropoffEl.onclick = () => {
          openDropoffInputModal((newDropoff) => {
            order.dropoff_address = newDropoff;
            renderActiveTripCard(order);
            renderActiveTripUi(order);
          });
        };
      } else {
        dropoffEl.textContent = order.dropoff_address;
        dropoffEl.onclick = null;
      }
    }

    if (passengerName) passengerName.textContent = `乘客 (訂單 #${order.id.slice(-4)})`;

    const targetAddr = isPickedUp ? order.dropoff_address : order.pickup_address;

    if (headerTitle) {
      headerTitle.textContent = isPickedUp ? '載客中・前往下車地點' : '行程進行中 (Tracking Trip)';
    }

    if (step1Title) {
      step1Title.textContent = isPickedUp ? '✅ 上車地點 (乘客已上車)' : '前往上車地點';
    }
    if (step1Eta) {
      step1Eta.textContent = isPickedUp ? '已接客出發' : '預計 5 分鐘抵達';
      if (isPickedUp) {
        step1Eta.className = 'text-xs text-slate-400 font-semibold mt-0.5';
      } else {
        step1Eta.className = 'text-xs text-emerald-600 font-semibold mt-0.5';
      }
    }

    if (step2Title) {
      step2Title.textContent = isPickedUp ? '🏁 前往下車地點（導航進行中）' : '前往下車地點';
      step2Title.className = isPickedUp ? 'text-xs font-black text-amber-300' : 'text-xs font-bold text-[#A1A1AA]';
    }
    if (step2Subtext) {
      if (isPickedUp) {
        step2Subtext.classList.remove('hidden');
        step2Subtext.textContent = '🚗 正在導航前往目的地';
      } else {
        step2Subtext.classList.add('hidden');
      }
    }

    // 支援在導航面板點擊下車區塊補填
    const dropoffBox = document.getElementById('trip-step2-box');
    if (dropoffBox) {
      if (isPickedUp && isMissing) {
        dropoffBox.classList.add('cursor-pointer', 'bg-amber-500/12', 'p-2.5', 'rounded-xl', 'border', 'border-amber-400/35');
        dropoffBox.onclick = () => {
          openDropoffInputModal((newDropoff) => {
            order.dropoff_address = newDropoff;
            renderActiveTripCard(order);
            renderActiveTripUi(order);
          });
        };
      } else {
        dropoffBox.classList.remove('cursor-pointer', 'bg-amber-500/12', 'p-2.5', 'rounded-xl', 'border', 'border-amber-400/35');
      }
    }

    if (extNavBtn) {
      if (isPickedUp && isMissing) {
        extNavBtn.onclick = (e) => {
          e.preventDefault();
          openDropoffInputModal((newDropoff) => {
            order.dropoff_address = newDropoff;
            renderActiveTripCard(order);
            renderActiveTripUi(order);
            window.open(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(newDropoff)}&travelmode=driving&openExternalBrowser=1`, '_blank');
          });
        };
        if (extNavText) {
          extNavText.textContent = '⚠️ 乘客未填目的地，點此輸入並啟動 Google Maps 導航';
        }
      } else {
        extNavBtn.onclick = null;
        extNavBtn.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(targetAddr || '台北車站')}&travelmode=driving&openExternalBrowser=1`;
        if (extNavText) {
          extNavText.textContent = isPickedUp
            ? `開啟 Google Maps 語音導航（前往下車地點：${order.dropoff_address || '目的地'}）`
            : `開啟 Google Maps 語音導航（前往上車地點：${order.pickup_address || '上車地點'}）`;
        }
      }
    }

    updateTripProgressAndAction(order);
    initTrackingMap(order);
  }

  function updateTripProgressAndAction(order) {
    const fillEl = document.getElementById('trip-progress-fill');
    const knobEl = document.getElementById('trip-progress-knob');
    const mainActionBtn = document.getElementById('btn-trip-main-action');
    const actionText = document.getElementById('trip-main-action-text');
    const actionIcon = document.getElementById('trip-main-action-icon');

    const startLabel = document.getElementById('trip-stage-start-label');
    const midLabel = document.getElementById('trip-stage-mid-label');
    const endLabel = document.getElementById('trip-stage-end-label');
    const noShowTripBtn = document.getElementById('btn-trip-no-show');

    if (tripStage === 'accepted') {
      if (fillEl) fillEl.style.width = '25%';
      if (knobEl) knobEl.style.left = '25%';
      if (actionIcon) actionIcon.textContent = '🔔';
      if (actionText) actionText.textContent = '我已抵達上車地點（到點通知）';
      if (startLabel) startLabel.className = 'text-[#C7FF2E] font-extrabold';
      if (midLabel) midLabel.className = 'text-[#71717A] font-bold';
      if (endLabel) endLabel.className = 'text-[#71717A] font-bold';
      mainActionBtn.className = 'w-full py-3.5 px-4 rounded-2xl bg-[#C7FF2E] hover:bg-[#B8F020] text-[#0F0F0F] font-black text-sm shadow-lg shadow-[#C7FF2E]/25 active:scale-98 transition flex items-center justify-center gap-2';
      if (noShowTripBtn) noShowTripBtn.classList.add('hidden');
    } else if (tripStage === 'arrived') {
      if (fillEl) fillEl.style.width = '60%';
      if (knobEl) knobEl.style.left = '60%';
      if (actionIcon) actionIcon.textContent = '🚕';
      if (actionText) actionText.textContent = '乘客已上車（出發前往目的地）';
      if (startLabel) startLabel.className = 'text-[#71717A] font-bold';
      if (midLabel) midLabel.className = 'text-amber-300 font-extrabold';
      if (endLabel) endLabel.className = 'text-[#71717A] font-bold';
      mainActionBtn.className = 'w-full py-3.5 px-4 rounded-2xl bg-amber-400 hover:bg-amber-300 text-[#0F0F0F] font-black text-sm shadow-lg shadow-amber-400/25 active:scale-98 transition flex items-center justify-center gap-2';
      if (noShowTripBtn) {
        noShowTripBtn.classList.remove('hidden');
        noShowTripBtn.onclick = () => performNoShowAction();
      }
    } else if (tripStage === 'picked_up') {
      if (fillEl) fillEl.style.width = '90%';
      if (knobEl) knobEl.style.left = '90%';
      if (actionIcon) actionIcon.textContent = '🏁';
      if (actionText) actionText.textContent = '到達目的地（完成結單）';
      if (startLabel) startLabel.className = 'text-[#71717A] font-bold';
      if (midLabel) midLabel.className = 'text-[#71717A] font-bold';
      if (endLabel) endLabel.className = 'text-[#C7FF2E] font-extrabold';
      mainActionBtn.className = 'w-full py-3.5 px-4 rounded-2xl bg-[#C7FF2E] hover:bg-[#B8F020] text-[#0F0F0F] font-black text-sm shadow-lg shadow-[#C7FF2E]/25 active:scale-98 transition flex items-center justify-center gap-2';
      if (noShowTripBtn) noShowTripBtn.classList.add('hidden');
    }
  }

  async function performNoShowAction() {
    if (!activeTrip) return;
    if (!confirm('確定回報「客人未出現」並取消本趟訂單嗎？\n取消後系統將自動為您補償 +1 點【補單點數】！')) {
      return;
    }
    const driverId = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id') || 'driver_guest';
    try {
      const res = await fetch('/api/driver/trip-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: activeTrip.id,
          driverId,
          action: 'no_show',
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        alert(`回報失敗: ${result.error || '伺服器錯誤'}`);
        return;
      }
      alert(result.message || '已回報客人未出現，並補償 +1 點補單點數！');
      localStorage.removeItem(`active_trip_stage_${activeTrip.id}`);
      activeTrip = null;
      const activeCard = document.getElementById('active-trip-card');
      if (activeCard) activeCard.classList.add('hidden');
      switchView('dashboard');
      fetchNearbyOrders();
      loadHistoryOrders();
    } catch (e) {
      alert(`網路異常: ${e.message}`);
    }
  }

  async function performTripAction() {
    if (!activeTrip) return;
    const btn = document.getElementById('btn-trip-main-action');
    const cardBtn = document.getElementById('btn-active-card-action');
    if (btn) btn.disabled = true;
    if (cardBtn) cardBtn.disabled = true;

    try {
      let action = 'arrived';
      if (tripStage === 'accepted') {
        action = 'arrived';
      } else if (tripStage === 'arrived') {
        action = 'picked_up';
      } else if (tripStage === 'picked_up') {
        action = 'completed';
        // 若訂單無詳細下車地址 / 無預估金額，回報下車時填寫金額為必填，導向金額填寫頁
        if (!activeTrip.fare || Number(activeTrip.fare) <= 0) {
          window.location.href = `/driver/adjust-fare?orderId=${encodeURIComponent(activeTrip.id)}`;
          return;
        }
      }

      const driverId = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id') || 'driver_guest';

      const res = await fetch('/api/driver/trip-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: activeTrip.id,
          driverId,
          action,
        }),
      });

      const result = await res.json();
      if (!res.ok) {
        alert(`動作失敗: ${result.error || '伺服器錯誤'}`);
        return;
      }

      alert(result.message || '操作成功！');
      triggerHaptic('success');

      if (action === 'arrived') {
        tripStage = 'arrived';
        if (activeTrip) activeTrip.status = 'arrived';
        localStorage.setItem(`active_trip_stage_${activeTrip.id}`, 'arrived');
      } else if (action === 'picked_up') {
        tripStage = 'picked_up';
        if (activeTrip) activeTrip.status = 'picked_up';
        localStorage.removeItem(`active_trip_stage_${activeTrip.id}`);
        // 回報乘客上車後，若乘客未填寫下車目的地，主動彈窗請司機補填
        if (activeTrip && isDropoffMissing(activeTrip.dropoff_address)) {
          openDropoffInputModal((newDropoff) => {
            activeTrip.dropoff_address = newDropoff;
            renderActiveTripCard(activeTrip);
            renderActiveTripUi(activeTrip);
          });
        }
      } else if (action === 'completed') {
        tripStage = 'completed';
        localStorage.removeItem(`active_trip_stage_${activeTrip.id}`);
        activeTrip = null;
        const activeCard = document.getElementById('active-trip-card');
        if (activeCard) activeCard.classList.add('hidden');
        switchView('dashboard');
        fetchNearbyOrders();
        loadHistoryOrders();
      }

      if (activeTrip) {
        renderActiveTripUi(activeTrip);
        renderActiveTripCard(activeTrip);
      }
      syncAvailableOrdersCollapseUi();
      updateRadarActiveTripMode(false);
    } catch (e) {
      alert(`網路異常: ${e.message}`);
    } finally {
      if (btn) btn.disabled = false;
      if (cardBtn) cardBtn.disabled = false;
    }
  }

  // -------------------------------------------------------------
  // 9. 畫面視圖切換 (Dashboard / Map / Tracking / Profile / History)
  // -------------------------------------------------------------
  function updateBottomDockUi(activeView) {
    const dock = document.getElementById('floating-bottom-dock');
    const navDashboard = document.getElementById('nav-btn-dashboard');
    const navMap = document.getElementById('nav-btn-map');
    const navHistory = document.getElementById('nav-btn-history');
    const navProfile = document.getElementById('nav-btn-profile');

    // 全站固定柔和深色護眼 Dock 樣式（含個人中心頁）
    if (dock) {
      dock.className = 'fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex items-center justify-center gap-3 sm:gap-4 p-2 rounded-full bg-[#141418]/95 backdrop-blur-xl border border-[#2B2B32] shadow-2xl transition-all duration-300';
    }

    const tabConfig = [
      { id: 'dashboard', btn: navDashboard },
      { id: 'map', btn: navMap },
      { id: 'history', btn: navHistory },
      { id: 'profile', btn: navProfile },
    ];

    tabConfig.forEach(({ id, btn }) => {
      if (!btn) return;
      const isActive = (id === activeView);

      if (isActive) {
        // 選取中狀態：放大電光綠色大圓鈕 + 黑色 Icon
        btn.className = 'dock-tab-btn relative w-14 h-14 sm:w-16 sm:h-16 rounded-full flex items-center justify-center bg-[#C7FF2E] text-black shadow-lg shadow-[#C7FF2E]/35 ring-4 ring-[#C7FF2E]/25 scale-105 transition-all duration-200 cursor-pointer active:scale-90';
      } else {
        // 未選取狀態：統一深炭圓鈕
        btn.className = 'dock-tab-btn relative w-14 h-14 sm:w-16 sm:h-16 rounded-full flex items-center justify-center bg-[#1E1E24] text-neutral-300 hover:text-white border border-[#2D2D36] active:scale-90 transition-all duration-200 cursor-pointer';
      }
    });
  }

  function switchView(viewName) {
    if (viewName === 'tracking' && currentActiveView && currentActiveView !== 'tracking') {
      previousViewBeforeTracking = currentActiveView;
    }
    currentActiveView = viewName;

    const viewDashboard = document.getElementById('view-dashboard');
    const viewMap = document.getElementById('view-map');
    const viewTracking = document.getElementById('view-tracking');
    const viewProfile = document.getElementById('view-profile');
    const viewHistory = document.getElementById('view-history');

    if (viewDashboard) viewDashboard.classList.add('hidden');
    if (viewMap) viewMap.classList.add('hidden');
    if (viewTracking) viewTracking.classList.add('hidden');
    if (viewProfile) viewProfile.classList.add('hidden');
    if (viewHistory) viewHistory.classList.add('hidden');

    if (viewName === 'dashboard') {
      if (viewDashboard) viewDashboard.classList.remove('hidden');
    } else if (viewName === 'map') {
      if (viewMap) viewMap.classList.remove('hidden');
      hasAutoFittedCurrentMapVisit = false;
      if (!radarMap) {
        initLeafletRadarMap();
      }
      setTimeout(() => {
        if (radarMap) {
          radarMap.invalidateSize(true);
          updateRadarOrderMarkers(nearbyOrders);
          if (activeTrip) {
            updateRadarActiveTripMode(true);
          } else {
            updateRadarActiveTripMode(false);
            fitRadarMapToNearestOrder();
          }
        }
      }, 120);
      setTimeout(() => {
        if (radarMap) {
          radarMap.invalidateSize(true);
        }
      }, 380);
    } else if (viewName === 'history') {
      if (viewHistory) viewHistory.classList.remove('hidden');
      loadHistoryOrders();
    } else if (viewName === 'profile') {
      if (viewProfile) viewProfile.classList.remove('hidden');
      updateProfileViewUi();
    } else if (viewName === 'tracking') {
      if (viewTracking) viewTracking.classList.remove('hidden');
      setTimeout(() => {
        if (trackingMap) trackingMap.invalidateSize(true);
      }, 100);
    }

    updateBottomDockUi(viewName);
  }

  // -------------------------------------------------------------
  // 10. 側邊選單與歷史訂單
  // -------------------------------------------------------------
  function openSideDrawer() {
    const backdrop = document.getElementById('drawer-backdrop');
    const drawer = document.getElementById('side-drawer');
    if (backdrop && drawer) {
      backdrop.classList.remove('hidden');
      drawer.classList.remove('translate-x-full');
      // 開啟選單時預先更新歷史統計
      loadHistoryOrders();
    }
  }

  function closeSideDrawer() {
    const backdrop = document.getElementById('drawer-backdrop');
    const drawer = document.getElementById('side-drawer');
    if (backdrop && drawer) {
      drawer.classList.add('translate-x-full');
      setTimeout(() => backdrop.classList.add('hidden'), 300);
    }
  }

  // -------------------------------------------------------------
  // 10. 接單紀錄載入（分頁：進行中 [即時+預約] / 已完結，時間由近到遠，可點擊展開看動作）
  // -------------------------------------------------------------
  let historyOrdersCache = [];
  let historyActiveTab = 'active'; // 'active' | 'completed'
  const expandedHistoryOrderIds = new Set();

  function parseOrderTimeMs(o) {
    if (!o) return 0;
    if (o.scheduled_time) {
      const t = new Date(o.scheduled_time).getTime();
      if (!isNaN(t)) return t;
    }
    if (o.scheduled_time_text) {
      const m = String(o.scheduled_time_text).match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})\s+(\d{1,2}):(\d{2})/);
      if (m) {
        const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
        if (!isNaN(dt.getTime())) return dt.getTime();
      }
    }
    if (o.note) {
      const m = String(o.note).match(/預約時間:\s*(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})\s+(\d{1,2}):(\d{2})/);
      if (m) {
        const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
        if (!isNaN(dt.getTime())) return dt.getTime();
      }
    }
    const created = o.created_at ? new Date(o.created_at).getTime() : 0;
    return isNaN(created) ? 0 : created;
  }

  function isOrderReservationItem(o) {
    if (!o) return false;
    if (o.is_reservation === true) return true;
    if (o.scheduled_time) return true;
    if (o.scheduled_time_text) return true;
    if (o.note && /預約時間:|機場預約|預約單/.test(o.note)) return true;
    return false;
  }

  function getOrderEffectiveStage(o) {
    if (!o) return 'accepted';
    const localStage = localStorage.getItem(`active_trip_stage_${o.id}`);
    if (localStage && o.status === 'accepted') return localStage;
    if (o.status === 'accepted' && (o.is_arrived || (o.note && o.note.includes('[DRIVER_ARRIVED]')))) {
      return 'arrived';
    }
    return o.status || 'done';
  }

  function getHistoryStatusBadge(stage) {
    switch (stage) {
      case 'accepted':
        return { text: '已接單', cls: 'bg-[#C7FF2E] text-[#0F0F0F]' };
      case 'arrived':
        return { text: '已到點', cls: 'bg-amber-400 text-[#0F0F0F]' };
      case 'picked_up':
        return { text: '載客中', cls: 'bg-emerald-500 text-white' };
      case 'done':
        return { text: '已完成', cls: 'bg-[#26262F] text-[#C7FF2E] border border-[#C7FF2E]/35' };
      case 'cancelled':
        return { text: '已取消', cls: 'bg-rose-500/20 text-rose-300 border border-rose-500/40' };
      case 'no_driver':
        return { text: '無司機', cls: 'bg-neutral-700 text-neutral-300' };
      default:
        return { text: stage || '已完成', cls: 'bg-[#26262F] text-neutral-200' };
    }
  }

  function formatShortDateTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi}`;
  }

  function updateHistoryTabButtons(activeCount, completedCount) {
    const tabActive = document.getElementById('history-tab-active');
    const tabCompleted = document.getElementById('history-tab-completed');
    const activeCountEl = document.getElementById('history-active-count');
    const completedCountEl = document.getElementById('history-completed-count');

    if (activeCountEl) activeCountEl.textContent = String(activeCount);
    if (completedCountEl) completedCountEl.textContent = String(completedCount);

    if (tabActive && tabCompleted) {
      if (historyActiveTab === 'active') {
        tabActive.className = 'py-2.5 px-3 rounded-xl bg-[#C7FF2E] text-[#0F0F0F] text-base font-black transition flex items-center justify-center gap-2 cursor-pointer';
        if (activeCountEl) activeCountEl.className = 'px-2 py-0.5 rounded-full bg-[#0F0F0F]/15 text-[#0F0F0F] text-xs font-black';
        tabCompleted.className = 'py-2.5 px-3 rounded-xl bg-transparent text-neutral-300 hover:text-white text-base font-bold transition flex items-center justify-center gap-2 cursor-pointer';
        if (completedCountEl) completedCountEl.className = 'px-2 py-0.5 rounded-full bg-[#24242C] text-neutral-300 text-xs font-black';
      } else {
        tabCompleted.className = 'py-2.5 px-3 rounded-xl bg-[#C7FF2E] text-[#0F0F0F] text-base font-black transition flex items-center justify-center gap-2 cursor-pointer';
        if (completedCountEl) completedCountEl.className = 'px-2 py-0.5 rounded-full bg-[#0F0F0F]/15 text-[#0F0F0F] text-xs font-black';
        tabActive.className = 'py-2.5 px-3 rounded-xl bg-transparent text-neutral-300 hover:text-white text-base font-bold transition flex items-center justify-center gap-2 cursor-pointer';
        if (activeCountEl) activeCountEl.className = 'px-2 py-0.5 rounded-full bg-[#24242C] text-neutral-300 text-xs font-black';
      }
    }
  }

  async function runHistoryOrderTripAction(orderId, action) {
    const targetOrder = historyOrdersCache.find((o) => o.id === orderId);
    if (!targetOrder) return;

    if (action === 'completed' && (!targetOrder.fare || Number(targetOrder.fare) <= 0 || isDropoffMissing(targetOrder.dropoff_address))) {
      window.location.href = `/driver/adjust-fare?orderId=${encodeURIComponent(targetOrder.id)}`;
      return;
    }

    if (action === 'no_show') {
      if (!confirm('確定回報「客人未出現」並取消本趟訂單嗎？\n取消後系統將自動為您補償 +1 點【補單點數】！')) {
        return;
      }
    }

    const driverId = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id') || 'driver_guest';
    try {
      const res = await fetch('/api/driver/trip-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: targetOrder.id, driverId, action }),
      });
      const result = await res.json();
      if (!res.ok) {
        alert(`動作失敗: ${result.error || '伺服器錯誤'}`);
        return;
      }
      alert(result.message || '操作成功！');
      triggerHaptic('success');

      if (action === 'arrived') {
        localStorage.setItem(`active_trip_stage_${targetOrder.id}`, 'arrived');
      } else if (action === 'picked_up') {
        localStorage.removeItem(`active_trip_stage_${targetOrder.id}`);
        if (isDropoffMissing(targetOrder.dropoff_address)) {
          activeTrip = { ...targetOrder, status: 'picked_up' };
          tripStage = 'picked_up';
          openDropoffInputModal((newDropoff) => {
            targetOrder.dropoff_address = newDropoff;
            if (activeTrip && activeTrip.id === targetOrder.id) {
              activeTrip.dropoff_address = newDropoff;
              renderActiveTripCard(activeTrip);
              renderActiveTripUi(activeTrip);
            }
            renderHistoryOrdersView();
          });
        }
      } else if (action === 'completed' || action === 'no_show') {
        localStorage.removeItem(`active_trip_stage_${targetOrder.id}`);
        expandedHistoryOrderIds.delete(targetOrder.id);
      }

      await Promise.all([loadHistoryOrders(), fetchActiveTrip(), fetchNearbyOrders()]);
    } catch (e) {
      alert(`網路異常: ${e.message}`);
    }
  }

  function openNavFromHistoryOrder(orderId) {
    const targetOrder = historyOrdersCache.find((o) => o.id === orderId);
    if (!targetOrder) return;
    const stage = getOrderEffectiveStage(targetOrder);
    activeTrip = { ...targetOrder, status: stage };
    tripStage = stage;
    handleFullScreenNav();
  }

  function renderHistoryOrdersView() {
    const listEl = document.getElementById('history-orders-list');
    const drawerListEl = document.getElementById('drawer-history-orders-list');
    if (!listEl && !drawerListEl) return;

    const nowMs = Date.now();
    const activeOrders = historyOrdersCache
      .filter((o) => ['accepted', 'arrived', 'picked_up'].includes(getOrderEffectiveStage(o)))
      .sort((a, b) => {
        const aIsRes = isOrderReservationItem(a);
        const bIsRes = isOrderReservationItem(b);
        // 進行中依時間由近到遠：即時單為當下最急迫（排最前），預約單依出發時間由近到遠
        const aKey = aIsRes ? parseOrderTimeMs(a) : Math.min(parseOrderTimeMs(a) || nowMs, nowMs);
        const bKey = bIsRes ? parseOrderTimeMs(b) : Math.min(parseOrderTimeMs(b) || nowMs, nowMs);
        return Math.abs(aKey - nowMs) - Math.abs(bKey - nowMs);
      });

    const completedOrders = historyOrdersCache
      .filter((o) => !['accepted', 'arrived', 'picked_up'].includes(getOrderEffectiveStage(o)))
      .sort((a, b) => {
        const ta = new Date(a.completed_at || a.cancelled_at || a.created_at || 0).getTime();
        const tb = new Date(b.completed_at || b.cancelled_at || b.created_at || 0).getTime();
        return tb - ta; // 由近到遠（最新完成的在最上面）
      });

    updateHistoryTabButtons(activeOrders.length, completedOrders.length);

    const visibleOrders = historyActiveTab === 'active' ? activeOrders : completedOrders;

    if (visibleOrders.length === 0) {
      const emptyMsg = historyActiveTab === 'active'
        ? '目前沒有進行中的即時單或預約單'
        : '尚無已完結的接單紀錄';
      const emptyHtml = `<p class="text-neutral-400 text-center py-10 text-base font-bold">${emptyMsg}</p>`;
      if (listEl) listEl.innerHTML = emptyHtml;
      if (drawerListEl) drawerListEl.innerHTML = emptyHtml;
      return;
    }

    const htmlContent = visibleOrders.map((o) => {
      const stage = getOrderEffectiveStage(o);
      const isActiveItem = ['accepted', 'arrived', 'picked_up'].includes(stage);
      const isRes = isOrderReservationItem(o);
      const isAirport = o.service_type === 'airport' || Boolean(o.note && o.note.includes('機場'));
      const badge = getHistoryStatusBadge(stage);
      const timeMs = parseOrderTimeMs(o);
      const timeLabel = isRes
        ? (o.scheduled_time_text ? String(o.scheduled_time_text).replace(/^\d{4}\//, '') : formatShortDateTime(timeMs))
        : formatShortDateTime(o.created_at ? new Date(o.created_at).getTime() : timeMs);
      const typeLabel = isAirport ? '✈️ 機場預約' : (isRes ? '📅 預約單' : '⚡ 即時單');
      const typeCls = isAirport
        ? 'bg-sky-500/15 text-sky-300 border-sky-400/35'
        : (isRes ? 'bg-amber-500/15 text-amber-300 border-amber-400/35' : 'bg-[#C7FF2E]/12 text-[#C7FF2E] border-[#C7FF2E]/35');
      const fareStr = o.fare && Number(o.fare) > 0 ? `$${o.fare} 元` : '跳錶計費';
      const cleanNote = cleanOrderNoteForDisplay(o.note);
      const isExpanded = expandedHistoryOrderIds.has(o.id);

      let mainActionBtnHtml = '';
      if (stage === 'accepted') {
        mainActionBtnHtml = `
          <button type="button" data-hist-action="arrived" data-order-id="${escapeHtml(o.id)}"
            class="w-full py-3 px-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white text-base font-black transition flex items-center justify-center gap-1.5 cursor-pointer">
            <span>📍</span><span>我已抵達上車點</span>
          </button>`;
      } else if (stage === 'arrived') {
        mainActionBtnHtml = `
          <button type="button" data-hist-action="picked_up" data-order-id="${escapeHtml(o.id)}"
            class="w-full py-3 px-3 rounded-2xl bg-amber-400 hover:bg-amber-300 active:scale-95 text-[#0F0F0F] text-base font-black transition flex items-center justify-center gap-1.5 cursor-pointer">
            <span>👥</span><span>乘客已上車</span>
          </button>`;
      } else if (stage === 'picked_up') {
        mainActionBtnHtml = `
          <button type="button" data-hist-action="completed" data-order-id="${escapeHtml(o.id)}"
            class="w-full py-3 px-3 rounded-2xl bg-[#C7FF2E] hover:bg-[#B8F020] active:scale-95 text-[#0F0F0F] text-base font-black transition flex items-center justify-center gap-1.5 cursor-pointer">
            <span>✅</span><span>到達目的地（結單）</span>
          </button>`;
      }

      return `
        <div class="rounded-2xl bg-[#141418] border ${isExpanded ? 'border-[#C7FF2E]/55' : 'border-[#26262D]'} shadow-md overflow-hidden transition">
          <div role="button" tabindex="0" data-hist-toggle="${escapeHtml(o.id)}" class="p-4 space-y-2.5 cursor-pointer select-none active:bg-[#1A1A22] transition">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0 flex-wrap">
                <span class="px-2.5 py-0.5 rounded-full border text-xs font-black ${typeCls}">${typeLabel}</span>
                <span class="text-sm font-black text-white">${escapeHtml(timeLabel || '')}</span>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="${badge.cls} font-black px-2.5 py-0.5 rounded-full text-xs">${badge.text}</span>
                <svg class="w-4 h-4 text-neutral-400 transition-transform duration-200 ${isExpanded ? 'rotate-180 text-[#C7FF2E]' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7"/>
                </svg>
              </div>
            </div>

            <div class="space-y-2">
              <div class="flex items-start gap-2.5">
                <span class="w-6 h-6 rounded-full border-2 border-[#C7FF2E]/70 bg-[#C7FF2E]/10 text-[#C7FF2E] text-xs font-black inline-flex items-center justify-center shrink-0 mt-0.5">上</span>
                <p class="text-base font-black text-white leading-snug ${isExpanded ? 'break-words' : 'truncate'} flex-1 min-w-0">${escapeHtml(o.pickup_address || '未提供上車地點')}</p>
              </div>
              <div class="flex items-start gap-2.5">
                <span class="w-6 h-6 rounded-full border-2 border-neutral-500/70 bg-neutral-800/80 text-neutral-300 text-xs font-black inline-flex items-center justify-center shrink-0 mt-0.5">下</span>
                <p class="text-sm font-bold text-neutral-300 leading-snug ${isExpanded ? 'break-words' : 'truncate'} flex-1 min-w-0">${escapeHtml(o.dropoff_address || '未填（上車後告知）')}</p>
              </div>
            </div>

            <div class="flex items-center justify-between pt-2 border-t border-[#22222A]">
              <span class="text-xs font-bold text-neutral-400">${isActiveItem ? '點擊展開操作動作' : '點擊查看明細'}</span>
              <span class="text-base font-black text-[#C7FF2E]">${fareStr}</span>
            </div>
          </div>

          ${isExpanded ? `
            <div class="px-4 pb-4 pt-3 bg-[#101014] border-t border-[#24242D] space-y-3">
              ${cleanNote ? `
                <div class="rounded-xl bg-[#231e13] border border-amber-500/35 px-3 py-2 text-amber-300 text-sm font-bold">
                  備註：${escapeHtml(cleanNote)}
                </div>
              ` : ''}

              ${isActiveItem ? `
                <div class="space-y-2.5">
                  ${mainActionBtnHtml}
                  <div class="grid grid-cols-2 gap-2.5">
                    <button type="button" data-hist-nav="${escapeHtml(o.id)}"
                      class="w-full py-3 px-3 rounded-2xl bg-[#222228] hover:bg-[#2C2C36] active:scale-95 text-white text-sm font-black border border-[#363642] transition flex items-center justify-center gap-1.5 cursor-pointer">
                      <span>🗺️</span><span>全螢幕導航</span>
                    </button>
                    <button type="button" data-hist-chat="${escapeHtml(o.id)}"
                      class="w-full py-3 px-3 rounded-2xl bg-[#222228] hover:bg-[#2C2C36] active:scale-95 text-[#C7FF2E] text-sm font-black border border-[#C7FF2E]/40 transition flex items-center justify-center gap-1.5 cursor-pointer">
                      <span>💬</span><span>與乘客對話</span>
                    </button>
                  </div>
                  ${stage === 'arrived' ? `
                    <button type="button" data-hist-action="no_show" data-order-id="${escapeHtml(o.id)}"
                      class="w-full py-2.5 px-3 rounded-2xl bg-rose-950/60 hover:bg-rose-900/80 text-rose-200 border border-rose-500/40 text-sm font-black transition flex items-center justify-center gap-1.5 cursor-pointer">
                      <span>🚫</span><span>客人未出現（取消並補 1 點）</span>
                    </button>
                  ` : ''}
                  <button type="button" data-hist-cancel="${escapeHtml(o.id)}"
                    class="w-full py-2.5 px-3 rounded-2xl bg-rose-600/15 hover:bg-rose-600/30 active:scale-95 text-rose-300 border border-rose-500/45 text-sm font-black transition flex items-center justify-center gap-1.5 cursor-pointer">
                    <span>取消訂單</span>
                  </button>
                </div>
              ` : `
                <div class="text-xs text-neutral-400 space-y-1">
                  <p>建立時間：${o.created_at ? new Date(o.created_at).toLocaleString('zh-TW', { hour12: false }) : '--'}</p>
                  ${o.completed_at ? `<p>結單時間：${new Date(o.completed_at).toLocaleString('zh-TW', { hour12: false })}</p>` : ''}
                  <p>乘客人數：${o.passenger_count || 1} 人</p>
                </div>
              `}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');

    if (listEl) listEl.innerHTML = htmlContent;
    if (drawerListEl) drawerListEl.innerHTML = htmlContent;

    const bindContainerEvents = (root) => {
      if (!root) return;
      root.querySelectorAll('[data-hist-toggle]').forEach((el) => {
        el.addEventListener('click', () => {
          const id = el.getAttribute('data-hist-toggle');
          if (!id) return;
          if (expandedHistoryOrderIds.has(id)) {
            expandedHistoryOrderIds.delete(id);
          } else {
            expandedHistoryOrderIds.add(id);
          }
          renderHistoryOrdersView();
        });
      });
      root.querySelectorAll('[data-hist-action]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = btn.getAttribute('data-hist-action');
          const id = btn.getAttribute('data-order-id');
          if (act && id) runHistoryOrderTripAction(id, act);
        });
      });
      root.querySelectorAll('[data-hist-nav]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-hist-nav');
          if (id) openNavFromHistoryOrder(id);
        });
      });
      root.querySelectorAll('[data-hist-chat]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-hist-chat');
          const target = historyOrdersCache.find((o) => o.id === id);
          if (target) openPassengerChatForOrder(target);
        });
      });
      root.querySelectorAll('[data-hist-cancel]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-hist-cancel');
          const target = historyOrdersCache.find((o) => o.id === id);
          if (target) openDriverCancelOrderModal(target);
        });
      });
    };

    bindContainerEvents(listEl);
    bindContainerEvents(drawerListEl);
  }

  // 綁定「進行中 / 已完結」Tab 切換
  const histTabActiveBtn = document.getElementById('history-tab-active');
  const histTabCompletedBtn = document.getElementById('history-tab-completed');
  if (histTabActiveBtn) {
    histTabActiveBtn.addEventListener('click', () => {
      historyActiveTab = 'active';
      renderHistoryOrdersView();
    });
  }
  if (histTabCompletedBtn) {
    histTabCompletedBtn.addEventListener('click', () => {
      historyActiveTab = 'completed';
      renderHistoryOrdersView();
    });
  }

  async function loadHistoryOrders() {
    const listEl = document.getElementById('history-orders-list');
    const drawerListEl = document.getElementById('drawer-history-orders-list');
    const dashOrdersEl = document.getElementById('dash-total-orders');
    const badgeOrdersEl = document.getElementById('history-total-badge');
    const drawerBadgeOrdersEl = document.getElementById('drawer-history-total-badge');
    const profRides = document.getElementById('prof-stat-rides');
    const profDist = document.getElementById('prof-stat-distance');
    const profEarnings = document.getElementById('prof-stat-earnings');
    const profBar = document.getElementById('prof-progress-bar');
    const profProgText = document.getElementById('prof-progress-text');

    if (!listEl && !drawerListEl) return;
    const driverIdentifier = currentDriver.userId || currentDriver.plateNumber || localStorage.getItem('flow_taxi_driver_id');
    if (!driverIdentifier || driverIdentifier === 'driver_guest') {
      const emptyHtml = '<p class="text-neutral-400 text-center py-6 text-base font-bold">請先登入以查看接單紀錄</p>';
      if (listEl) listEl.innerHTML = emptyHtml;
      if (drawerListEl) drawerListEl.innerHTML = emptyHtml;
      return;
    }

    if (historyOrdersCache.length === 0) {
      const loadingHtml = '<p class="text-neutral-400 text-center py-6">載入接單紀錄中...</p>';
      if (listEl) listEl.innerHTML = loadingHtml;
      if (drawerListEl) drawerListEl.innerHTML = loadingHtml;
    }

    try {
      const res = await fetch(`/api/driver/${encodeURIComponent(driverIdentifier)}/history-orders`);
      if (!res.ok) throw new Error('查詢失敗');
      const data = await res.json();
      const orders = data.orders || [];
      historyOrdersCache = orders;

      // 更新 Dashboard 與歷史清單數量徽章
      if (dashOrdersEl) dashOrdersEl.textContent = `${orders.length} 單`;
      if (badgeOrdersEl) badgeOrdersEl.textContent = String(orders.length);
      if (drawerBadgeOrdersEl) drawerBadgeOrdersEl.textContent = `${orders.length} 筆`;

      if (orders.length > 0) {
        if (profRides) profRides.textContent = String(orders.length);
        const totalFare = orders.reduce((sum, o) => sum + (Number(o.fare) || 0), 0);
        if (profEarnings) profEarnings.textContent = totalFare > 0 ? `$${totalFare.toLocaleString()}` : '$1,850';
        const estKm = Math.round(orders.length * 4.2);
        if (profDist) profDist.textContent = `${estKm} km`;
        const pct = Math.min(Math.round((orders.length / 15) * 100), 100);
        if (profBar) profBar.style.width = `${pct}%`;
        if (profProgText) profProgText.textContent = `今日目標進度 · ${pct}%`;
      }

      renderHistoryOrdersView();
    } catch (e) {
      const errHtml = '<p class="text-rose-400 text-center py-6">無法取得接單紀錄</p>';
      if (listEl) listEl.innerHTML = errHtml;
      if (drawerListEl) drawerListEl.innerHTML = errHtml;
    }
  }

  // -------------------------------------------------------------
  // 10.5 常客管理 (固定上下車地點、固定金額、固定路線)
  // -------------------------------------------------------------
  let regularCustomersCache = [];

  async function loadRegularCustomers() {
    const listEl = document.getElementById('regular-customers-list');
    const countBadge = document.getElementById('reg-cust-count-badge');
    if (!listEl) return;

    listEl.innerHTML = '<p class="text-slate-400 text-center py-6">載入常客清單中...</p>';
    try {
      const res = await fetch('/api/admin/regular-customers');
      if (!res.ok) throw new Error('讀取失敗');
      const data = await res.json();
      regularCustomersCache = data.customers || [];

      if (countBadge) countBadge.textContent = `${regularCustomersCache.length} 筆`;

      if (regularCustomersCache.length === 0) {
        listEl.innerHTML = '<p class="text-slate-400 text-center py-6">尚未新增常客設定，請於上方表單新增</p>';
        return;
      }

      listEl.innerHTML = regularCustomersCache
        .map((c) => {
          const routeLabel = c.fixed_route ? `🛣️ 指定路線：${escapeHtml(c.fixed_route)}` : '🛣️ 指定路線：依導航最佳路線';
          const lineIdLabel = c.customer_id ? `<span class="font-mono text-[10px] text-slate-400">(${escapeHtml(c.customer_id)})</span>` : '';
          return `
            <div class="p-3.5 bg-[#16161A] rounded-2xl border border-[#2A2A32] shadow-sm space-y-2">
              <div class="flex items-center justify-between">
                <div class="font-extrabold text-[#F3F4F6] flex items-center gap-1">
                  <span>👤 ${escapeHtml(c.customer_name)}</span>
                  ${lineIdLabel}
                </div>
                <span class="px-2.5 py-0.5 rounded-lg bg-[#C7FF2E]/15 border border-[#C7FF2E]/35 text-[#C7FF2E] font-black text-xs">$${c.fixed_fare}</span>
              </div>
              <p class="text-xs font-bold text-[#E4E4E7]">上車：${escapeHtml(c.pickup_address)}</p>
              <p class="text-xs font-bold text-[#A1A1AA]">下車：${escapeHtml(c.dropoff_address)}</p>
              <p class="text-[11px] font-bold text-indigo-300">${routeLabel}</p>
              <div class="flex justify-end gap-2 pt-2 border-t border-[#24242C]">
                <button type="button" data-edit-reg="${escapeHtml(c.id)}" class="btn-edit-reg-item px-2.5 py-1 rounded-lg bg-[#24242C] hover:bg-[#2E2E38] text-[#E4E4E7] font-bold text-[11px]">✏️ 編輯</button>
                <button type="button" data-del-reg="${escapeHtml(c.id)}" class="btn-del-reg-item px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-rose-300 font-bold text-[11px]">🗑️ 刪除</button>
              </div>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('.btn-edit-reg-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-edit-reg');
          const found = regularCustomersCache.find((x) => x.id === id);
          if (!found) return;
          document.getElementById('reg-cust-edit-id').value = found.id;
          document.getElementById('reg-cust-name').value = found.customer_name || '';
          document.getElementById('reg-cust-line-id').value = found.customer_id || '';
          document.getElementById('reg-cust-pickup').value = found.pickup_address || '';
          document.getElementById('reg-cust-dropoff').value = found.dropoff_address || '';
          document.getElementById('reg-cust-fare').value = found.fixed_fare || '';
          document.getElementById('reg-cust-route').value = found.fixed_route || '';
          const saveBtn = document.getElementById('btn-save-reg-cust');
          if (saveBtn) saveBtn.textContent = '💾 儲存常客修改';
          document.getElementById('btn-cancel-edit-reg-cust')?.classList.remove('hidden');
        });
      });

      listEl.querySelectorAll('.btn-del-reg-item').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-del-reg');
          if (!id || !confirm('確定要刪除此筆常客設定嗎？')) return;
          await fetch(`/api/admin/regular-customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          loadRegularCustomers();
        });
      });
    } catch (err) {
      listEl.innerHTML = '<p class="text-rose-500 text-center py-6">無法載入常客清單</p>';
    }
  }

  function resetRegularCustomerForm() {
    const editId = document.getElementById('reg-cust-edit-id');
    if (editId) editId.value = '';
    const form = document.getElementById('regular-customer-form');
    if (form) form.reset();
    const saveBtn = document.getElementById('btn-save-reg-cust');
    if (saveBtn) saveBtn.textContent = '➕ 新增常客設定';
    document.getElementById('btn-cancel-edit-reg-cust')?.classList.add('hidden');
  }

  // -------------------------------------------------------------
  // 11. 監聽與綁定事件
  // -------------------------------------------------------------
  function setupDomListeners() {
    // 司機在線上 / 已下線切換按鈕
    function toggleDriverOnlineStatus() {
      isDriverOnline = !isDriverOnline;
      localStorage.setItem('flow_taxi_driver_online', isDriverOnline ? 'true' : 'false');
      triggerHaptic(isDriverOnline ? 'success' : 'medium');
      updateDriverUi();
      if (isDriverOnline) {
        fetchNearbyOrders();
      } else {
        renderOrdersList([]);
      }
    }

    document.getElementById('btn-toggle-online-status')?.addEventListener('click', toggleDriverOnlineStatus);
    document.getElementById('btn-orders-go-online')?.addEventListener('click', toggleDriverOnlineStatus);

    // -----------------------------------------------------------
    // 合併 Header 細項平滑推開展開 / 收合控制
    // -----------------------------------------------------------
    const headerDetailsEl = document.getElementById('header-driver-details');
    const headerChevronEl = document.getElementById('header-expand-chevron');
    const btnToggleHeaderDetails = document.getElementById('btn-toggle-header-details');
    const btnHeaderNameToggle = document.getElementById('btn-header-name-toggle');

    function toggleHeaderDetails() {
      if (!headerDetailsEl) return;
      const isOpen = headerDetailsEl.classList.toggle('is-open');
      if (headerChevronEl) {
        headerChevronEl.classList.toggle('rotate-180', isOpen);
      }
      if (btnToggleHeaderDetails) {
        btnToggleHeaderDetails.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        btnToggleHeaderDetails.setAttribute('title', isOpen ? '收合詳細資訊' : '展開詳細資訊');
      }
      triggerHaptic('light');
    }

    btnToggleHeaderDetails?.addEventListener('click', toggleHeaderDetails);
    btnHeaderNameToggle?.addEventListener('click', toggleHeaderDetails);

    // -----------------------------------------------------------
    // 訂單篩選 Modal 控制 (距離與單類型收成單一按鈕)
    // -----------------------------------------------------------
    let tempOrderFilter = currentOrderFilter;
    let tempDistanceFilter = currentDistanceFilter;

    function updateFilterSummaryUi() {
      const summaryEl = document.getElementById('filter-btn-summary');
      if (!summaryEl) return;
      const typeMap = {
        all: '全部',
        instant: '⚡即時',
        scheduled: '📅預約',
        airport: '✈️機場',
      };
      const distMap = {
        all: '距離不限',
        '5': '5km內',
        '15': '15km內',
        '30': '30km內',
        '50': '50km內',
      };
      const typeTxt = typeMap[currentOrderFilter] || '全部';
      const distTxt = distMap[currentDistanceFilter] || '距離不限';
      summaryEl.textContent = `${typeTxt} · ${distTxt}`;
    }

    const filterModal = document.getElementById('order-filter-modal');
    const btnOpenFilterModal = document.getElementById('btn-open-order-filter-modal');
    const btnCloseFilterModal = document.getElementById('btn-close-filter-modal');
    const btnResetFilters = document.getElementById('btn-reset-filters');
    const btnApplyFilters = document.getElementById('btn-apply-filters');

    function refreshModalFilterButtons() {
      document.querySelectorAll('.modal-filter-type-opt').forEach((btn) => {
        const t = btn.getAttribute('data-type');
        if (t === tempOrderFilter) {
          btn.className = 'modal-filter-type-opt py-3.5 px-2.5 rounded-2xl border border-[#C7FF2E] text-base font-black transition btn-spring text-center bg-[#C7FF2E]/15 text-[#C7FF2E] shadow-sm';
        } else {
          btn.className = 'modal-filter-type-opt py-3.5 px-2.5 rounded-2xl border border-[#2B2B32] text-base font-bold transition btn-spring text-center bg-[#1A1A1E] text-neutral-200 hover:text-white';
        }
      });

      document.querySelectorAll('.modal-filter-dist-opt').forEach((btn) => {
        const d = btn.getAttribute('data-dist');
        const isColSpan = d === 'all' ? 'col-span-2 ' : '';
        if (d === tempDistanceFilter) {
          btn.className = `modal-filter-dist-opt ${isColSpan}py-3.5 px-3 rounded-2xl border border-[#C7FF2E] text-base font-black transition btn-spring text-center bg-[#C7FF2E]/15 text-[#C7FF2E] shadow-sm`;
        } else {
          btn.className = `modal-filter-dist-opt ${isColSpan}py-3.5 px-3 rounded-2xl border border-[#2B2B32] text-base font-bold transition btn-spring text-center bg-[#1A1A1E] text-neutral-200 hover:text-white`;
        }
      });
    }

    btnOpenFilterModal?.addEventListener('click', () => {
      triggerHaptic('light');
      tempOrderFilter = currentOrderFilter;
      tempDistanceFilter = currentDistanceFilter;
      refreshModalFilterButtons();
      filterModal?.classList.remove('hidden');
    });

    btnCloseFilterModal?.addEventListener('click', () => {
      filterModal?.classList.add('hidden');
      renderOrdersList(nearbyOrders);
    });

    filterModal?.addEventListener('click', (e) => {
      if (e.target === filterModal) {
        filterModal.classList.add('hidden');
        renderOrdersList(nearbyOrders);
      }
    });

    document.querySelectorAll('.modal-filter-type-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        triggerHaptic('light');
        tempOrderFilter = btn.getAttribute('data-type') || 'all';
        refreshModalFilterButtons();
      });
    });

    document.querySelectorAll('.modal-filter-dist-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        triggerHaptic('light');
        tempDistanceFilter = btn.getAttribute('data-dist') || 'all';
        refreshModalFilterButtons();
      });
    });

    btnResetFilters?.addEventListener('click', () => {
      triggerHaptic('light');
      tempOrderFilter = 'all';
      tempDistanceFilter = 'all';
      refreshModalFilterButtons();
    });

    btnApplyFilters?.addEventListener('click', () => {
      triggerHaptic('medium');
      currentOrderFilter = tempOrderFilter;
      currentDistanceFilter = tempDistanceFilter;
      updateFilterSummaryUi();
      filterModal?.classList.add('hidden');
      renderOrdersList(nearbyOrders);
    });

    // 初始化篩選按鈕摘要
    updateFilterSummaryUi();

    // -----------------------------------------------------------
    // 訂單排序 Modal 與 住家位置設定 Modal 控制
    // -----------------------------------------------------------
    const sortModal = document.getElementById('order-sort-modal');
    const btnOpenSortModal = document.getElementById('btn-open-order-sort-modal');
    const btnCloseSortModal = document.getElementById('btn-close-sort-modal');
    const sortSummaryEl = document.getElementById('sort-btn-summary');
    const btnSortEditHome = document.getElementById('btn-sort-edit-home');

    const homeModal = document.getElementById('home-location-modal');
    const btnCloseHomeModal = document.getElementById('btn-close-home-modal');
    const homeForm = document.getElementById('home-location-form');
    const inputHomeAddr = document.getElementById('input-home-address');
    const homeStatusEl = document.getElementById('home-location-status');
    const btnUseGpsHome = document.getElementById('btn-home-use-current-gps');
    const btnClearHome = document.getElementById('btn-clear-home-location');
    const btnSaveHome = document.getElementById('btn-save-home-location');

    let pendingApplyHomeSort = false;

    function updateSortUi() {
      const labelMap = {
        latest: '排序：最新',
        distance: '排序：離我最近',
        price: '排序：價格最高',
        home: '排序：離家近',
      };
      if (sortSummaryEl) sortSummaryEl.textContent = labelMap[currentOrderSort] || '排序：最新';

      document.querySelectorAll('.modal-sort-opt').forEach((btn) => {
        const s = btn.getAttribute('data-sort');
        const checkEl = btn.querySelector('.sort-check-icon');
        if (s === currentOrderSort) {
          btn.className = 'modal-sort-opt w-full p-4 rounded-2xl border border-[#C7FF2E] bg-[#C7FF2E]/15 text-[#C7FF2E] text-left transition btn-spring flex items-center justify-between gap-2 shadow-sm';
          if (checkEl) checkEl.textContent = '✓';
        } else {
          btn.className = 'modal-sort-opt w-full p-4 rounded-2xl border border-[#2B2B32] bg-[#1A1A1E] text-white hover:border-[#3A3A44] text-left transition btn-spring flex items-center justify-between gap-2';
          if (checkEl) checkEl.textContent = '';
        }
      });
      updateHomeLocationDisplays();
    }

    function openHomeLocationModal(applyHomeSortAfterSave = false) {
      pendingApplyHomeSort = applyHomeSortAfterSave;
      if (inputHomeAddr) {
        inputHomeAddr.value = driverHomeLocation?.address || '';
      }
      if (homeStatusEl) {
        homeStatusEl.classList.add('hidden');
        homeStatusEl.textContent = '';
      }
      homeModal?.classList.remove('hidden');
      setTimeout(() => inputHomeAddr?.focus(), 120);
    }

    function showHomeStatus(msg, isError = false) {
      if (!homeStatusEl) return;
      homeStatusEl.textContent = msg;
      homeStatusEl.className = `text-xs font-bold text-center py-1 ${isError ? 'text-rose-400' : 'text-[#C7FF2E]'}`;
      homeStatusEl.classList.remove('hidden');
    }

    btnOpenSortModal?.addEventListener('click', () => {
      triggerHaptic('light');
      updateSortUi();
      sortModal?.classList.remove('hidden');
    });

    btnCloseSortModal?.addEventListener('click', () => {
      sortModal?.classList.add('hidden');
      renderOrdersList(nearbyOrders);
    });

    sortModal?.addEventListener('click', (e) => {
      if (e.target === sortModal) {
        sortModal.classList.add('hidden');
        renderOrdersList(nearbyOrders);
      }
    });

    document.querySelectorAll('.modal-sort-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.getAttribute('data-sort') || 'latest';
        triggerHaptic('medium');
        if (chosen === 'home' && !driverHomeLocation) {
          sortModal?.classList.add('hidden');
          openHomeLocationModal(true);
          return;
        }
        currentOrderSort = chosen;
        localStorage.setItem('flow_taxi_driver_order_sort', currentOrderSort);
        updateSortUi();
        sortModal?.classList.add('hidden');
        renderOrdersList(nearbyOrders);
      });
    });

    btnSortEditHome?.addEventListener('click', () => {
      triggerHaptic('light');
      sortModal?.classList.add('hidden');
      openHomeLocationModal(true);
    });

    btnCloseHomeModal?.addEventListener('click', () => {
      homeModal?.classList.add('hidden');
    });

    homeModal?.addEventListener('click', (e) => {
      if (e.target === homeModal) homeModal.classList.add('hidden');
    });

    document.querySelectorAll('.quick-home-area').forEach((chip) => {
      chip.addEventListener('click', () => {
        triggerHaptic('light');
        const area = chip.getAttribute('data-area') || '';
        if (inputHomeAddr) {
          inputHomeAddr.value = area;
          inputHomeAddr.focus();
        }
      });
    });

    btnUseGpsHome?.addEventListener('click', () => {
      triggerHaptic('light');
      if (!currentGps || isNaN(Number(currentGps.lat)) || isNaN(Number(currentGps.lng))) {
        showHomeStatus('尚未取得目前 GPS 座標，請直接輸入地址或區域', true);
        return;
      }
      driverHomeLocation = {
        address: currentGps.hasRealGps ? '目前 GPS 位置' : '台北車站周邊 (預設)',
        lat: Number(currentGps.lat),
        lng: Number(currentGps.lng),
      };
      localStorage.setItem('flow_taxi_driver_home_location', JSON.stringify(driverHomeLocation));
      if (pendingApplyHomeSort) {
        currentOrderSort = 'home';
        localStorage.setItem('flow_taxi_driver_order_sort', 'home');
        pendingApplyHomeSort = false;
      }
      updateSortUi();
      renderOrdersList(nearbyOrders);
      showHomeStatus('✅ 已將目前 GPS 位置設為住家！');
      setTimeout(() => homeModal?.classList.add('hidden'), 600);
    });

    btnClearHome?.addEventListener('click', () => {
      triggerHaptic('light');
      driverHomeLocation = null;
      localStorage.removeItem('flow_taxi_driver_home_location');
      if (currentOrderSort === 'home') {
        currentOrderSort = 'latest';
        localStorage.setItem('flow_taxi_driver_order_sort', 'latest');
      }
      if (inputHomeAddr) inputHomeAddr.value = '';
      updateSortUi();
      renderOrdersList(nearbyOrders);
      homeModal?.classList.add('hidden');
    });

    homeForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const addr = (inputHomeAddr?.value || '').trim();
      if (!addr) {
        showHomeStatus('請輸入家裡的區域、地址或地標', true);
        return;
      }
      if (btnSaveHome) {
        btnSaveHome.disabled = true;
        btnSaveHome.textContent = '定位解析中...';
      }
      showHomeStatus('正在解析住家位置座標...');
      try {
        const res = await fetch(`/api/geocode?address=${encodeURIComponent(addr)}`);
        const data = await res.json();
        if (!res.ok || data.lat == null || data.lng == null) {
          throw new Error(data.error || '無法辨識該地點，請輸入更完整的區域名稱或地址');
        }
        driverHomeLocation = {
          address: addr,
          lat: Number(data.lat),
          lng: Number(data.lng),
        };
        localStorage.setItem('flow_taxi_driver_home_location', JSON.stringify(driverHomeLocation));
        if (pendingApplyHomeSort) {
          currentOrderSort = 'home';
          localStorage.setItem('flow_taxi_driver_order_sort', 'home');
          pendingApplyHomeSort = false;
        }
        triggerHaptic('success');
        updateSortUi();
        renderOrdersList(nearbyOrders);
        showHomeStatus(`✅ 已儲存住家位置：${addr}`);
        setTimeout(() => homeModal?.classList.add('hidden'), 650);
      } catch (err) {
        showHomeStatus(`⚠️ ${err.message || '定位失敗，請再試一次'}`, true);
      } finally {
        if (btnSaveHome) {
          btnSaveHome.disabled = false;
          btnSaveHome.textContent = '儲存住家位置';
        }
      }
    });

    // 初始化排序按鈕與住家資訊摘要
    updateSortUi();

    // 底部放大圓形導覽列 (100% 參照設計圖 4 個放大大圓鈕)
    document.getElementById('nav-btn-dashboard')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('dashboard');
    });
    document.getElementById('nav-btn-map')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('map');
    });
    document.getElementById('nav-btn-history')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('history');
    });
    document.getElementById('nav-btn-profile')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('profile');
    });
    document.getElementById('nav-btn-menu')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('profile');
    });

    // 頂部頭像點擊 -> 直通個人頁面 (亦保留側邊選單備用)
    document.getElementById('btn-open-drawer')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('profile');
    });
    document.getElementById('btn-close-drawer')?.addEventListener('click', () => {
      triggerHaptic('light');
      closeSideDrawer();
    });
    document.getElementById('drawer-backdrop')?.addEventListener('click', closeSideDrawer);

    // 個人頁面 (View Profile) 各設定項目跳轉與動作
    document.getElementById('btn-prof-home-location')?.addEventListener('click', () => {
      triggerHaptic('light');
      openHomeLocationModal(false);
    });
    document.getElementById('btn-prof-upgrade')?.addEventListener('click', () => {
      triggerHaptic('light');
      document.getElementById('driver-lookup-modal')?.classList.remove('hidden');
    });
    document.getElementById('btn-prof-switch-driver')?.addEventListener('click', () => {
      triggerHaptic('light');
      document.getElementById('driver-lookup-modal')?.classList.remove('hidden');
    });
    document.getElementById('btn-prof-edit-car')?.addEventListener('click', () => {
      triggerHaptic('light');
      openSideDrawer();
      tabProfileBtn?.click();
    });
    document.getElementById('btn-prof-regular-cust')?.addEventListener('click', () => {
      triggerHaptic('light');
      openSideDrawer();
      tabRegularCustBtn?.click();
    });
    document.getElementById('btn-prof-payment')?.addEventListener('click', () => {
      triggerHaptic('light');
      alert('💳 付款與費率說明：\n• 市區基本費：$50 元 (前 3 公里內 $120 元)\n• 續程跳錶：每公里 $20 元\n• 上山加乘：+$100 元\n• 系統支援現金結算與自動代算，司機可隨時手動微調實收金額。');
    });
    document.getElementById('btn-prof-safety')?.addEventListener('click', () => {
      triggerHaptic('light');
      alert('🛡️ 行程安全守護中心：\n• 行程全程 GPS 軌跡與時間戳記雲端存證\n• 司機與乘客 1:1 私聊雙向溝通已啟用\n• 嘔吐損毀自動列入備註（公版：加收3000元）\n• 若遇緊急事件請撥打 110 或聯繫車隊管理員。');
    });

    // 歷史紀錄頁重新整理
    document.getElementById('btn-refresh-history')?.addEventListener('click', () => {
      triggerHaptic('light');
      loadHistoryOrders();
    });

    // 切換地圖捷徑與導航按鈕
    document.getElementById('btn-toggle-map-shortcut')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('map');
    });
    document.getElementById('btn-map-show-list')?.addEventListener('click', () => {
      triggerHaptic('light');
      switchView('dashboard');
    });
    document.getElementById('btn-tracking-back')?.addEventListener('click', () => {
      triggerHaptic('light');
      const targetBack = (previousViewBeforeTracking && previousViewBeforeTracking !== 'tracking')
        ? previousViewBeforeTracking
        : 'dashboard';
      switchView(targetBack);
    });
    document.getElementById('btn-switch-to-tracking')?.addEventListener('click', () => {
      triggerHaptic('medium');
      handleFullScreenNav();
    });
    document.getElementById('btn-active-card-nav')?.addEventListener('click', () => {
      triggerHaptic('medium');
      handleFullScreenNav();
    });

    // Hero 掃描按鈕 (大圖示與頂部標題按鈕)
    document.getElementById('btn-hero-radar-refresh')?.addEventListener('click', () => {
      fetchNearbyOrders();
      alert('已重新掃描半徑 1.5km 內叫車訂單！');
    });
    document.getElementById('btn-hero-radar-refresh-mini')?.addEventListener('click', () => {
      fetchNearbyOrders();
    });

    // 地圖重置中心點按鈕（自動縮放涵蓋自己與最近一張單）
    document.getElementById('btn-recenter-map')?.addEventListener('click', () => {
      startGpsTracking();
      if (radarMap) {
        fitRadarMapToNearestOrder();
      }
    });

    // 任務大按鈕與置頂任務卡片回報按鈕
    document.getElementById('btn-trip-main-action')?.addEventListener('click', performTripAction);
    document.getElementById('btn-active-card-action')?.addEventListener('click', performTripAction);

    // 中控電話 Modal
    document.getElementById('btn-trip-call-dispatch')?.addEventListener('click', () => {
      document.getElementById('phone-modal')?.classList.remove('hidden');
    });
    document.getElementById('btn-cancel-phone-modal')?.addEventListener('click', () => {
      document.getElementById('phone-modal')?.classList.add('hidden');
    });

    // 司機身分登入 Modal
    const openLookupModal = () => {
      const modal = document.getElementById('driver-lookup-modal');
      const err = document.getElementById('lookup-modal-error');
      if (err) err.classList.add('hidden');
      if (modal) modal.classList.remove('hidden');
      const input = document.getElementById('input-lookup-query');
      if (input) {
        setTimeout(() => input.focus(), 150);
      }
    };

    document.getElementById('btn-quick-lookup-login')?.addEventListener('click', openLookupModal);
    document.getElementById('driver-card-plate')?.addEventListener('click', openLookupModal);
    document.getElementById('btn-drawer-switch-driver')?.addEventListener('click', () => {
      closeSideDrawer();
      openLookupModal();
    });
    document.getElementById('btn-cancel-lookup')?.addEventListener('click', () => {
      document.getElementById('driver-lookup-modal')?.classList.add('hidden');
    });
    document.getElementById('btn-confirm-lookup')?.addEventListener('click', () => {
      const q = document.getElementById('input-lookup-query')?.value;
      performDriverLookup(q);
    });
    document.getElementById('input-lookup-query')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        performDriverLookup(e.target.value);
      }
    });

    // 側邊 Drawer 分頁切換 (個人與車輛資料 / 歷史接單紀錄 / 常客)
    const tabProfileBtn = document.getElementById('tab-btn-profile');
    const tabHistoryBtn = document.getElementById('tab-btn-history');
    const tabRegCustomersBtn = document.getElementById('tab-btn-regular-customers');
    const tabProfileContent = document.getElementById('tab-content-profile');
    const tabHistoryContent = document.getElementById('tab-content-history');
    const tabRegCustomersContent = document.getElementById('tab-content-regular-customers');

    function setActiveDrawerTab(tab) {
      const inactiveCls = 'flex-1 py-3 border-b-2 border-transparent text-[#A1A1AA] hover:text-[#F3F4F6]';
      const activeCls = 'flex-1 py-3 border-b-2 border-[#C7FF2E] text-[#C7FF2E] font-extrabold';
      if (tabProfileBtn) tabProfileBtn.className = tab === 'profile' ? activeCls : inactiveCls;
      if (tabHistoryBtn) tabHistoryBtn.className = tab === 'history' ? activeCls : inactiveCls;
      if (tabRegCustomersBtn) tabRegCustomersBtn.className = tab === 'regular' ? activeCls : inactiveCls;

      tabProfileContent?.classList.toggle('hidden', tab !== 'profile');
      tabHistoryContent?.classList.toggle('hidden', tab !== 'history');
      tabRegCustomersContent?.classList.toggle('hidden', tab !== 'regular');
    }

    tabProfileBtn?.addEventListener('click', () => {
      setActiveDrawerTab('profile');
    });

    tabHistoryBtn?.addEventListener('click', () => {
      setActiveDrawerTab('history');
      loadHistoryOrders();
    });

    tabRegCustomersBtn?.addEventListener('click', () => {
      setActiveDrawerTab('regular');
      loadRegularCustomers();
    });

    document.getElementById('btn-cancel-edit-reg-cust')?.addEventListener('click', resetRegularCustomerForm);

    document.getElementById('regular-customer-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const editId = document.getElementById('reg-cust-edit-id')?.value?.trim();
      const customer_name = document.getElementById('reg-cust-name')?.value?.trim();
      const customer_id = document.getElementById('reg-cust-line-id')?.value?.trim();
      const pickup_address = document.getElementById('reg-cust-pickup')?.value?.trim();
      const dropoff_address = document.getElementById('reg-cust-dropoff')?.value?.trim();
      const fixed_fare = Number(document.getElementById('reg-cust-fare')?.value);
      const fixed_route = document.getElementById('reg-cust-route')?.value?.trim();
      const statusEl = document.getElementById('reg-cust-save-status');

      try {
        const res = await fetch('/api/admin/regular-customers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: editId || undefined,
            customer_name,
            customer_id: customer_id || null,
            pickup_address,
            dropoff_address,
            fixed_fare,
            fixed_route,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || '儲存常客設定失敗');
          return;
        }
        resetRegularCustomerForm();
        await loadRegularCustomers();
        if (statusEl) {
          statusEl.textContent = '✅ 常客固定路線與固定金額已儲存！';
          statusEl.classList.remove('hidden');
          setTimeout(() => statusEl.classList.add('hidden'), 3000);
        }
      } catch (err) {
        alert('儲存常客設定時發生網路錯誤');
      }
    });

    // 編輯車卡快捷入口 (首頁卡片直通抽屜注意事項區)
    document.getElementById('btn-edit-notes-card')?.addEventListener('click', () => {
      openSideDrawer();
      tabProfileBtn?.click();
      setTimeout(() => {
        const notesInput = document.getElementById('input-driver-notes');
        notesInput?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        notesInput?.focus();
      }, 350);
    });

    // 表單各輸入格與即時車卡預覽連動
    document.getElementById('input-display-name')?.addEventListener('input', (e) => {
      const prev = document.getElementById('preview-card-name');
      if (prev) prev.textContent = e.target.value.trim() || '未登入';
    });
    document.getElementById('input-plate-number')?.addEventListener('input', (e) => {
      const prev = document.getElementById('preview-card-plate');
      if (prev) prev.textContent = e.target.value.trim().toUpperCase() || 'TDC-8888';
    });
    document.getElementById('input-car-brand')?.addEventListener('input', (e) => {
      const prev = document.getElementById('preview-card-brand');
      if (prev) prev.textContent = e.target.value.trim() || 'TOYOTA';
    });
    document.getElementById('input-car-color')?.addEventListener('input', (e) => {
      const prev = document.getElementById('preview-card-color');
      if (prev) prev.textContent = e.target.value.trim() || '黑色';
    });
    document.getElementById('input-driver-notes')?.addEventListener('input', () => {
      updateNotesCountAndPreview();
    });

    // 快捷標籤點選追加
    document.querySelectorAll('.quick-note-tag').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.getAttribute('data-tag');
        if (tag) appendQuickNote(tag);
      });
    });

    // 清空注意事項
    document.getElementById('btn-clear-notes')?.addEventListener('click', () => {
      const notesInput = document.getElementById('input-driver-notes');
      if (notesInput) {
        notesInput.value = '';
        updateNotesCountAndPreview();
        notesInput.focus();
      }
    });

    // 司機資料更新表單
    document.getElementById('driver-profile-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const statusEl = document.getElementById('profile-save-status');

      currentDriver.displayName = document.getElementById('input-display-name')?.value || currentDriver.displayName;
      currentDriver.plateNumber = document.getElementById('input-plate-number')?.value || currentDriver.plateNumber;
      currentDriver.carBrand = document.getElementById('input-car-brand')?.value || currentDriver.carBrand;
      currentDriver.carColor = document.getElementById('input-car-color')?.value || currentDriver.carColor;
      currentDriver.phone = document.getElementById('input-driver-phone')?.value || currentDriver.phone;
      currentDriver.notes = document.getElementById('input-driver-notes')?.value || currentDriver.notes;

      try {
        const res = await fetch('/api/driver/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: currentDriver.userId,
            displayName: currentDriver.displayName,
            plateNumber: currentDriver.plateNumber,
            carBrand: currentDriver.carBrand,
            carColor: currentDriver.carColor,
            phone: currentDriver.phone,
            notes: currentDriver.notes,
          }),
        });

        if (res.ok) {
          currentDriver.isVerified = true;
          saveCurrentDriver();
          updateDriverUi();
          checkAuthBar();
          if (statusEl) {
            statusEl.textContent = '✅ 車卡資料與乘車注意事項已成功更新！';
            statusEl.classList.remove('hidden');
            setTimeout(() => statusEl.classList.add('hidden'), 3000);
          }
        }
      } catch (err) {
        alert('儲存失敗，請檢查網路');
      }
    });
  }

  function checkUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const submittedOrder = params.get('submittedOrder');
    if (submittedOrder) {
      markOrderAsSubmittedBid(submittedOrder);
      try {
        const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
        window.history.replaceState({}, '', cleanUrl);
      } catch (_) {}
      alert(`已成功送出接單出價！\n系統正進行 30 秒媒合評選，請留意即時推播結果！`);
      fetchNearbyOrders();
      fetchActiveTrip();
    }
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/[&<>"']/g, function (m) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[m];
    });
  }

  function formatTime(isoStr) {
    try {
      const d = new Date(isoStr);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch (e) {
      return '';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
