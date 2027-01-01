// Driver Registration LIFF Client Logic
let currentUserId = null;
let currentIdToken = null;
let currentLineProfile = null;
let currentOaUrl = 'https://line.me/R/ti/p/@688muuaw';
let uploadedDriverLicenseDataUrl = null;
let uploadedVehicleRegDataUrl = null;

function compressImageFileToDataUrl(file, maxWidth = 1280, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('圖片讀取失敗'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不支援的圖片格式'));
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(String(reader.result));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function setDocumentPreview(kind, dataUrl) {
  const isLicense = kind === 'license';
  const emptyEl = document.getElementById(isLicense ? 'license-upload-empty' : 'reg-upload-empty');
  const previewWrap = document.getElementById(isLicense ? 'license-upload-preview' : 'reg-upload-preview');
  const previewImg = document.getElementById(isLicense ? 'license-preview-img' : 'reg-preview-img');

  if (isLicense) {
    uploadedDriverLicenseDataUrl = dataUrl || null;
  } else {
    uploadedVehicleRegDataUrl = dataUrl || null;
  }

  if (dataUrl) {
    if (previewImg) previewImg.src = dataUrl;
    if (emptyEl) emptyEl.classList.add('hidden');
    if (previewWrap) previewWrap.classList.remove('hidden');
  } else {
    if (previewImg) previewImg.src = '';
    if (emptyEl) emptyEl.classList.remove('hidden');
    if (previewWrap) previewWrap.classList.add('hidden');
  }
}

function clearDocumentPhoto(kind) {
  const input = document.getElementById(kind === 'license' ? 'driverLicenseInput' : 'vehicleRegInput');
  if (input) input.value = '';
  setDocumentPreview(kind, null);
}
window.clearDocumentPhoto = clearDocumentPhoto;

document.getElementById('driverLicenseInput')?.addEventListener('change', async (e) => {
  const file = e.target?.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await compressImageFileToDataUrl(file);
    setDocumentPreview('license', dataUrl);
  } catch (err) {
    alert(`駕照照片處理失敗：${err.message}`);
  }
});

document.getElementById('vehicleRegInput')?.addEventListener('change', async (e) => {
  const file = e.target?.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await compressImageFileToDataUrl(file);
    setDocumentPreview('reg', dataUrl);
  } catch (err) {
    alert(`行照照片處理失敗：${err.message}`);
  }
});

async function initLiff() {
  const avatarEl = document.getElementById('driver-avatar');

  try {
    const configRes = await fetch('/api/config');
    const config = await configRes.json();
    const liffId = config.liffId;
    if (config.oaUrl) {
      currentOaUrl = config.oaUrl;
    }

    const cachedId = localStorage.getItem('flow_taxi_driver_id');
    const webDriverId = cachedId && cachedId !== 'driver_guest' ? cachedId : null;

    if (!liffId || typeof liff === 'undefined') {
      console.warn('LIFF_ID 未設定，進入網頁模式');
      currentUserId = webDriverId || 'DEV_LOCAL_DRIVER_123';
      checkExistingDriver(currentUserId);
      return;
    }

    try {
      await liff.init({ liffId });
    } catch (initErr) {
      console.warn('[Register LIFF] liff.init 跳過:', initErr);
    }

    if (typeof liff !== 'undefined' && liff.isLoggedIn && liff.isLoggedIn()) {
      const profile = await liff.getProfile();
      currentLineProfile = profile;
      currentUserId = profile.userId;
      currentIdToken = liff.getIDToken();
      localStorage.setItem('flow_taxi_driver_id', currentUserId);

      console.log('[LIFF Init] 司機登入成功:', profile.displayName, profile.userId);

      if (profile.pictureUrl && avatarEl) {
        avatarEl.src = profile.pictureUrl;
      }

      const nameInput = document.getElementById('displayName');
      if (!nameInput.value && profile.displayName) {
        nameInput.value = profile.displayName;
      }
    } else if (webDriverId) {
      currentUserId = webDriverId;
    } else if (typeof liff !== 'undefined' && liff.isInClient && liff.isInClient()) {
      liff.login();
      return;
    } else {
      currentUserId = 'WEB_DRIVER_' + Math.random().toString(36).substring(2, 10);
    }

    checkExistingDriver(currentUserId);
  } catch (err) {
    console.error('LIFF 初始化失敗:', err);
    if (!currentUserId) {
      currentUserId = 'DEV_DRIVER_' + Math.random().toString(36).substring(2, 8);
    }
  }
}

async function checkExistingDriver(userId) {
  try {
    const res = await fetch(`/api/driver/${userId}`);
    if (res.ok) {
      const driver = await res.json();
      if (driver) {
        if (driver.display_name) document.getElementById('displayName').value = driver.display_name;
        if (driver.plate_number) document.getElementById('plateNumber').value = driver.plate_number;
        if (driver.car_color) document.getElementById('carColor').value = driver.car_color;
        if (driver.car_brand) document.getElementById('carBrand').value = driver.car_brand;
        if (driver.line_id) {
          const lineIdEl = document.getElementById('lineId');
          if (lineIdEl) lineIdEl.value = driver.line_id;
        }
        if (driver.phone) document.getElementById('phone').value = driver.phone;
        if (driver.driver_license_photo) {
          setDocumentPreview('license', driver.driver_license_photo);
        }
        if (driver.vehicle_registration_photo) {
          setDocumentPreview('reg', driver.vehicle_registration_photo);
        }
        if (driver.notes) {
          const notesEl = document.getElementById('driverNotes');
          if (notesEl) {
            notesEl.value = driver.notes;
            updateRegisterNotesCount();
          }
        }
      }
    }
  } catch {
    // ignore
  }
}

function updateRegisterNotesCount() {
  const noteInput = document.getElementById('driverNotes');
  const countEl = document.getElementById('notesCharCount');
  if (noteInput && countEl) {
    countEl.textContent = `${noteInput.value.length} / 150`;
  }
}

function appendQuickNote(text) {
  const noteInput = document.getElementById('driverNotes');
  if (!noteInput) return;
  const current = noteInput.value.trim();
  if (!current || current === '🚭 禁菸 🚯 禁食' || current === '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000') {
    noteInput.value = text;
  } else if (!current.includes(text)) {
    if ((current + ' ' + text).length <= 150) {
      noteInput.value = current + ' ' + text;
    }
  }
  updateRegisterNotesCount();
  noteInput.focus();
}
window.appendQuickNote = appendQuickNote;

function clearNotes() {
  const noteInput = document.getElementById('driverNotes');
  if (noteInput) {
    noteInput.value = '';
    updateRegisterNotesCount();
    noteInput.focus();
  }
}
window.clearNotes = clearNotes;

function setQuickNote(text) {
  appendQuickNote(text);
}
window.setQuickNote = setQuickNote;

document.getElementById('driverNotes')?.addEventListener('input', updateRegisterNotesCount);

function triggerShake(wrapId) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  const inputContainer = wrap.querySelector('.t-input');

  wrap.classList.add('is-error');
  if (inputContainer) {
    inputContainer.classList.remove('is-shaking');
    void inputContainer.offsetWidth;
    inputContainer.classList.add('is-shaking', 'is-error');
  }

  setTimeout(() => {
    wrap.classList.remove('is-error');
    if (inputContainer) {
      inputContainer.classList.remove('is-shaking', 'is-error');
    }
  }, 3000);
}

document.getElementById('submit-btn')?.addEventListener('click', async () => {
  const submitBtn = document.getElementById('submit-btn');
  const btnLabel = submitBtn?.querySelector('.t-pro-btn-label');

  const displayName = document.getElementById('displayName').value.trim();
  const plateNumber = document.getElementById('plateNumber').value.trim();
  const carColor = document.getElementById('carColor').value.trim();
  const carBrand = document.getElementById('carBrand').value.trim();
  const lineId = (document.getElementById('lineId')?.value || '').trim();
  const phone = document.getElementById('phone').value.trim();
  const notes = document.getElementById('driverNotes').value.trim() || '🚭 禁菸 🚯 禁食 🤮 嘔吐加收3000';

  let hasError = false;
  if (!displayName) { triggerShake('wrap-name'); hasError = true; }
  if (!plateNumber) { triggerShake('wrap-plate'); hasError = true; }
  if (!carColor) { triggerShake('wrap-color'); hasError = true; }
  if (!carBrand) { triggerShake('wrap-brand'); hasError = true; }
  if (!lineId) { triggerShake('wrap-line-id'); hasError = true; }
  if (!uploadedDriverLicenseDataUrl) { triggerShake('wrap-license-photo'); hasError = true; }
  if (!uploadedVehicleRegDataUrl) { triggerShake('wrap-reg-photo'); hasError = true; }

  if (hasError) return;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.classList.add('opacity-60', 'cursor-not-allowed');
    if (btnLabel) {
      btnLabel.innerHTML = `
        <svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-[#0F0F0F]" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
        </svg>
        資料儲存中...
      `;
    }
  }

  const statusBox = document.getElementById('status-box');
  statusBox.className = 'mt-4 p-3.5 rounded-xl text-xs font-bold text-center bg-amber-500/15 text-amber-300 border border-amber-400/35';
  statusBox.textContent = '資料儲存中，請稍候...';
  statusBox.classList.remove('hidden');

  try {
    const resolvedUserId =
      currentUserId ||
      (typeof liff !== 'undefined' && liff.getDecodedIDToken ? liff.getDecodedIDToken()?.sub : null) ||
      'WEB_DRIVER_' + Date.now();

    const res = await fetch('/api/driver/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: resolvedUserId,
        idToken: currentIdToken,
        lineId,
        displayName,
        plateNumber,
        carColor,
        carBrand,
        phone,
        notes,
        driverLicensePhoto: uploadedDriverLicenseDataUrl,
        vehicleRegistrationPhoto: uploadedVehicleRegDataUrl,
      }),
    });

    const result = await res.json();
    if (!res.ok) {
      throw new Error(result.error || `伺服器回應異常 (HTTP ${res.status})`);
    }

    // 同步儲存本機司機登入狀態，讓網頁版返回接單大廳後立即登入
    const savedDriverId = result.driver?.line_user_id || resolvedUserId;
    try {
      localStorage.setItem('flow_taxi_driver_id', savedDriverId);
      localStorage.setItem(
        'flow_taxi_driver_profile',
        JSON.stringify({
          userId: savedDriverId,
          lineId,
          displayName,
          plateNumber: plateNumber.toUpperCase(),
          carBrand,
          carColor,
          phone,
          notes,
          isVerified: true,
        })
      );
    } catch (_) {}

    // 成功狀態切換 (表格呈現)
    document.getElementById('form-card').classList.add('hidden');
    const successScreen = document.getElementById('success-screen');
    successScreen.classList.remove('hidden');

    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('source') === 'web') {
      const closeTextEl = document.getElementById('btn-register-close-text');
      if (closeTextEl) closeTextEl.textContent = '返回接單大廳（立即開始接單）';
    }

    document.getElementById('res-name').textContent = displayName;
    document.getElementById('res-plate').textContent = plateNumber;
    document.getElementById('res-color').textContent = carColor;
    document.getElementById('res-brand').textContent = carBrand;
    const resLineIdEl = document.getElementById('res-line-id');
    if (resLineIdEl) resLineIdEl.textContent = lineId || '未填寫';
    document.getElementById('res-phone').textContent = phone || '未填寫';
    const resDocsEl = document.getElementById('res-docs');
    if (resDocsEl) {
      resDocsEl.textContent = `${uploadedDriverLicenseDataUrl ? '✅ 駕照已上傳' : '❌ 駕照未傳'} · ${uploadedVehicleRegDataUrl ? '✅ 行照已上傳' : '❌ 行照未傳'}`;
    }
    const resNotesEl = document.getElementById('res-notes');
    if (resNotesEl) resNotesEl.textContent = notes;

    const checkIcon = document.getElementById('success-check-icon');
    setTimeout(() => {
      checkIcon?.setAttribute('data-state', 'in');
    }, 50);

  } catch (err) {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.classList.remove('opacity-60', 'cursor-not-allowed');
      if (btnLabel) {
        btnLabel.innerHTML = `
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/>
          </svg>
          重新確認送出
        `;
      }
    }

    statusBox.className = 'mt-4 p-3.5 rounded-xl text-xs font-bold text-center bg-rose-500/15 text-rose-300 border border-rose-400/35';
    statusBox.innerHTML = `<strong>❌ 登記失敗</strong><br><span class="text-[11px] opacity-90">${err.message}</span>`;
  }
});

function goBackFromRegisterPage() {
  const urlParams = new URLSearchParams(window.location.search);
  const isWebSource = urlParams.get('source') === 'web';
  const sameOriginReferrer =
    document.referrer && document.referrer.startsWith(window.location.origin);

  if (sameOriginReferrer && window.history.length > 1) {
    window.history.back();
    return;
  }
  if (isWebSource) {
    window.location.href = '/driver/app';
    return;
  }
  if (window.history.length > 1) {
    window.history.back();
    return;
  }
  closeLiffWindow();
}
window.goBackFromRegisterPage = goBackFromRegisterPage;

function closeLiffWindow() {
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('source') === 'web') {
    window.location.href = '/driver/app';
    return;
  }
  try {
    if (typeof liff !== 'undefined' && liff.isInClient && liff.isInClient()) {
      liff.closeWindow();
      return;
    }
    if (typeof liff !== 'undefined' && liff.closeWindow) {
      liff.closeWindow();
      return;
    }
  } catch (e) {
    console.warn('liff.closeWindow 失敗:', e);
  }
  // 降級處理
  window.close();
  // 若仍無法關閉，導向 LINE 官方帳號聊天室
  setTimeout(() => {
    window.location.href = currentOaUrl;
  }, 200);
}
window.closeLiffWindow = closeLiffWindow;

// 啟動 LIFF 初始化
initLiff();
