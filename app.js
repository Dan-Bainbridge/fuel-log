/**
 * Fuel Log — Ultra-Lightweight Snap-and-Log Nutrition PWA (app.js)
 * Talks to your Google Apps Script Web App (Code.gs) with zero OAuth popups.
 */

'use strict';

const KEYS = {
    CONN:    'fl_conn_v1',
    SUMMARY: 'fl_summary_v1',
};

let conn = { apiUrl: '', token: '' };
let currentSummary = null;
let pendingPhoto = null;   // { base64, mimeType, kb, width, height }
let customTimestamp = null; // ISO string if overridden
let lastLoggedEntry = null;
let editingWeight = false;
let lastSyncAtMs = 0;

// ─── Init ────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    loadConn();
    populateSetupFields();
    loadCachedSummary();
    registerServiceWorker();

    if (isConfigured()) {
        refreshSummary(false);
    } else {
        document.getElementById('setup-banner').classList.remove('hidden');
    }
});

// Auto-refresh whenever Android resumes the PWA from background (e.g. next morning or after weigh-in)
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isConfigured()) {
        const staleDate = currentSummary && currentSummary.date !== localDateStr();
        const missingTodayWeight = !currentSummary || !currentSummary.today || currentSummary.today.weight_kg == null;
        const elapsedMs = Date.now() - lastSyncAtMs;
        if (staleDate || (missingTodayWeight && elapsedMs > 60000) || elapsedMs > 180000) {
            refreshSummary(false, missingTodayWeight);
        }
    }
});

function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
}

// ─── Navigation ──────────────────────────────────────────────────────────────

function showPage(name) {
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.getElementById('page-' + name).classList.add('active');
    document.getElementById('nav-' + name).classList.add('active');
    if (name === 'log' && isConfigured()) refreshSummary(false);
}

// ─── Config Storage ──────────────────────────────────────────────────────────

function loadConn() {
    try {
        const raw = localStorage.getItem(KEYS.CONN);
        if (raw) conn = { ...conn, ...JSON.parse(raw) };
    } catch (_) {}
}

function isConfigured() {
    return Boolean(conn.apiUrl && conn.token);
}

function populateSetupFields() {
    document.getElementById('cfg-url').value   = conn.apiUrl || '';
    document.getElementById('cfg-token').value = conn.token  || '';
}

function saveConnectionSettings() {
    conn.apiUrl = document.getElementById('cfg-url').value.trim();
    conn.token  = document.getElementById('cfg-token').value.trim();
    localStorage.setItem(KEYS.CONN, JSON.stringify(conn));
    document.getElementById('setup-banner').classList.toggle('hidden', isConfigured());
    showToast('Connection saved ✓');
    if (isConfigured()) refreshSummary(true);
}

// ─── Local Date / Time Helpers ───────────────────────────────────────────────

function localDateStr(dateObj = new Date()) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function toDatetimeLocalValue(isoOrDate) {
    const d = isoOrDate ? new Date(isoOrDate) : new Date();
    if (isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtClock(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function fmtShortDate(dateStr) {
    if (!dateStr) return '—';
    const parts = dateStr.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });
}

// ─── API Client (CORS-Safe text/plain POST to Apps Script) ───────────────────

async function apiGet(action, params = {}, timeoutMs = 18000) {
    if (!isConfigured()) throw new Error('Configure Apps Script URL & token in Setup first.');
    const qs = new URLSearchParams({ token: conn.token, action, ...params });
    const sep = conn.apiUrl.includes('?') ? '&' : '?';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`${conn.apiUrl}${sep}${qs.toString()}`, {
            method: 'GET',
            redirect: 'follow',
            signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch (_) {
            throw new Error('Server returned non-JSON (check Apps Script deployment access = Anyone).');
        }
        if (!data.ok) throw new Error(data.error || 'Request failed');
        return data;
    } catch (err) {
        if (err.name === 'AbortError') throw new Error('Sync timed out — tap ↻ to retry.');
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

async function apiPost(action, payload = {}, timeoutMs = 30000) {
    if (!isConfigured()) throw new Error('Configure Apps Script URL & token in Setup first.');
    const body = JSON.stringify({ token: conn.token, action, ...payload });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(conn.apiUrl, {
            method: 'POST',
            redirect: 'follow',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body,
            signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch (_) {
            throw new Error('Unexpected server response — please tap Retry.');
        }
        if (!data.ok) throw new Error(data.error || 'Request failed');
        return data;
    } catch (err) {
        if (err.name === 'AbortError') {
            throw new Error('Timed out after 30s (Gemini busy) — photo kept, tap Retry.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

// ─── Summary Sync & UI Rendering ─────────────────────────────────────────────

function loadCachedSummary() {
    try {
        const raw = localStorage.getItem(KEYS.SUMMARY);
        if (raw) {
            const cached = JSON.parse(raw);
            // Don't paint yesterday's totals/weight as if they were today's
            if (cached && cached.date === localDateStr()) {
                currentSummary = cached;
                renderSummary(currentSummary);
            }
        }
    } catch (_) {}
}

async function refreshSummary(showFeedback = false, forceWeightSync = false) {
    const btn = document.getElementById('refresh-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
        const params = { date: localDateStr() };
        if (showFeedback || forceWeightSync) params.sync_weights = '1';
        const res = await apiGet('summary', params, 30000);
        lastSyncAtMs = Date.now();
        applySummary(res.summary);
        if (showFeedback) {
            const w = res.summary && res.summary.today ? res.summary.today.weight_kg : null;
            showToast(w != null ? `Synced ✓ (${w.toFixed(1)} kg)` : 'Synced ✓');
        }
    } catch (err) {
        if (showFeedback) showToast('Sync failed: ' + err.message, 4000);
    } finally {
        btn.disabled = false;
        btn.textContent = '↻';
    }
}

function applySummary(summary) {
    if (!summary) return;
    currentSummary = summary;
    localStorage.setItem(KEYS.SUMMARY, JSON.stringify(summary));
    renderSummary(summary);
}

function renderSummary(s) {
    const cfg = s.config || { calorie_ceiling: 2000, protein_floor_g: 150, carb_target_g: 200 };
    const tot = (s.today && s.today.totals) || { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, meal_count: 0 };

    // Anchor bars
    const capKcal = Number(cfg.calorie_ceiling) || 2000;
    const capP    = Number(cfg.protein_floor_g) || 150;
    const capC    = Number(cfg.carb_target_g)   || 200;

    document.getElementById('tot-kcal').textContent = tot.calories;
    document.getElementById('cap-kcal').textContent = capKcal;
    const rem = capKcal - tot.calories;
    const remEl = document.getElementById('rem-kcal');
    remEl.textContent = rem >= 0 ? `${rem} left` : `${Math.abs(rem)} over`;
    remEl.className = 'kcal-rem' + (rem < 0 ? ' over' : rem < 250 ? ' warn' : '');

    const barKcal = document.getElementById('bar-kcal');
    barKcal.style.width = Math.min(100, (tot.calories / capKcal) * 100) + '%';
    barKcal.classList.toggle('over', tot.calories > capKcal);

    document.getElementById('tot-p').textContent = tot.protein_g;
    document.getElementById('cap-p').textContent = capP;
    document.getElementById('bar-p').style.width = Math.min(100, (tot.protein_g / capP) * 100) + '%';

    document.getElementById('tot-c').textContent = tot.carbs_g;
    document.getElementById('cap-c').textContent = capC;
    document.getElementById('bar-c').style.width = Math.min(100, (tot.carbs_g / capC) * 100) + '%';

    document.getElementById('tot-f').textContent = tot.fat_g;
    document.getElementById('bar-f').style.width = Math.min(100, (tot.fat_g / 70) * 100) + '%';

    // Populate Setup anchor inputs
    document.getElementById('cfg-kcal').value    = capKcal;
    document.getElementById('cfg-protein').value = capP;
    document.getElementById('cfg-carbs').value   = capC;

    // Morning Weigh-In display
    const todayW = s.today ? s.today.weight_kg : null;
    const ws = s.weight_stats || {};
    const inputRow = document.getElementById('weighin-input-row');
    const pill     = document.getElementById('weighin-logged-pill');

    if (todayW !== null && todayW !== undefined && !editingWeight) {
        inputRow.classList.add('hidden');
        pill.classList.remove('hidden');
        let txt = `⚖️ ${todayW.toFixed(1)} kg ✓`;
        if (ws.rolling_7d_kg) txt += ` · 7d avg ${ws.rolling_7d_kg.toFixed(2)}`;
        if (ws.weekly_delta_pct !== null && ws.weekly_delta_pct !== undefined) {
            const sign = ws.weekly_delta_pct >= 0 ? '+' : '';
            txt += ` (${sign}${ws.weekly_delta_pct.toFixed(2)}%/wk)`;
        }
        document.getElementById('weighin-pill-text').textContent = txt;
        document.getElementById('weight-input').value = todayW;
    } else {
        inputRow.classList.remove('hidden');
        pill.classList.add('hidden');
        if (ws.latest && !document.getElementById('weight-input').value) {
            document.getElementById('weight-input').placeholder = ws.latest.weight_kg.toFixed(1);
        }
    }

    // Today's Meals list (Log tab)
    const meals = (s.today && s.today.meals) || [];
    document.getElementById('today-meal-count').textContent = meals.length;
    const listEl = document.getElementById('today-meals-list');
    if (!meals.length) {
        listEl.innerHTML = '<div class="empty-msg">No meals logged today yet.</div>';
    } else {
        listEl.innerHTML = meals.slice().reverse().map(m => `
            <div class="meal-item" onclick='openEditModalById(${JSON.stringify(m.id)})'>
                <div class="meal-item-top">
                    <span class="meal-item-name">${escapeHtml(m.meal)}</span>
                    <span class="meal-item-time">${fmtClock(m.timestamp)}</span>
                </div>
                <div class="meal-item-macros">${m.calories} kcal · P ${m.protein_g}g · C ${m.carbs_g}g · F ${m.fat_g}g</div>
                ${m.notes ? `<div class="meal-item-note">📝 ${escapeHtml(m.notes)}</div>` : ''}
            </div>
        `).join('');
    }

    // 7-Day Trend Table
    const trendSum = document.getElementById('weight-trend-summary');
    if (ws.rolling_7d_kg) {
        const deltaStr = (ws.weekly_delta_kg !== null && ws.weekly_delta_kg !== undefined)
            ? ` · Δ <strong>${ws.weekly_delta_kg >= 0 ? '+' : ''}${ws.weekly_delta_kg.toFixed(2)} kg</strong> (${ws.weekly_delta_pct >= 0 ? '+' : ''}${ws.weekly_delta_pct.toFixed(2)}%/wk)`
            : ' · calibrating (need 2+ weeks for weekly Δ)';
        trendSum.innerHTML = `7d rolling weight: <strong>${ws.rolling_7d_kg.toFixed(2)} kg</strong>${deltaStr}`;
    } else {
        trendSum.innerHTML = 'Log morning weight daily to start your 7-day rolling trend.';
    }

    const tbody = document.getElementById('trend-tbody');
    const days = s.last_7_days || [];
    if (!days.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No history yet</td></tr>';
    } else {
        tbody.innerHTML = days.map(d => {
            const pCls = d.protein_g >= capP ? 'hit-p' : '';
            const kCls = d.calories > capKcal ? 'over-kcal' : '';
            const wTxt = d.weight_kg !== null && d.weight_kg !== undefined ? d.weight_kg.toFixed(1) : '—';
            const kTxt = d.meal_count > 0 ? d.calories : '—';
            const pTxt = d.meal_count > 0 ? d.protein_g + 'g' : '—';
            const cTxt = d.meal_count > 0 ? d.carbs_g + 'g' : '—';
            return `<tr>
                <td>${fmtShortDate(d.date)}</td>
                <td class="${kCls}">${kTxt}</td>
                <td class="${pCls}">${pTxt}</td>
                <td>${cTxt}</td>
                <td>${wTxt}</td>
            </tr>`;
        }).join('');
    }
}

// ─── Photo Capture & Fast Client-Side Resize ─────────────────────────────────

async function handlePhotoSelected(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    hideCaptureError();

    try {
        // 768px @ 0.68 cuts upload payload ~65% (~35-70 KB) for much faster mobile Vision parsing
        const resized = await compressImageToJpeg(file, 768, 0.68);
        pendingPhoto = resized;

        document.getElementById('photo-preview-img').src = resized.dataUrl;
        document.getElementById('photo-meta').textContent = `${resized.width}×${resized.height} · ${resized.kb} KB`;
        document.getElementById('snap-empty-state').classList.add('hidden');
        document.getElementById('photo-preview-wrap').classList.remove('hidden');

        // Focus note box gently so user can drop a 1-line note or immediately hit Log
        document.getElementById('meal-note').focus();
    } catch (err) {
        showCaptureError('Could not read photo: ' + err.message);
    } finally {
        event.target.value = '';
    }
}

function showCaptureError(msg) {
    document.getElementById('capture-error-text').textContent = '⚠️ ' + msg;
    document.getElementById('capture-error').classList.remove('hidden');
}

function hideCaptureError() {
    document.getElementById('capture-error').classList.add('hidden');
}

function clearPhoto() {
    pendingPhoto = null;
    document.getElementById('photo-preview-img').src = '';
    document.getElementById('photo-preview-wrap').classList.add('hidden');
    document.getElementById('snap-empty-state').classList.remove('hidden');
}

function compressImageToJpeg(file, maxDim = 1024, quality = 0.78) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('File read failed'));
        reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('Invalid image'));
            img.onload = () => {
                let w = img.naturalWidth;
                let h = img.naturalHeight;
                if (w > maxDim || h > maxDim) {
                    if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
                    else        { w = Math.round((w * maxDim) / h); h = maxDim; }
                }
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const dataUrl = canvas.toDataURL('image/jpeg', quality);
                const base64 = dataUrl.split(',')[1];
                const kb = Math.round((base64.length * 3) / 4 / 1024);
                resolve({ dataUrl, base64, mimeType: 'image/jpeg', kb, width: w, height: h });
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

// ─── Quick Note & Timestamp Helpers ──────────────────────────────────────────

function appendNote(snippet) {
    const inp = document.getElementById('meal-note');
    const cur = inp.value.trim();
    inp.value = cur ? `${cur}, ${snippet}` : snippet;
    inp.focus();
}

function toggleTimePicker() {
    const row = document.getElementById('time-picker-row');
    const hidden = row.classList.toggle('hidden');
    if (!hidden && !document.getElementById('meal-time').value) {
        document.getElementById('meal-time').value = toDatetimeLocalValue(new Date());
    }
}

function onCustomTimeChange() {
    const val = document.getElementById('meal-time').value;
    if (!val) { resetMealTime(); return; }
    const d = new Date(val);
    if (!isNaN(d.getTime())) {
        customTimestamp = d.toISOString();
        document.getElementById('time-chip').textContent = '🕒 ' + fmtClock(customTimestamp);
    }
}

function resetMealTime() {
    customTimestamp = null;
    document.getElementById('meal-time').value = '';
    document.getElementById('time-chip').textContent = '🕒 Now';
    document.getElementById('time-picker-row').classList.add('hidden');
}

// ─── Core Action: Analyze & Log Meal ─────────────────────────────────────────

async function handleAnalyzeAndLog() {
    if (!isConfigured()) {
        showToast('Set up your Apps Script URL & token first');
        showPage('setup');
        return;
    }

    hideCaptureError();
    const note = document.getElementById('meal-note').value.trim();
    if (!pendingPhoto && !note) {
        showCaptureError('Snap a meal photo or type a quick note first.');
        return;
    }

    const btn = document.getElementById('log-meal-btn');
    btn.disabled = true;
    const baseLabel = pendingPhoto ? '⏳ Analyzing photo' : '⏳ Estimating macros';
    let elapsed = 0;
    btn.textContent = `${baseLabel}…`;
    const tick = setInterval(() => {
        elapsed += 1;
        btn.textContent = `${baseLabel}… (${elapsed}s)`;
    }, 1000);

    try {
        const ts = customTimestamp || new Date().toISOString();
        const dtLocal = customTimestamp ? localDateStr(new Date(customTimestamp)) : localDateStr();

        const res = await apiPost('log_meal', {
            image_base64: pendingPhoto ? pendingPhoto.base64 : '',
            mime_type:    pendingPhoto ? pendingPhoto.mimeType : '',
            notes:        note,
            auto_analyze: true,
            timestamp:    ts,
            local_date:   dtLocal,
        }, 30000);

        // Clear capture UI for next meal
        clearPhoto();
        document.getElementById('meal-note').value = '';
        resetMealTime();

        applySummary(res.summary);
        showLastLoggedCard(res.entry);
        showToast(`Logged ${res.entry.calories} kcal ✓`);

    } catch (err) {
        // Keep photo & note intact so user can tap Retry without retaking the photo
        showCaptureError(err.message || 'Unknown error — tap Retry.');
        showToast('Parse failed — see error below', 3500);
    } finally {
        clearInterval(tick);
        btn.disabled = false;
        btn.textContent = '⚡ Analyze & Log';
    }
}

function showLastLoggedCard(entry) {
    if (!entry) return;
    lastLoggedEntry = entry;
    document.getElementById('res-badge').textContent = `✓ Logged (${entry.confidence || 'ok'})`;
    document.getElementById('res-time').textContent  = fmtClock(entry.timestamp);
    document.getElementById('res-meal').textContent  = entry.meal;
    document.getElementById('res-macros').textContent =
        `${entry.calories} kcal · P ${entry.protein_g}g · C ${entry.carbs_g}g · F ${entry.fat_g}g`;
    document.getElementById('res-reasoning').textContent =
        entry.reasoning || (entry.notes ? `Note: ${entry.notes}` : '');
    document.getElementById('last-logged-card').classList.remove('hidden');
}

// ─── Morning Weigh-In ────────────────────────────────────────────────────────

function toggleWeightEdit() {
    editingWeight = true;
    document.getElementById('weighin-logged-pill').classList.add('hidden');
    document.getElementById('weighin-input-row').classList.remove('hidden');
    const inp = document.getElementById('weight-input');
    inp.focus();
    inp.select();
}

async function handleLogWeight() {
    if (!isConfigured()) {
        showToast('Configure Setup first');
        showPage('setup');
        return;
    }
    const raw = document.getElementById('weight-input').value.trim();
    const kg = parseFloat(raw);
    if (isNaN(kg) || kg < 35 || kg > 200) {
        showToast('Enter weight in kg (e.g. 73.1)');
        return;
    }

    const btn = document.getElementById('weight-save-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
        const res = await apiPost('log_weight', {
            date: localDateStr(),
            weight_kg: kg,
        });
        editingWeight = false;
        applySummary(res.summary);
        showToast(`Logged ${kg.toFixed(1)} kg ✓`);
    } catch (err) {
        showToast('Weigh-in failed: ' + err.message, 4000);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Log';
    }
}

// ─── Edit / Manual / Delete Meal Modal ───────────────────────────────────────

function openEditModalById(id) {
    const meals = (currentSummary && currentSummary.today && currentSummary.today.meals) || [];
    const entry = meals.find(m => m.id === id);
    if (entry) openEditModal(entry);
}

function openEditModal(entry) {
    if (!entry) return;
    document.getElementById('modal-title').textContent = 'Edit Meal';
    document.getElementById('edit-id').value    = entry.id || '';
    document.getElementById('edit-meal').value  = entry.meal || '';
    document.getElementById('edit-kcal').value  = entry.calories ?? 0;
    document.getElementById('edit-p').value     = entry.protein_g ?? 0;
    document.getElementById('edit-c').value     = entry.carbs_g ?? 0;
    document.getElementById('edit-f').value     = entry.fat_g ?? 0;
    document.getElementById('edit-time').value  = toDatetimeLocalValue(entry.timestamp);
    document.getElementById('edit-notes').value = entry.notes || '';
    document.getElementById('modal-del-btn').classList.remove('hidden');
    document.getElementById('edit-modal').classList.remove('hidden');
}

function openManualAddModal() {
    document.getElementById('modal-title').textContent = 'Manual Meal Entry';
    document.getElementById('edit-id').value    = '';
    document.getElementById('edit-meal').value  = '';
    document.getElementById('edit-kcal').value  = '';
    document.getElementById('edit-p').value     = '';
    document.getElementById('edit-c').value     = '';
    document.getElementById('edit-f').value     = '';
    document.getElementById('edit-time').value  = toDatetimeLocalValue(new Date());
    document.getElementById('edit-notes').value = '';
    document.getElementById('modal-del-btn').classList.add('hidden');
    document.getElementById('edit-modal').classList.remove('hidden');
}

function closeEditModal() {
    document.getElementById('edit-modal').classList.add('hidden');
}

async function handleSaveModal() {
    const id = document.getElementById('edit-id').value.trim();
    const timeVal = document.getElementById('edit-time').value;
    const tsDate = timeVal ? new Date(timeVal) : new Date();
    const payload = {
        id,
        meal:       document.getElementById('edit-meal').value.trim() || 'Meal',
        calories:   Number(document.getElementById('edit-kcal').value) || 0,
        protein_g:  Number(document.getElementById('edit-p').value) || 0,
        carbs_g:    Number(document.getElementById('edit-c').value) || 0,
        fat_g:      Number(document.getElementById('edit-f').value) || 0,
        notes:      document.getElementById('edit-notes').value.trim(),
        timestamp:  tsDate.toISOString(),
        local_date: localDateStr(tsDate),
        auto_analyze: false,
        source:     'manual',
    };

    const btn = document.getElementById('modal-save-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
        const res = await apiPost(id ? 'update_meal' : 'log_meal', payload);
        applySummary(res.summary);
        if (lastLoggedEntry && res.entry && lastLoggedEntry.id === res.entry.id) {
            showLastLoggedCard(res.entry);
        }
        closeEditModal();
        showToast(id ? 'Meal updated ✓' : 'Meal logged ✓');
    } catch (err) {
        showToast('Save failed: ' + err.message, 4000);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Save';
    }
}

async function handleDeleteFromModal() {
    const id = document.getElementById('edit-id').value.trim();
    if (!id) return;
    await handleDeleteMeal(id, false);
    closeEditModal();
}

async function handleDeleteMeal(id, hideCard = false) {
    if (!id) return;
    try {
        const res = await apiPost('delete_meal', { id, local_date: localDateStr() });
        applySummary(res.summary);
        if (hideCard || (lastLoggedEntry && lastLoggedEntry.id === id)) {
            lastLoggedEntry = null;
            document.getElementById('last-logged-card').classList.add('hidden');
        }
        showToast('Meal removed');
    } catch (err) {
        showToast('Delete failed: ' + err.message, 4000);
    }
}

// ─── Setup Actions ───────────────────────────────────────────────────────────

async function testConnection() {
    saveConnectionSettings();
    const box = document.getElementById('conn-status');
    const btn = document.getElementById('test-conn-btn');
    btn.disabled = true;
    box.className = 'conn-status';
    box.textContent = 'Testing connection…';
    box.classList.remove('hidden');

    try {
        const res = await apiGet('ping');
        const keyMsg = res.has_gemini_key ? `Gemini ready (${res.model})` : '⚠️ GEMINI_API_KEY missing in Apps Script Properties';
        box.className = 'conn-status ' + (res.has_gemini_key ? 'ok' : 'err');
        box.textContent = `✓ Connected · ${keyMsg}`;
    } catch (err) {
        box.className = 'conn-status err';
        box.textContent = '✕ ' + err.message;
    } finally {
        btn.disabled = false;
    }
}

async function saveMacroAnchors() {
    const btn = document.getElementById('save-anchors-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
        const res = await apiPost('update_config', {
            local_date: localDateStr(),
            config: {
                calorie_ceiling: Number(document.getElementById('cfg-kcal').value) || 2000,
                protein_floor_g: Number(document.getElementById('cfg-protein').value) || 150,
                carb_target_g:   Number(document.getElementById('cfg-carbs').value) || 200,
            },
        });
        applySummary(res.summary);
        showToast('Anchors updated in Sheet ✓');
    } catch (err) {
        showToast('Update failed: ' + err.message, 4000);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Update Anchors in Sheet';
    }
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function showToast(msg, ms = 2500) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
