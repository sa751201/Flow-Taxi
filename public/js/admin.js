(function () {
  'use strict';

  let customers = [];
  let landmarksCache = [];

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
    { key: 'landmarks', btnId: 'admin-tab-landmarks', panelId: 'admin-panel-landmarks', onOpen: loadLandmarks },
    { key: 'regular', btnId: 'admin-tab-regular', panelId: 'admin-panel-regular', onOpen: loadRegularCustomers },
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

  // 初始載入「今日訂單」
  activateAdminTab('today');
})();
