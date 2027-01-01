(function () {
  'use strict';

  let customers = [];
  let landmarksCache = [];
  let driversCache = [];
  let penaltyLogsCache = [];
  let systemSettingsCache = null;
  let excelSheetsCache = [];
  let activeExcelSheetName = '';

  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>"']/g, (m) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;',
    }[m]));
  }

  function showCopyTooltip(msg) {
    const tooltip = document.getElementById('global-copy-tooltip');
    if (!tooltip) return;
    tooltip.textContent = msg || '✅ 已複製';
    tooltip.classList.remove('opacity-0');
    tooltip.classList.add('opacity-100');
    setTimeout(() => {
      tooltip.classList.remove('opacity-100');
      tooltip.classList.add('opacity-0');
    }, 1800);
  }

  // ==============================================================
  // 1. 頁籤切換
  // ==============================================================
  const tabs = [
    { key: 'today', btnId: 'admin-tab-today', panelId: 'admin-panel-today', onOpen: loadTodayOrders },
    { key: 'drivers', btnId: 'admin-tab-drivers', panelId: 'admin-panel-drivers', onOpen: loadDriversRoster },
    { key: 'landmarks', btnId: 'admin-tab-landmarks', panelId: 'admin-panel-landmarks', onOpen: loadLandmarks },
    { key: 'regular', btnId: 'admin-tab-regular', panelId: 'admin-panel-regular', onOpen: loadRegularCustomers },
    { key: 'settings', btnId: 'admin-tab-settings', panelId: 'admin-panel-settings', onOpen: () => loadSystemSettings(false) },
    { key: 'modules', btnId: 'admin-tab-modules', panelId: 'admin-panel-modules' },
  ];

  function activateAdminTab(targetKey) {
    tabs.forEach((t) => {
      const btn = document.getElementById(t.btnId);
      const panel = document.getElementById(t.panelId);
      const active = t.key === targetKey;
      if (btn) {
        btn.className = active
          ? 'admin-nav-tab py-3 px-2 border-b-2 border-[#C7FF2E] text-[#C7FF2E] font-black flex items-center gap-1.5 whitespace-nowrap cursor-pointer'
          : 'admin-nav-tab py-3 px-2 border-b-2 border-transparent text-neutral-400 hover:text-white flex items-center gap-1.5 whitespace-nowrap cursor-pointer';
      }
      if (panel) {
        panel.classList.toggle('hidden', !active);
      }
      if (active && typeof t.onOpen === 'function') {
        t.onOpen();
      }
    });
  }

  tabs.forEach((t) => {
    document.getElementById(t.btnId)?.addEventListener('click', () => activateAdminTab(t.key));
  });

  // ==============================================================
  // 2. 今日訂單狀況 (GET /api/admin/today-orders)
  // ==============================================================
  function getStatusMeta(status) {
    switch (status) {
      case 'pending':
      case 'dispatching':
        return { label: '🟡 待接單', cls: 'bg-amber-500/15 text-amber-300 border-amber-400/35' };
      case 'accepted':
        return { label: '🔵 已接單', cls: 'bg-sky-500/15 text-sky-300 border-sky-400/35' };
      case 'arrived':
        return { label: '🚕 已到點', cls: 'bg-amber-400/20 text-amber-200 border-amber-400/45' };
      case 'picked_up':
        return { label: '🟢 載客中', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/45' };
      case 'done':
        return { label: '✅ 已完成', cls: 'bg-[#C7FF2E]/15 text-[#C7FF2E] border-[#C7FF2E]/40' };
      case 'cancelled':
        return { label: '❌ 已取消', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40' };
      case 'no_driver':
        return { label: '⚪ 無司機', cls: 'bg-neutral-700/40 text-neutral-300 border-neutral-600' };
      default:
        return { label: status || '-', cls: 'bg-neutral-800 text-neutral-300 border-neutral-700' };
    }
  }

  async function loadTodayOrders() {
    const listEl = document.getElementById('admin-today-orders-list');
    if (!listEl) return;

    try {
      const res = await fetch('/api/admin/today-orders');
      const data = await res.json();
      const s = data.summary || {};
      const orders = data.orders || [];

      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
      };
      setText('kpi-today-total', s.total || 0);
      setText('kpi-today-waiting', s.waiting || 0);
      setText('kpi-today-active', s.active || 0);
      setText('kpi-today-done', s.done || 0);
      setText('kpi-today-cancelled', s.cancelled || 0);
      setText('kpi-today-revenue', `$${Number(s.revenue || 0).toLocaleString()}`);

      if (orders.length === 0) {
        listEl.innerHTML = '<p class="text-sm text-neutral-400 text-center py-10">今日尚無訂單紀錄。</p>';
        return;
      }

      listEl.innerHTML = orders
        .map((o) => {
          const st = getStatusMeta(o.status);
          const isAirport = o.service_type === 'airport';
          const isRes = Boolean(o.is_reservation);
          const typeTag = isAirport
            ? `✈️ 機場${o.scheduled_time_text ? ` ${o.scheduled_time_text}` : ''}`
            : isRes
              ? `📅 預約${o.scheduled_time_text ? ` ${o.scheduled_time_text}` : ''}`
              : '⚡ 即時單';
          const createdTime = o.created_at
            ? new Date(o.created_at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })
            : '--:--';
          const driverText = o.driver_name
            ? `👤 ${o.driver_name}${o.driver_plate ? ` (${o.driver_plate})` : ''}`
            : o.driver_id
              ? `👤 司機 ${String(o.driver_id).slice(-4)}`
              : '👤 尚未指派';
          const fareText = o.fare && Number(o.fare) > 0 ? `$${Math.round(Number(o.fare))}` : '未定/跳錶';

          return `
            <div class="p-4 rounded-2xl bg-[#1A1A20] border border-[#2A2A34] space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="text-xs font-black text-white">${escapeHtml(typeTag)}</span>
                  <span class="text-xs font-mono text-neutral-400">#${escapeHtml(String(o.id).slice(-4))}</span>
                  <span class="text-xs text-neutral-500">${createdTime}</span>
                </div>
                <span class="px-2.5 py-0.5 rounded-full border text-xs font-black ${st.cls}">${st.label}</span>
              </div>
              <div class="space-y-1 text-sm">
                <p class="font-bold text-white">🟢 上車：${escapeHtml(o.pickup_address || '未填')}</p>
                <p class="text-neutral-300">🔴 下車：${escapeHtml(o.dropoff_address || '未填（上車後告知）')}</p>
              </div>
              <div class="flex items-center justify-between pt-2 border-t border-[#262630] text-xs">
                <span class="text-neutral-400 font-bold">${escapeHtml(driverText)}</span>
                <span class="text-[#C7FF2E] font-black text-sm">${fareText}</span>
              </div>
            </div>
          `;
        })
        .join('');
    } catch (e) {
      listEl.innerHTML = '<p class="text-sm text-rose-400 text-center py-8">載入今日訂單失敗</p>';
    }
  }

  document.getElementById('btn-refresh-today-orders')?.addEventListener('click', loadTodayOrders);

  // ==============================================================
  // 2.5 司機名冊、證件檢視與違規取消計點表格 (GET /api/admin/drivers)
  // ==============================================================
  function openDocPhotoModal(title, src) {
    const modal = document.getElementById('admin-doc-photo-modal');
    const titleEl = document.getElementById('admin-doc-modal-title');
    const imgEl = document.getElementById('admin-doc-modal-img');
    if (!modal || !imgEl || !src) return;
    if (titleEl) titleEl.textContent = title || '證件照片檢視';
    imgEl.src = src;
    modal.classList.remove('hidden');
  }

  function closeDocPhotoModal() {
    const modal = document.getElementById('admin-doc-photo-modal');
    if (modal) modal.classList.add('hidden');
  }

  document.getElementById('btn-close-doc-modal')?.addEventListener('click', closeDocPhotoModal);
  document.getElementById('admin-doc-photo-modal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeDocPhotoModal();
  });

  async function adjustDriverPoints(driverId, payload) {
    try {
      const res = await fetch(`/api/admin/drivers/${encodeURIComponent(driverId)}/points`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || '更新點數失敗');
        return;
      }
      showCopyTooltip('✅ 點數紀錄已更新');
      await loadDriversRoster();
    } catch {
      alert('網路異常，更新點數失敗');
    }
  }

  function renderDriversTable() {
    const tbody = document.getElementById('admin-drivers-table-body');
    const searchVal = (document.getElementById('admin-drivers-search')?.value || '').trim().toLowerCase();
    if (!tbody) return;

    const filtered = searchVal
      ? driversCache.filter((d) =>
          [d.display_name, d.line_id, d.phone, d.plate_number, d.car_brand, d.line_user_id]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(searchVal))
        )
      : driversCache;

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="py-10 text-center text-neutral-400">查無符合條件的司機資料</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((d) => {
        const compPts = Number(d.compensation_points || 0);
        const penPts = Number(d.cancel_penalty_points || 0);
        const penAmt = Number(d.cancel_penalty_amount || 0);
        const hasLicense = Boolean(d.driver_license_photo);
        const hasReg = Boolean(d.vehicle_registration_photo);

        return `
          <tr class="hover:bg-[#1B1B22] transition">
            <td class="py-3 px-3.5 align-top">
              <p class="font-black text-white text-sm">${escapeHtml(d.display_name || '未命名司機')}</p>
              <p class="text-[10px] font-mono text-neutral-500 mt-0.5 truncate max-w-[140px]" title="${escapeHtml(d.line_user_id)}">${escapeHtml(d.line_user_id)}</p>
            </td>
            <td class="py-3 px-3.5 align-top space-y-0.5">
              <p class="font-mono font-bold text-[#C7FF2E]">${d.line_id ? escapeHtml(d.line_id) : '<span class="text-neutral-500">未填 LINE ID</span>'}</p>
              <p class="text-neutral-300">${d.phone ? escapeHtml(d.phone) : '<span class="text-neutral-500">未填電話</span>'}</p>
            </td>
            <td class="py-3 px-3.5 align-top space-y-0.5">
              <p class="font-mono font-black text-white">${escapeHtml(d.plate_number || '-')}</p>
              <p class="text-neutral-400">${escapeHtml([d.car_brand, d.car_color].filter(Boolean).join(' · ') || '-')}</p>
            </td>
            <td class="py-3 px-3.5 align-top">
              <div class="flex flex-wrap gap-1.5">
                ${hasLicense
                  ? `<button type="button" data-view-doc="license" data-driver-id="${escapeHtml(d.line_user_id)}" class="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/35 text-emerald-300 font-bold cursor-pointer">🪪 看駕照</button>`
                  : '<span class="px-2 py-1 rounded-lg bg-[#202028] text-neutral-500 font-bold">駕照未傳</span>'}
                ${hasReg
                  ? `<button type="button" data-view-doc="reg" data-driver-id="${escapeHtml(d.line_user_id)}" class="px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/35 text-sky-300 font-bold cursor-pointer">📄 看行照</button>`
                  : '<span class="px-2 py-1 rounded-lg bg-[#202028] text-neutral-500 font-bold">行照未傳</span>'}
              </div>
            </td>
            <td class="py-3 px-3.5 align-top text-center">
              <div class="inline-flex items-center gap-1.5">
                <button type="button" data-comp-delta="-1" data-driver-id="${escapeHtml(d.line_user_id)}" class="w-6 h-6 rounded-lg bg-[#24242E] hover:bg-[#323240] text-neutral-200 font-black cursor-pointer" title="扣除 1 點補單點數">−</button>
                <span class="min-w-[44px] font-black text-[#C7FF2E] text-sm">${compPts} 點</span>
                <button type="button" data-comp-delta="1" data-driver-id="${escapeHtml(d.line_user_id)}" class="w-6 h-6 rounded-lg bg-[#24242E] hover:bg-[#323240] text-[#C7FF2E] font-black cursor-pointer" title="核發 1 點補單點數">＋</button>
              </div>
            </td>
            <td class="py-3 px-3.5 align-top text-center">
              <div class="flex flex-col items-center gap-1">
                <div class="inline-flex items-center gap-1.5">
                  <button type="button" data-pen-delta="-1" data-driver-id="${escapeHtml(d.line_user_id)}" class="w-6 h-6 rounded-lg bg-[#24242E] hover:bg-[#323240] text-neutral-200 font-black cursor-pointer" title="審核免罰（撤銷 1 點 / -$100）">−</button>
                  <span class="min-w-[54px] font-black ${penPts > 0 ? 'text-rose-400' : 'text-neutral-400'} text-sm">${penPts} 點</span>
                  <button type="button" data-pen-delta="1" data-driver-id="${escapeHtml(d.line_user_id)}" class="w-6 h-6 rounded-lg bg-rose-500/20 hover:bg-rose-500/35 text-rose-300 font-black cursor-pointer" title="手動補記 1 點 / +$100">＋</button>
                </div>
                <span class="text-[11px] font-bold ${penAmt > 0 ? 'text-amber-300' : 'text-neutral-500'}">累計罰款 $${penAmt.toLocaleString()}</span>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('[data-view-doc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.getAttribute('data-view-doc');
        const id = btn.getAttribute('data-driver-id');
        const drv = driversCache.find((x) => x.line_user_id === id);
        if (!drv) return;
        if (kind === 'license' && drv.driver_license_photo) {
          openDocPhotoModal(`🪪 ${drv.display_name || '司機'} (${drv.plate_number || '-'}) — 駕照`, drv.driver_license_photo);
        } else if (kind === 'reg' && drv.vehicle_registration_photo) {
          openDocPhotoModal(`📄 ${drv.display_name || '司機'} (${drv.plate_number || '-'}) — 行照`, drv.vehicle_registration_photo);
        }
      });
    });

    tbody.querySelectorAll('[data-comp-delta]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-driver-id');
        const delta = Number(btn.getAttribute('data-comp-delta'));
        if (!id || !delta) return;
        adjustDriverPoints(id, { compensationDelta: delta });
      });
    });

    tbody.querySelectorAll('[data-pen-delta]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-driver-id');
        const delta = Number(btn.getAttribute('data-pen-delta'));
        if (!id || !delta) return;
        const unitAmt = Number(systemSettingsCache?.driverCancelPenaltyAmount ?? 100);
        const msg = delta > 0
          ? `確定要手動補記該司機 +1 違規點（違約金 +NT$ ${unitAmt}）嗎？`
          : `確定要審核撤銷該司機 1 違規點（違約金 -NT$ ${unitAmt}）嗎？`;
        if (!confirm(msg)) return;
        adjustDriverPoints(id, { penaltyDelta: delta });
      });
    });
  }

  function renderPenaltyLogsTable() {
    const tbody = document.getElementById('admin-penalty-logs-body');
    const countEl = document.getElementById('admin-penalty-logs-count');
    if (countEl) countEl.textContent = `${penaltyLogsCache.length} 筆`;
    if (!tbody) return;

    if (penaltyLogsCache.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="py-8 text-center text-neutral-400">目前尚無司機媒合後取消計點紀錄</td></tr>';
      return;
    }

    tbody.innerHTML = penaltyLogsCache
      .map((rec) => {
        const timeStr = rec.created_at
          ? new Date(rec.created_at).toLocaleString('zh-TW', { hour12: false })
          : '-';
        const orderShort = rec.order_id === 'ADMIN_ADJUST' ? '幹部調整' : `#${String(rec.order_id).slice(-4)}`;
        const isDeduction = Number(rec.points) < 0;
        const ptsBadge = isDeduction
          ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-black">${rec.points} 點</span>`
          : `<span class="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 font-black">+${rec.points} 點</span>`;
        const amtText = Number(rec.amount) < 0 ? `-$${Math.abs(Number(rec.amount))}` : `$${Number(rec.amount)}`;

        return `
          <tr class="hover:bg-[#1B1B22] transition">
            <td class="py-2.5 px-3.5 whitespace-nowrap text-neutral-300">${escapeHtml(timeStr)}</td>
            <td class="py-2.5 px-3.5 font-bold text-white">${escapeHtml(rec.driver_name)} <span class="text-neutral-400 font-mono">(${escapeHtml(rec.plate_number)})</span></td>
            <td class="py-2.5 px-3.5 font-mono text-[#C7FF2E]">${escapeHtml(rec.line_id)}</td>
            <td class="py-2.5 px-3.5 font-mono text-neutral-300">${escapeHtml(orderShort)}</td>
            <td class="py-2.5 px-3.5 text-neutral-300">${escapeHtml(rec.pickup_address ? `${rec.pickup_address}｜${rec.reason}` : rec.reason)}</td>
            <td class="py-2.5 px-3.5 text-center">${ptsBadge}</td>
            <td class="py-2.5 px-3.5 text-right font-black ${isDeduction ? 'text-emerald-300' : 'text-amber-300'}">${amtText}</td>
          </tr>
        `;
      })
      .join('');
  }

  async function loadDriversRoster() {
    const tbody = document.getElementById('admin-drivers-table-body');
    try {
      const res = await fetch('/api/admin/drivers');
      const data = await res.json();
      driversCache = data.drivers || [];
      penaltyLogsCache = data.penaltyLogs || [];
      const s = data.summary || {};

      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
      };
      setText('kpi-drv-total', s.totalDrivers || 0);
      setText('kpi-drv-docs', s.docsCompleteCount || 0);
      setText('kpi-drv-comp', `${s.totalCompensationPoints || 0} 點`);
      setText('kpi-drv-pen-pts', `${s.totalPenaltyPoints || 0} 點`);
      setText('kpi-drv-pen-amt', `$${Number(s.totalPenaltyAmount || 0).toLocaleString()}`);

      renderDriversTable();
      renderPenaltyLogsTable();
    } catch {
      if (tbody) {
        tbody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-rose-400">載入司機名冊失敗</td></tr>';
      }
    }
  }

  function exportDriversCsv() {
    if (!driversCache.length) {
      alert('目前尚無司機資料可匯出');
      return;
    }
    const headers = ['司機姓名', 'LINE ID', 'LINE User ID', '電話', '車牌', '廠牌型號', '車色', '駕照上傳', '行照上傳', '補單點數', '違規取消計點', '累計罰款'];
    const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = driversCache.map((d) => [
      d.display_name || '',
      d.line_id || '',
      d.line_user_id || '',
      d.phone || '',
      d.plate_number || '',
      d.car_brand || '',
      d.car_color || '',
      d.driver_license_photo ? '已上傳' : '未上傳',
      d.vehicle_registration_photo ? '已上傳' : '未上傳',
      Number(d.compensation_points || 0),
      Number(d.cancel_penalty_points || 0),
      Number(d.cancel_penalty_amount || 0),
    ].map(csvEsc).join(','));

    const bom = '\uFEFF';
    const blob = new Blob([bom + [headers.map(csvEsc).join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flow-taxi-drivers-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showCopyTooltip('📥 已匯出司機名冊與計點 CSV');
  }

  document.getElementById('btn-refresh-drivers')?.addEventListener('click', loadDriversRoster);
  document.getElementById('btn-export-drivers-csv')?.addEventListener('click', exportDriversCsv);
  document.getElementById('admin-drivers-search')?.addEventListener('input', renderDriversTable);

  // ==============================================================
  // 3. 永久大地標上車點知識庫 (GET/POST/DELETE /api/admin/landmarks)
  // ==============================================================
  function renderLandmarksList() {
    const listEl = document.getElementById('admin-landmarks-list');
    const totalEl = document.getElementById('admin-lm-total');
    const searchVal = (document.getElementById('admin-lm-search')?.value || '').trim().toLowerCase();
    if (!listEl) return;

    const filtered = searchVal
      ? landmarksCache.filter(
          (l) =>
            l.landmarkName.toLowerCase().includes(searchVal) ||
            (l.options || []).some((opt) => opt.toLowerCase().includes(searchVal))
        )
      : landmarksCache;

    if (totalEl) totalEl.textContent = `${filtered.length} 筆`;

    if (filtered.length === 0) {
      listEl.innerHTML = '<p class="text-sm text-neutral-400 text-center py-10">查無符合的大地標設定</p>';
      return;
    }

    listEl.innerHTML = filtered
      .map((item) => {
        const badge =
          item.source === 'custom'
            ? '<span class="px-2 py-0.5 rounded-full bg-[#C7FF2E]/15 text-[#C7FF2E] border border-[#C7FF2E]/35 text-[11px] font-black">管理員自訂</span>'
            : item.source === 'ai'
              ? '<span class="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-400/35 text-[11px] font-black">AI 永久學習</span>'
              : '<span class="px-2 py-0.5 rounded-full bg-[#24242E] text-neutral-300 border border-[#323240] text-[11px] font-bold">內建高頻</span>';

        const optionPills = (item.options || [])
          .map(
            (opt) =>
              `<span class="px-2.5 py-1 rounded-lg bg-[#121216] border border-[#2C2C38] text-xs font-bold text-neutral-200">${escapeHtml(opt)}</span>`
          )
          .join('');

        return `
          <div class="p-3.5 rounded-2xl bg-[#1A1A20] border border-[#2A2A34] space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-sm font-black text-white">📍 ${escapeHtml(item.landmarkName)}</span>
                ${badge}
                ${item.hitCount > 0 ? `<span class="text-[11px] text-neutral-400 font-bold">已重複使用 ${item.hitCount} 次</span>` : ''}
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" data-lm-edit="${escapeHtml(item.landmarkName)}" class="px-2.5 py-1 rounded-lg bg-[#24242E] hover:bg-[#30303C] text-[#C7FF2E] text-xs font-bold cursor-pointer">
                  ✏️ 編輯
                </button>
                ${item.source !== 'curated' ? `
                  <button type="button" data-lm-del="${escapeHtml(item.landmarkName)}" class="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-xs font-bold cursor-pointer">
                    🗑️ 移除
                  </button>
                ` : ''}
              </div>
            </div>
            <div class="flex flex-wrap gap-1.5">${optionPills}</div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('[data-lm-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-lm-edit');
        const found = landmarksCache.find((x) => x.landmarkName === name);
        if (!found) return;
        document.getElementById('admin-lm-name').value = found.landmarkName;
        document.getElementById('admin-lm-options').value = (found.options || []).join('\n');
        document.getElementById('landmark-form-title').textContent = `✏️ 編輯地標：${found.landmarkName}`;
        document.getElementById('admin-lm-cancel')?.classList.remove('hidden');
      });
    });

    listEl.querySelectorAll('[data-lm-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-lm-del');
        if (!name || !confirm(`確定要從永久庫移除「${name}」嗎？（若屬內建地標將還原為預設選項）`)) return;
        await fetch(`/api/admin/landmarks/${encodeURIComponent(name)}`, { method: 'DELETE' });
        loadLandmarks();
      });
    });
  }

  async function loadLandmarks() {
    const listEl = document.getElementById('admin-landmarks-list');
    if (!listEl) return;
    try {
      const res = await fetch('/api/admin/landmarks');
      const data = await res.json();
      landmarksCache = data.landmarks || [];
      renderLandmarksList();
    } catch {
      listEl.innerHTML = '<p class="text-sm text-rose-400 text-center py-8">載入地標庫失敗</p>';
    }
  }

  function resetLandmarkForm() {
    document.getElementById('admin-landmark-form')?.reset();
    document.getElementById('landmark-form-title').textContent = '➕ 新增 / 編輯永久大地標';
    document.getElementById('admin-lm-cancel')?.classList.add('hidden');
  }

  document.getElementById('admin-lm-search')?.addEventListener('input', renderLandmarksList);
  document.getElementById('admin-lm-cancel')?.addEventListener('click', resetLandmarkForm);

  document.getElementById('admin-landmark-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const landmarkName = document.getElementById('admin-lm-name').value.trim();
    const optionsRaw = document.getElementById('admin-lm-options').value.trim();
    const options = optionsRaw
      .split(/[,，、\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    const res = await fetch('/api/admin/landmarks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ landmarkName, options }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || '儲存失敗');
      return;
    }

    resetLandmarkForm();
    loadLandmarks();
    const stEl = document.getElementById('admin-lm-status');
    if (stEl) {
      stEl.textContent = '✅ 已永久儲存至 Redis 地標庫，所有客人立即適用！';
      stEl.classList.remove('hidden');
      setTimeout(() => stEl.classList.add('hidden'), 2600);
    }
  });

  // ==============================================================
  // 4. 常客固定路線與費率管理（完整保留既有功能）
  // ==============================================================
  async function copyDispatchText(pickup, dropoff, route) {
    const routeText = route && route.trim() ? route.trim() : '依導航最佳路線';
    const text = `🟢 上車地點：${pickup}\n🔴 下車地點：${dropoff || '乘客上車後說明'}\n🛣️ 指定路線：${routeText}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    showCopyTooltip('✅ 已複製派單資訊');
  }

  async function loadRegularCustomers() {
    const listEl = document.getElementById('admin-regular-list');
    const totalEl = document.getElementById('admin-reg-total');
    if (!listEl) return;

    try {
      const res = await fetch('/api/admin/regular-customers');
      const data = await res.json();
      customers = data.customers || [];

      if (totalEl) totalEl.textContent = `${customers.length} 筆`;

      if (customers.length === 0) {
        listEl.innerHTML = '<p class="text-sm text-neutral-400 text-center py-10">目前尚無常客設定，請從左側表單新增。</p>';
        return;
      }

      listEl.innerHTML = customers
        .map((c) => {
          const routeText = c.fixed_route && c.fixed_route.trim() ? c.fixed_route.trim() : '依導航最佳路線';
          return `
            <div class="p-4 rounded-2xl border border-[#2A2A34] bg-[#1A1A20] space-y-2">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm font-black text-white">👤 ${escapeHtml(c.customer_name)}</span>
                  ${c.customer_id ? `<span class="px-2 py-0.5 rounded bg-[#24242E] text-neutral-300 font-mono text-[11px]">${escapeHtml(c.customer_id)}</span>` : '<span class="px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[11px] font-bold">不限特定帳號</span>'}
                </div>
                <span class="px-3 py-1 rounded-xl bg-[#C7FF2E]/15 border border-[#C7FF2E]/40 text-[#C7FF2E] font-black text-sm">固定車資 $${c.fixed_fare}</span>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                <p class="font-bold text-white">🟢 固定上車：${escapeHtml(c.pickup_address)}</p>
                <p class="font-bold text-neutral-300">🔴 固定下車：${escapeHtml(c.dropoff_address)}</p>
              </div>
              <p class="text-xs font-bold text-sky-300">🛣️ 指定路線：${escapeHtml(routeText)}</p>
              ${c.note ? `<p class="text-[11px] text-neutral-400">📝 備註：${escapeHtml(c.note)}</p>` : ''}

              <div class="flex items-center justify-end gap-2 pt-2 border-t border-[#262630]">
                <button type="button" data-copy-id="${escapeHtml(c.id)}" class="btn-copy-reg px-3 py-1.5 rounded-xl bg-[#24242E] hover:bg-[#30303C] text-neutral-200 font-bold text-xs cursor-pointer">
                  📋 複製派單資訊
                </button>
                <button type="button" data-edit-id="${escapeHtml(c.id)}" class="btn-edit-reg px-3 py-1.5 rounded-xl bg-[#C7FF2E]/15 hover:bg-[#C7FF2E]/25 text-[#C7FF2E] font-bold text-xs cursor-pointer">
                  ✏️ 編輯
                </button>
                <button type="button" data-del-id="${escapeHtml(c.id)}" class="btn-del-reg px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 font-bold text-xs cursor-pointer">
                  🗑️ 刪除
                </button>
              </div>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('.btn-copy-reg').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = customers.find((x) => x.id === btn.getAttribute('data-copy-id'));
          if (item) copyDispatchText(item.pickup_address, item.dropoff_address, item.fixed_route);
        });
      });

      listEl.querySelectorAll('.btn-edit-reg').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = customers.find((x) => x.id === btn.getAttribute('data-edit-id'));
          if (!item) return;
          document.getElementById('admin-reg-id').value = item.id;
          document.getElementById('admin-reg-name').value = item.customer_name || '';
          document.getElementById('admin-reg-customer-id').value = item.customer_id || '';
          document.getElementById('admin-reg-pickup').value = item.pickup_address || '';
          document.getElementById('admin-reg-dropoff').value = item.dropoff_address || '';
          document.getElementById('admin-reg-fare').value = item.fixed_fare || '';
          document.getElementById('admin-reg-route').value = item.fixed_route || '';
          document.getElementById('admin-reg-note').value = item.note || '';
          document.getElementById('form-title').textContent = `✏️ 編輯常客：${item.customer_name}`;
          document.getElementById('admin-btn-cancel').classList.remove('hidden');
        });
      });

      listEl.querySelectorAll('.btn-del-reg').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-del-id');
          if (!id || !confirm('確定要刪除此筆常客設定嗎？')) return;
          await fetch(`/api/admin/regular-customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          loadRegularCustomers();
        });
      });
    } catch {
      listEl.innerHTML = '<p class="text-sm text-rose-400 text-center py-8">載入失敗</p>';
    }
  }

  function resetForm() {
    document.getElementById('admin-reg-id').value = '';
    document.getElementById('admin-regular-form').reset();
    document.getElementById('form-title').textContent = '➕ 新增固定上下車地點常客';
    document.getElementById('admin-btn-cancel').classList.add('hidden');
  }

  document.getElementById('admin-btn-cancel')?.addEventListener('click', resetForm);

  document.getElementById('admin-regular-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      id: document.getElementById('admin-reg-id').value.trim() || undefined,
      customer_name: document.getElementById('admin-reg-name').value.trim(),
      customer_id: document.getElementById('admin-reg-customer-id').value.trim() || null,
      pickup_address: document.getElementById('admin-reg-pickup').value.trim(),
      dropoff_address: document.getElementById('admin-reg-dropoff').value.trim(),
      fixed_fare: Number(document.getElementById('admin-reg-fare').value),
      fixed_route: document.getElementById('admin-reg-route').value.trim(),
      note: document.getElementById('admin-reg-note').value.trim() || null,
    };

    const res = await fetch('/api/admin/regular-customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || '儲存失敗');
      return;
    }

    resetForm();
    loadRegularCustomers();
    const status = document.getElementById('admin-form-status');
    if (status) {
      status.textContent = '✅ 常客設定已儲存！';
      status.classList.remove('hidden');
      setTimeout(() => status.classList.add('hidden'), 2500);
    }
  });

  document.getElementById('btn-run-match-test')?.addEventListener('click', async () => {
    const customerId = document.getElementById('test-customer-id').value.trim();
    const pickupAddress = document.getElementById('test-pickup').value.trim();
    const dropoffAddress = document.getElementById('test-dropoff').value.trim();
    const resEl = document.getElementById('test-match-result');
    if (!resEl) return;

    const res = await fetch('/api/admin/regular-customers/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId, pickupAddress, dropoffAddress }),
    });
    const data = await res.json();
    resEl.classList.remove('hidden');
    if (data.matched && data.customer) {
      resEl.className = 'p-4 rounded-2xl text-xs font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-400/35';
      resEl.innerHTML = `✅ 命中常客【${escapeHtml(data.customer.customer_name)}】！<br>💰 套用固定金額：$${data.customer.fixed_fare}<br>🛣️ 指定路線：${escapeHtml(data.customer.fixed_route || '依導航最佳路線')}`;
    } else {
      resEl.className = 'p-4 rounded-2xl text-xs font-bold bg-amber-500/15 text-amber-300 border border-amber-400/35';
      resEl.innerHTML = `ℹ️ 上下車地點未完全符合常客固定設定，本趟將以【正常費率】計算車資。`;
    }
  });

  // ==============================================================
  // 5. 系統參數設定與 Excel 定義規則表 (GET/PUT /api/admin/system-settings)
  // ==============================================================
  function updateCancelModalPreviewLive() {
    const amount = Number(document.getElementById('set-cancel-amount')?.value ?? 100);
    const points = Number(document.getElementById('set-cancel-points')?.value ?? 1);
    const title = (document.getElementById('set-cancel-title')?.value || '').trim() || '確定要取消這筆訂單嗎？';
    const tpl =
      (document.getElementById('set-cancel-template')?.value || '').trim() ||
      '此訂單已媒合成功，主動取消將記違規 {points} 點，並酌收取消違約金 NT$ {amount}。';

    const rendered = tpl
      .replace(/\{amount\}/g, String(isNaN(amount) ? 0 : amount))
      .replace(/\{points\}/g, String(isNaN(points) ? 0 : points));

    const prevTitle = document.getElementById('preview-cancel-modal-title');
    const prevMsg = document.getElementById('preview-cancel-modal-msg');
    if (prevTitle) prevTitle.textContent = title;
    if (prevMsg) prevMsg.textContent = rendered;
  }

  function renderExcelSheetTabsAndTable() {
    const tabsWrap = document.getElementById('excel-sheets-tabs');
    const descEl = document.getElementById('excel-sheet-desc');
    const theadEl = document.getElementById('excel-sheet-thead');
    const tbodyEl = document.getElementById('excel-sheet-tbody');
    if (!tabsWrap || !theadEl || !tbodyEl) return;

    if (!excelSheetsCache.length) {
      tabsWrap.innerHTML = '';
      if (descEl) descEl.classList.add('hidden');
      theadEl.innerHTML = '';
      tbodyEl.innerHTML = '<tr><td class="py-8 text-center text-neutral-400">尚未偵測到 Excel 參數表內容</td></tr>';
      return;
    }

    if (!activeExcelSheetName || !excelSheetsCache.some((s) => s.name === activeExcelSheetName)) {
      activeExcelSheetName = excelSheetsCache[0].name;
    }

    tabsWrap.innerHTML = excelSheetsCache
      .map((s) => {
        const active = s.name === activeExcelSheetName;
        return `
          <button type="button" data-excel-sheet="${escapeHtml(s.name)}"
            class="px-3.5 py-1.5 rounded-xl text-xs font-black transition cursor-pointer ${
              active
                ? 'bg-[#C7FF2E] text-[#0F0F0F] shadow-sm'
                : 'bg-[#1D1D25] hover:bg-[#272732] text-neutral-300 border border-[#2D2D38]'
            }">
            ${escapeHtml(s.name)}
          </button>
        `;
      })
      .join('');

    tabsWrap.querySelectorAll('[data-excel-sheet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeExcelSheetName = btn.getAttribute('data-excel-sheet') || '';
        renderExcelSheetTabsAndTable();
      });
    });

    const currentSheet = excelSheetsCache.find((s) => s.name === activeExcelSheetName) || excelSheetsCache[0];
    if (descEl) {
      if (currentSheet.description) {
        descEl.textContent = `📌 ${currentSheet.description}`;
        descEl.classList.remove('hidden');
      } else {
        descEl.classList.add('hidden');
      }
    }

    theadEl.innerHTML = `
      <tr class="bg-[#1C1C23] border-b border-[#2A2A34] text-neutral-300 font-black">
        ${(currentSheet.headers || []).map((h) => `<th class="py-3 px-3.5 whitespace-nowrap">${escapeHtml(h)}</th>`).join('')}
      </tr>
    `;

    if (!currentSheet.rows || currentSheet.rows.length === 0) {
      tbodyEl.innerHTML = `<tr><td colspan="${Math.max(1, (currentSheet.headers || []).length)}" class="py-8 text-center text-neutral-400">此頁籤目前無資料列</td></tr>`;
      return;
    }

    tbodyEl.innerHTML = currentSheet.rows
      .map((row) => {
        const isSectionRow = row.filter(Boolean).length === 1 && row[0]?.startsWith('●');
        if (isSectionRow) {
          return `
            <tr class="bg-[#1E1E27]">
              <td colspan="${row.length}" class="py-2.5 px-3.5 font-black text-[#C7FF2E]">${escapeHtml(row[0])}</td>
            </tr>
          `;
        }
        return `
          <tr class="hover:bg-[#1B1B22] transition">
            ${row
              .map((cell, idx) => {
                const cls = idx === 0 ? 'font-bold text-white' : 'text-neutral-300';
                return `<td class="py-2.5 px-3.5 align-top whitespace-pre-line ${cls}">${escapeHtml(cell || '—')}</td>`;
              })
              .join('')}
          </tr>
        `;
      })
      .join('');
  }

  async function loadSystemSettings(reloadExcel = false) {
    try {
      const res = await fetch(`/api/admin/system-settings${reloadExcel ? '?reloadExcel=true' : ''}`);
      const data = await res.json();
      if (!res.ok || !data.settings) return;

      const s = data.settings;
      systemSettingsCache = s;

      const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = String(val ?? '');
      };
      setVal('set-cancel-amount', s.driverCancelPenaltyAmount);
      setVal('set-cancel-points', s.driverCancelPenaltyPoints);
      setVal('set-cancel-title', s.driverCancelModalTitle);
      setVal('set-cancel-template', s.driverCancelModalTemplate);
      setVal('set-city-base', s.cityBaseFare);
      setVal('set-city-per-km', s.cityPerKmFare);
      setVal('set-city-min', s.cityMinFare);
      setVal('set-city-mountain', s.cityMountainSurcharge);
      setVal('set-short-km', s.shortTripThresholdKm);
      setVal('set-short-count', s.shortTripRewardCount);
      setVal('set-short-discount', s.shortTripDiscountAmount);
      setVal('set-dispatch-win', s.dispatchWindowSeconds);
      setVal('set-res-lead', s.reservationLeadMinutes);

      const updatedEl = document.getElementById('settings-last-updated');
      if (updatedEl) {
        const dt = s.updatedAt && new Date(s.updatedAt).getTime() > 0
          ? new Date(s.updatedAt).toLocaleString('zh-TW', { hour12: false })
          : '系統預設值';
        updatedEl.textContent = `最後更新：${dt}`;
      }

      const penaltySub = document.getElementById('admin-penalty-rule-subtitle');
      if (penaltySub) {
        penaltySub.textContent = `目前設定：司機媒合成功後主動取消自動記 ${s.driverCancelPenaltyPoints} 點 / 違約金 NT$ ${s.driverCancelPenaltyAmount}（可於「⚙️ 系統參數與規則」隨時調整）`;
      }

      updateCancelModalPreviewLive();

      if (data.excel) {
        excelSheetsCache = data.excel.sheets || [];
        const metaEl = document.getElementById('excel-source-meta');
        if (metaEl) {
          metaEl.textContent = data.excel.fileExists
            ? `已載入 ${data.excel.fileName}（共 ${excelSheetsCache.length} 個規則頁籤）`
            : `尚未找到 ${data.excel.fileName}，目前顯示內建規則表`;
        }
        renderExcelSheetTabsAndTable();
      }
    } catch (err) {
      console.warn('[Admin Settings] 載入系統參數失敗:', err);
    }
  }

  ['set-cancel-amount', 'set-cancel-points', 'set-cancel-title', 'set-cancel-template'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', updateCancelModalPreviewLive);
  });

  document.getElementById('btn-reload-excel-sheets')?.addEventListener('click', async () => {
    await loadSystemSettings(true);
    showCopyTooltip('🔄 已重新讀取 Excel 參數表');
  });

  document.getElementById('admin-system-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = document.getElementById('btn-save-system-settings');
    const statusEl = document.getElementById('admin-settings-status');
    if (saveBtn) saveBtn.disabled = true;

    const payload = {
      driverCancelPenaltyAmount: Number(document.getElementById('set-cancel-amount')?.value),
      driverCancelPenaltyPoints: Number(document.getElementById('set-cancel-points')?.value),
      driverCancelModalTitle: document.getElementById('set-cancel-title')?.value?.trim(),
      driverCancelModalTemplate: document.getElementById('set-cancel-template')?.value?.trim(),
      cityBaseFare: Number(document.getElementById('set-city-base')?.value),
      cityPerKmFare: Number(document.getElementById('set-city-per-km')?.value),
      cityMinFare: Number(document.getElementById('set-city-min')?.value),
      cityMountainSurcharge: Number(document.getElementById('set-city-mountain')?.value),
      shortTripThresholdKm: Number(document.getElementById('set-short-km')?.value),
      shortTripRewardCount: Number(document.getElementById('set-short-count')?.value),
      shortTripDiscountAmount: Number(document.getElementById('set-short-discount')?.value),
      dispatchWindowSeconds: Number(document.getElementById('set-dispatch-win')?.value),
      reservationLeadMinutes: Number(document.getElementById('set-res-lead')?.value),
    };

    try {
      const res = await fetch('/api/admin/system-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || '儲存系統參數失敗');
        return;
      }
      systemSettingsCache = data.settings;
      await loadSystemSettings(false);
      showCopyTooltip('✅ 系統參數已更新並立即生效');
      if (statusEl) {
        statusEl.textContent = `✅ 已儲存！目前取消違約金為 NT$ ${data.settings.driverCancelPenaltyAmount} / 記 ${data.settings.driverCancelPenaltyPoints} 點`;
        statusEl.classList.remove('hidden');
        setTimeout(() => statusEl.classList.add('hidden'), 3500);
      }
    } catch {
      alert('網路異常，儲存失敗');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  // 初始載入「今日訂單」並預抓目前系統參數（供司機計點確認視窗同步最新金額）
  loadSystemSettings(false);
  activateAdminTab('today');
})();
