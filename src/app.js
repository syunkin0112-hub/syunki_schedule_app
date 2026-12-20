import {
  WEEKDAYS, HOBBY_COLORS, id, localDateKey, localDateTimeValue, dateFromKey,
  weekDates, formatDate, parseMinutes, durationMinutes, formatDuration, formatShortDuration, timeLabel,
  plansForDate, recordsForRange, rangeForPeriod,
  buildChatGPTText, safeText, escapeAttr,
} from './domain.js';
import { createRepository, createEmptyRecord } from './repository.js';
import { SupabaseGateway, readCloudConfig, writeCloudConfig, cloudHasData, combineInitialStates } from './supabase.js';

const repo = createRepository();
let state = repo.load();
let cloudConfig = readCloudConfig();
let cloudGateway = null;
let cloudSyncTimer = null;
let cloudSyncing = false;
let cloudSyncQueued = false;
let stateRevision = 0;
let pendingCloudSetup = null;
let view = 'home';
try {
  const refreshedView = sessionStorage.getItem('yohaku.refresh-view');
  sessionStorage.removeItem('yohaku.refresh-view');
  if (['home', 'schedule', 'history', 'gallery', 'reports', 'settings'].includes(refreshedView)) view = refreshedView;
} catch {}
let weekOffset = 0;
let reportPeriod = 'week';
let reportOffset = 0;
let historyActivityFilter = 'all';
let galleryFilter = 'all';
let toastTimer;
let installPrompt = null;
const imageUrls = new Map();
const SYNC_STATUS_KEY = 'yohaku.sync-status.';
let syncStatus = { phase: 'idle', lastSuccess: '', error: '' };
function loadSyncStatus(userId) {
  try { return JSON.parse(localStorage.getItem(SYNC_STATUS_KEY + userId) || '{}'); } catch { return {}; }
}
function saveSyncStatus(userId, patch) {
  syncStatus = { phase: 'idle', lastSuccess: '', error: '', ...loadSyncStatus(userId), ...patch };
  try { localStorage.setItem(SYNC_STATUS_KEY + userId, JSON.stringify({ lastSuccess: syncStatus.lastSuccess, error: syncStatus.error, phase: syncStatus.phase })); } catch {}
}
function syncStatusMarkup(userId) {
  const saved = loadSyncStatus(userId);
  const current = saved;
  const last = saved.lastSuccess ? new Date(saved.lastSuccess).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }) : 'まだ記録されていません';
  const labels = { syncing: '同期中', pending: '同期待ち', error: '同期に失敗', success: '同期済み' };
  const status = !navigator.onLine ? 'オフライン' : current.phase === 'syncing' && !cloudSyncing ? '再同期待ち' : labels[current.phase] || '同期状況を確認してください';
  return `<div class="setting-row"><div><div class="setting-label">最終同期</div><div class="setting-desc">${safeText(last)}</div><div class="setting-desc">状態 · ${safeText(status)}</div>${current.error ? `<div class="setting-desc" role="status">同期できませんでした。接続を確認して再試行してください。<br>${safeText(current.error)}</div>` : ''}</div></div>`;
}
const appRoot = document.querySelector('#app');
const modalRoot = document.querySelector('#modal-root');
const LOCAL_OWNER_KEY = 'yohaku.local.cloud-owner';
let appUnlocked = false;
let loginBusy = false;
let loginMessage = '';
function loginMarkup() {
  return `<main class="login-screen"><section class="login-card">
    <div class="login-brand"><span class="brand-mark">${MOON_ICON}</span><div><strong>余白</strong><div class="brand-sub">FREE TIME JOURNAL</div></div></div>
    <h1>ログイン</h1><p class="welcome-copy">許可されたアカウントでログインしてください。</p>
    <form id="owner-login-form"><div class="field"><label for="owner-email">メールアドレス</label><input id="owner-email" name="email" type="email" autocomplete="username" required></div>
    <div class="field"><label for="owner-password">パスワード</label><input id="owner-password" name="password" type="password" autocomplete="current-password" required></div>
    <details class="login-connection" ${cloudConfig ? '' : 'open'}><summary>初回の接続設定</summary>
      <div class="field"><label for="owner-url">Supabase Project URL</label><input id="owner-url" name="url" type="url" required value="${escapeAttr(cloudConfig?.url || '')}" placeholder="https://your-project.supabase.co"></div>
      <div class="field"><label for="owner-key">公開用 publishable / anon key</label><input id="owner-key" name="anonKey" required value="${escapeAttr(cloudConfig?.anonKey || '')}" autocomplete="off"><div class="field-hint">Secret / service_role key は入力しないでください。</div></div>
    </details>
    ${loginMessage ? `<p class="login-error" role="alert">${safeText(loginMessage)}</p>` : ''}
    <button class="button primary" type="submit" ${loginBusy ? 'disabled' : ''}>${loginBusy ? '確認中…' : 'ログイン'}</button></form>
  </section></main>`;
}
async function verifyOwner(gateway) {
  try {
    await gateway.request('/auth/v1/user');
  } catch (error) {
    if (error.status !== 401 || !gateway.session?.refresh_token) throw error;
    await gateway.refreshSession();
    await gateway.request('/auth/v1/user');
  }
  const allowed = await gateway.request('/rest/v1/rpc/yohaku_access_allowed', { method: 'POST', body: {} });
  if (allowed !== true) throw new Error('このアカウントには余白へのアクセスが許可されていません。');
}
async function ownerLogin(form) {
  if (loginBusy || !form.reportValidity()) return;
  const data = new FormData(form);
  loginBusy = true;
  form.querySelector('button[type="submit"]').disabled = true;
  let gateway;
  try {
    gateway = new SupabaseGateway({ url: data.get('url'), anonKey: data.get('anonKey') }, { persistSession: false });
    await gateway.signIn(String(data.get('email')).trim(), String(data.get('password')));
    await verifyOwner(gateway);
    const userId = gateway.session.user.id;
    const previousOwner = localCloudOwner();
    if (previousOwner && previousOwner !== userId && cloudHasData(repo.load())) {
      throw new Error('この端末には別のアカウントの記録が残っています。記録を保護するためログインを中止しました。');
    }
    const remote = await gateway.pullState(repo);
    const local = repo.load();
    cloudConfig = gateway.config;
    writeCloudConfig(cloudConfig);
    cloudGateway = gateway;
    appUnlocked = true;
    loginMessage = '';
    const hasSnapshot = Boolean(readCloudSnapshot(userId));
    if (!hasSnapshot && cloudHasData(local) && cloudHasData(remote)) {
      render();
      initialCloudChoice(remote, gateway);
      return;
    }
    if (!hasSnapshot && !cloudHasData(local)) {
      state = remote;
      repo.save(state);
    } else state = local;
    setLocalCloudOwner(userId);
    if (!hasSnapshot) writeCloudSnapshot(userId, remote);
    render();
    if (navigator.onLine) await syncCloud({ manual: false });
  } catch (error) {
    gateway?.saveSession(null);
    cloudGateway = null;
    appUnlocked = false;
    loginMessage = error.message?.includes('yohaku_access_allowed') ? '本人専用のSQL設定が必要です。管理者の設定を確認してください。' : error.message === 'Invalid login credentials' ? 'メールアドレスまたはパスワードを確認してください。' : error.message || 'ログインできませんでした。';
    render();
  } finally {
    loginBusy = false;
    if (!appUnlocked) render();
  }
}


try { if (cloudConfig) cloudGateway = new SupabaseGateway(cloudConfig, { persistSession: false }); } catch { cloudGateway = null; }
function cloneState(value) { return JSON.parse(JSON.stringify(value)); }
function reconcileConcurrentEdits(inFlightLocal, currentLocal, syncedRemote) {
  const result = combineInitialStates(currentLocal, syncedRemote);
  for (const key of ['hobbies', 'scheduleRules', 'scheduleExceptions', 'records', 'media']) {
    const currentIds = new Set(currentLocal[key].map((item) => item.id));
    const deletedDuringSync = new Set(inFlightLocal[key].filter((item) => !currentIds.has(item.id)).map((item) => item.id));
    if (deletedDuringSync.size) result[key] = result[key].filter((item) => !deletedDuringSync.has(item.id));
  }
  return result;
}
function snapshotStorageKey(userId) { return `yohaku.supabase.snapshot.${userId}`; }
function readCloudSnapshot(userId) {
  try { return JSON.parse(localStorage.getItem(snapshotStorageKey(userId)) || 'null'); }
  catch { return null; }
}
function writeCloudSnapshot(userId, value) {
  try { localStorage.setItem(snapshotStorageKey(userId), JSON.stringify(value)); }
  catch { showToast('同期の基準データを保存できませんでした。バックアップを書き出してください。'); }
}
function localCloudOwner() { return localStorage.getItem(LOCAL_OWNER_KEY) || ''; }
function setLocalCloudOwner(userId) { localStorage.setItem(LOCAL_OWNER_KEY, userId); }

const NAV = [
  ['home', 'ホーム', '⌂'], ['schedule', '週間予定', '▦'], ['history', '活動記録', '◷'],
  ['gallery', 'ギャラリー', '▧'], ['reports', 'レポート', '◩'], ['settings', '設定', '⚙'],
];
function navLineIcon(paths) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
const MOON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.8 8.8 0 0 1 9.8 3.5a8.9 8.9 0 1 0 10.7 10.7Z"/><path d="M17 3v4m-2-2h4"/></svg>';
const NAV_ICONS = {
  home: navLineIcon('<path d="M3 10.5 12 3l9 7.5M5.5 9v10a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9"/><path d="M9.5 21v-7a1.5 1.5 0 0 1 1.5-1.5h2a1.5 1.5 0 0 1 1.5 1.5v7"/>'),
  history: navLineIcon('<rect x="5" y="5" width="14" height="16" rx="2.5"/><rect x="9" y="3" width="6" height="4" rx="1.5"/><path d="M9 11h6m-6 4h6m-6 3h3"/>'),
  settings: navLineIcon('<path d="M19.2 9.91L21.36 10.37L21.36 13.63L19.2 14.09L18.57 15.61L19.77 17.46L17.46 19.77L15.61 18.57L14.09 19.2L13.63 21.36L10.37 21.36L9.91 19.2L8.39 18.57L6.54 19.77L4.23 17.46L5.43 15.61L4.8 14.09L2.64 13.63L2.64 10.37L4.8 9.91L5.43 8.39L4.23 6.54L6.54 4.23L8.39 5.43L9.91 4.8L10.37 2.64L13.63 2.64L14.09 4.8L15.61 5.43L17.46 4.23L19.77 6.54L18.57 8.39Z"/><circle cx="12" cy="12" r="3"/>'),
  schedule: navLineIcon('<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 9h18m-13 3h3l-2 2h1a1.6 1.6 0 0 1 0 3.2H8m6-4 1.5-1.2v5.2"/>'),
  gallery: navLineIcon('<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.5"/><path d="m4 17 5-5 3.5 3.5 3-3 4.5 4.5"/>'),
  reports: navLineIcon('<path d="M12 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3M8 3v18m3-13h4m-4 4h2m0 7 1-4 6-6 3 3-6 6-4 1Zm6-8 3 3"/>'),
};

const CLOCK_ICON = navLineIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>');
const DAY_CHECK_ICON = navLineIcon('<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 9h18m-13 6 2.5 2.5L16 12"/>');

const CATEGORY_LABELS = { blender: 'Blender', icono: 'icono', game: 'ゲーム', chatgpt: 'ChatGPT', book: '本', photo: '写真', other: 'その他' };
const CATEGORY_ICONS = { blender: '◈', icono: '✳', game: '⌘', chatgpt: '✧', book: '▤', photo: '◌', other: '✦' };

function hobbyById(hobbyId) { return state.hobbies.find((hobby) => hobby.id === hobbyId); }
function hobbyName(hobbyId) { return hobbyById(hobbyId)?.name || '自由時間'; }
function activityCategoryForPlan(plan) {
  if (CATEGORY_LABELS[plan?.activityCategory]) return plan.activityCategory;
  const legacyName = hobbyById(plan?.hobbyId)?.name?.trim().toLocaleLowerCase();
  return Object.entries(CATEGORY_LABELS).find(([key, label]) => key === legacyName || label.toLocaleLowerCase() === legacyName)?.[0] || '';
}
function activityCategoryName(plan) {
  const category = activityCategoryForPlan(plan);
  return CATEGORY_LABELS[category] || (plan?.hobbyId ? hobbyName(plan.hobbyId) : '未分類');
}
function activityCategoryForRecord(record) {
  if (CATEGORY_LABELS[record?.activityCategory]) return record.activityCategory;
  const savedName = String(record?.activityCategory || '').trim().toLocaleLowerCase();
  const savedCategory = Object.entries(CATEGORY_LABELS).find(([key, label]) => key === savedName || label.toLocaleLowerCase() === savedName)?.[0];
  if (savedCategory) return savedCategory;
  const legacyName = hobbyById(record?.hobbyId)?.name?.trim().toLocaleLowerCase();
  const legacyCategory = Object.entries(CATEGORY_LABELS).find(([key, label]) => key === legacyName || label.toLocaleLowerCase() === legacyName)?.[0];
  if (legacyCategory || record?.hobbyId) return legacyCategory || '';
  const photoCategories = [...new Set((record?.mediaIds || []).map((mediaId) => getMedia(mediaId)?.category).filter((category) => CATEGORY_LABELS[category]))];
  if (photoCategories.length === 1 && !['photo', 'other'].includes(photoCategories[0])) return photoCategories[0];
  if (/\bchatgpt\b/i.test(record?.title || '')) return 'chatgpt';
  return '';
}
function activityCategoryNameForRecord(record) {
  const category = activityCategoryForRecord(record);
  return CATEGORY_LABELS[category] || (record?.hobbyId ? hobbyName(record.hobbyId) : '未分類');
}
function categoryKeyForRecord(record) {
  return activityCategoryForRecord(record) || (record?.hobbyId ? `legacy:${record.hobbyId}` : '__none__');
}
function categoryNameForKey(key) {
  if (key === '__none__') return '未分類';
  if (key.startsWith('legacy:')) return hobbyName(key.slice(7));
  return CATEGORY_LABELS[key] || 'その他';
}
function categoryColorForKey(key) {
  if (key.startsWith('legacy:')) return hobbyColor(key.slice(7));
  const index = Object.keys(CATEGORY_LABELS).indexOf(key);
  return index >= 0 ? HOBBY_COLORS[index % HOBBY_COLORS.length] : '#a58aff';
}
function groupRecordsByActivityCategory(records) {
  const groups = new Map();
  for (const record of records || []) {
    const key = categoryKeyForRecord(record);
    const group = groups.get(key) || { count: 0, minutes: 0 };
    group.count += 1;
    group.minutes += durationMinutes(record);
    groups.set(key, group);
  }
  return groups;
}
function activityCategoryOptions(selected = '') {
  return `<option value="">選択してください（任意）</option>${Object.entries(CATEGORY_LABELS).map(([key, label]) => `<option value="${key}" ${selected === key ? 'selected' : ''}>${label}</option>`).join('')}`;
}
function photoCategorySelection(record) {
  const categories = [...new Set((record?.mediaIds || []).map((mediaId) => {
    const category = getMedia(mediaId)?.category || 'photo';
    return CATEGORY_LABELS[category] ? category : 'other';
  }))];
  if (!categories.length) return { value: 'photo', mixed: false };
  return categories.length === 1 ? { value: categories[0], mixed: false } : { value: '', mixed: true };
}
function photoCategoryOptions(record) {
  const selection = photoCategorySelection(record);
  const placeholder = selection.mixed ? '複数の分類（選択すると全写真を変更）' : '写真の分類を選択';
  return `<option value="" ${selection.mixed ? 'selected' : ''}>${placeholder}</option>${Object.entries(CATEGORY_LABELS).map(([key, label]) => `<option value="${key}" ${selection.value === key ? 'selected' : ''}>${label}</option>`).join('')}`;
}
function hobbyColor(hobbyId) {
  const color = hobbyById(hobbyId)?.color || '#a58aff';
  return /^#[0-9a-f]{6}$/i.test(color) ? color : '#a58aff';
}
function getMedia(mediaId) { return state.media.find((media) => media.id === mediaId); }
function sortRecords(records = state.records) { return [...records].sort((a, b) => new Date(b.startedAt || b.createdAt) - new Date(a.startedAt || a.createdAt)); }
function todayPlans() { return plansForDate(new Date(), state.scheduleRules, state.scheduleExceptions); }
function weekRange(offset = 0) {
  const days = weekDates(new Date(), offset);
  const start = days[0];
  const end = new Date(days[6]); end.setDate(end.getDate() + 1);
  return { days, start, end, records: recordsForRange(state.records, localDateKey(start), localDateKey(end)) };
}

function navMarkup(mobile = false) {
  return `<nav class="${mobile ? 'mobile-nav' : 'nav-list'}" aria-label="メインナビゲーション">${NAV.map(([key, label, icon]) => `
    <button class="nav-item ${view === key ? 'active' : ''}" data-view="${key}" aria-label="${label}" ${view === key ? 'aria-current="page"' : ''}>
      <span class="nav-icon" aria-hidden="true">${NAV_ICONS[key] || icon}</span><span class="nav-text">${label}</span>
    </button>`).join('')}</nav>`;
}

function shell(content) {
  const current = NAV.find(([key]) => key === view);
  const today = new Date();
  return `<div class="app-shell">
    <aside class="sidebar">
      <div class="brand"><span class="brand-mark" aria-hidden="true">${MOON_ICON}</span><div class="brand-copy"><div class="brand-name">余白</div><div class="brand-sub">FREE TIME JOURNAL</div></div></div>
      <div class="nav-label">WORKSPACE</div>
      ${navMarkup()}
      <div class="sidebar-bottom"><div class="side-note"><div class="side-note-kicker">A LITTLE SPACE</div><p>好きなことに使った時間は、きっと明日の自分をつくる。</p><button data-view="reports">今週を振り返る　↗</button></div><div class="side-footer"><span class="status-dot"></span><span>${cloudGateway?.session?.user?.id ? 'クラウド同期中' : 'このブラウザーに保存中'}</span></div></div>
    </aside>
    <main class="main-area">
      <header class="topbar"><div class="topbar-left"><div><div class="page-kicker">YOUR PERSONAL SPACE</div><div class="page-title">${current?.[1] || 'ホーム'}</div></div></div><div class="topbar-actions"><span class="date-chip">${safeText(formatDate(today, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }))}</span><span class="avatar">Y</span></div></header>
      <div class="content">${content}</div>
    </main>
    ${navMarkup(true)}
  </div><div class="toast" id="toast" role="status"></div>`;
}

function emptyState(icon, title, copy, action = '') {
  return `<div class="empty-state"><span class="empty-glyph" aria-hidden="true">${icon}</span><p>${safeText(title)}</p><small>${safeText(copy)}</small>${action ? `<div class="spacer-8"></div>${action}` : ''}</div>`;
}

function statCard(label, value, unit, foot, glyph) {
  return `<div class="stat-card"><div class="stat-label">${glyph}　${label}</div><div class="stat-value">${value}<small>${unit}</small></div><div class="stat-foot">${foot}</div></div>`;
}

function planRow(plan, dateKey = localDateKey()) {
  const time = plan.isFreeDay ? '—' : plan.startTime ? `${timeLabel(plan.startTime)}${plan.endTime ? ` – ${timeLabel(plan.endTime)}` : ''}` : '時間未定';
  const meta = plan.isFreeDay ? '予定を入れず、好きな時間に' : `${activityCategoryName(plan)}${plan.isOverride ? ' · この日の変更' : ''}`;
  return `<div class="schedule-item" data-edit-plan="${escapeAttr(plan.id)}" data-plan-date="${escapeAttr(dateKey)}">
    <div class="schedule-time">${safeText(time)}<small>${plan.repeat === 'weekly' ? '毎週' : 'この日'}</small></div>
    <div class="schedule-line" style="background:${escapeAttr(hobbyColor(plan.hobbyId))}"></div>
    <div><div class="schedule-name">${safeText(plan.title || '自由日')}</div><div class="schedule-meta">${safeText(meta)}</div></div>
    <button class="icon-btn" data-plan-menu="${escapeAttr(plan.id)}" data-plan-date="${escapeAttr(dateKey)}" aria-label="予定を編集">···</button>
  </div>`;
}

function dashboard() {
  const now = new Date();
  const plans = todayPlans();
  const { days, records } = weekRange(0);
  const hours = records.reduce((sum, record) => sum + durationMinutes(record), 0);
  const activityDays = new Set(records.map((record) => localDateKey(new Date(record.startedAt)))).size;
  const allMinutes = days.map((day) => state.records.filter((record) => localDateKey(new Date(record.startedAt)) === localDateKey(day)).reduce((sum, record) => sum + durationMinutes(record), 0));
  const max = Math.max(240, ...allMinutes);
  const recent = sortRecords().slice(0, 4);
  const categoryCounts = groupRecordsByActivityCategory(records);
  const categoryRows = [...categoryCounts.entries()].sort((a, b) => b[1].minutes - a[1].minutes).slice(0, 5);
  const firstName = localStorage.getItem('yohaku.displayName') || '';
  return `<div class="welcome-row"><div><div class="eyebrow">${safeText(formatDate(now, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }))} · ${WEEKDAYS[now.getDay()]}DAY</div><h1>${firstName ? `${safeText(firstName)}さん、` : ''}今夜は何を楽しむ？</h1><p class="welcome-copy">自分のための時間を、少しずつ積み重ねていこう。</p></div><button class="button primary record-quick-action" data-action="new-record">${navLineIcon('<path d="M12 5v14M5 12h14"/>')}<span>活動を記録</span></button></div>
    <section class="stats-grid">
      ${statCard('今週の活動時間', formatDuration(hours), '', hours ? 'いい時間を過ごせています' : '今週の記録を始めましょう', CLOCK_ICON)}
      ${statCard('活動した日', String(activityDays), '日', `今週 ${activityDays} / 7 日`, DAY_CHECK_ICON)}
      ${statCard('活動回数', String(records.length), '回', 'ひとつずつ記録に残す', NAV_ICONS.history)}
      ${statCard('今週の予定', String(days.reduce((sum, day) => sum + plansForDate(day, state.scheduleRules, state.scheduleExceptions).filter((plan) => !plan.isFreeDay).length, 0)), '件', `${plans.filter((plan) => plan.isFreeDay).length ? '今日は自由日です' : '今日の予定を確認'}`, NAV_ICONS.schedule)}
    </section>
    <div class="dashboard-grid">
      <div class="column">
        <section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">今日の予定</h2><p class="panel-subtitle">${safeText(formatDate(now, { month: 'long', day: 'numeric', weekday: 'long' }))}</p></div><button class="text-link" data-view="schedule">週間予定を見る <span>↗</span></button></div>
          ${plans.length ? `<div class="schedule-list">${plans.map((plan) => planRow(plan, localDateKey(now))).join('')}</div>` : emptyState(MOON_ICON, '今日はまだ予定なし', '予定を組むのも、自由に過ごすのもあなた次第。', '<button class="button small" data-action="new-plan" data-date="' + localDateKey(now) + '">＋ 予定を追加</button>')}
          ${plans.length ? '<div class="spacer-8"></div><button class="button small" data-action="new-record">今日の活動を記録する　↗</button>' : ''}
        </section>
        <section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">今週のリズム</h2><p class="panel-subtitle">活動時間の推移</p></div><span class="tag">今週</span></div>
          <div class="week-bars">${days.map((day, index) => `<div class="week-col ${localDateKey(day) === localDateKey(now) ? 'today' : ''}"><div class="bar-hours">${allMinutes[index] ? formatShortDuration(allMinutes[index]) : '—'}</div><div class="bar-track"><div class="bar-fill" style="height:${Math.max(allMinutes[index] ? 8 : 3, Math.round(allMinutes[index] / max * 78))}px"></div></div><div class="bar-day">${WEEKDAYS[day.getDay()]}</div></div>`).join('')}</div>
        </section>
      </div>
      <div class="column">
        <section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">活動内容の内訳</h2><p class="panel-subtitle">今週、時間を使ったこと</p></div></div>
          ${categoryRows.length ? `<div class="hobby-list">${categoryRows.map(([categoryKey, value]) => `<div class="hobby-row"><span class="hobby-dot" style="background:${escapeAttr(categoryColorForKey(categoryKey))}"></span><span class="hobby-name">${safeText(categoryNameForKey(categoryKey))}</span><span class="hobby-count">${formatDuration(value.minutes)}</span></div>`).join('')}</div>` : `<div class="muted" style="font-size:10px;line-height:1.8">活動を記録すると、活動内容ごとの時間がここに表示されます。</div>`}
        </section>
        <section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">最近の活動</h2><p class="panel-subtitle">あなたの小さな積み重ね</p></div><button class="text-link" data-view="history">すべて見る ↗</button></div>
          ${recent.length ? `<div class="recent-list">${recent.map((record) => recentRecordMarkup(record)).join('')}</div>` : emptyState(NAV_ICONS.history, '最初の記録をつけよう', '活動した時間が、あなただけの記録になっていきます。', '<button class="button small" data-action="new-record">記録をつける</button>')}
        </section>
      </div>
    </div>`;
}

function recentRecordMarkup(record) {
  const date = new Date(record.startedAt);
  const image = (record.mediaIds || []).find((mediaId) => getMedia(mediaId));
  return `<div class="recent-row" data-record-detail="${escapeAttr(record.id)}"><div class="recent-art">${image ? `<img data-media-image="${escapeAttr(image)}" alt="活動の写真" />` : NAV_ICONS.history}</div><div><div class="recent-title">${safeText(record.title)}</div><div class="recent-meta">${safeText(formatDate(date, { month: 'short', day: 'numeric' }))} · ${safeText(activityCategoryNameForRecord(record))}</div></div><div class="recent-duration">${record.isDraft ? '一時保存' : formatDuration(durationMinutes(record))}</div></div>`;
}

function schedulePage() {
  const days = weekDates(new Date(), weekOffset);
  const start = days[0];
  const end = new Date(days[6]);
  const label = `${start.getFullYear()}年 ${start.getMonth() + 1}月 ${start.getDate()}日 – ${end.getMonth() + 1}月 ${end.getDate()}日`;
  return `<div class="section-heading"><div><div class="eyebrow">PLAN YOUR EVENINGS</div><h1>週間予定</h1><p class="welcome-copy">繰り返しの予定も、その日だけの予定も。</p></div><div class="section-actions"><div class="week-nav"><button class="icon-btn" data-action="week-prev" aria-label="前の週">‹</button><span class="week-label">${safeText(label)}</span><button class="icon-btn" data-action="week-next" aria-label="次の週">›</button><button class="button small" data-action="week-today">今週</button></div><button class="button primary" data-action="new-plan" data-date="${localDateKey(days[0])}">＋ 予定を追加</button></div></div>
    <div class="week-grid">${days.map((date) => {
      const key = localDateKey(date);
      const plans = plansForDate(date, state.scheduleRules, state.scheduleExceptions);
      const free = plans.some((plan) => plan.isFreeDay);
      return `<section class="day-card ${key === localDateKey() ? 'is-today' : ''}"><div class="day-card-head"><div class="day-name">${WEEKDAYS[date.getDay()]}${key === localDateKey() ? ' · 今日' : ''}</div><div class="day-number">${date.getDate()}</div></div><div class="day-events">${plans.filter((plan) => !plan.isFreeDay).map((plan) => `<div class="day-event" data-edit-plan="${escapeAttr(plan.id)}" data-plan-date="${key}"><div class="day-event-time">${safeText(plan.startTime ? `${timeLabel(plan.startTime)}${plan.endTime ? ` – ${timeLabel(plan.endTime)}` : ''}` : '時間未定')}</div><div class="day-event-title">${safeText(plan.title)}</div><div class="day-event-hobby">${safeText(activityCategoryName(plan))}</div></div>`).join('')}${free ? `<div class="free-label">${MOON_ICON} 自由日</div>` : ''}${!plans.length ? '<div class="muted" style="padding:9px 2px;font-size:9px">予定なし</div>' : ''}</div><button class="add-day" data-action="new-plan" data-date="${key}">＋ 追加</button></section>`;
    }).join('')}</div>
    <section class="panel panel-pad" style="margin-top:16px"><div class="panel-head"><div><h2 class="panel-title">毎週の予定</h2><p class="panel-subtitle">予定カードから個別の日だけ変更できます。</p></div></div>${state.scheduleRules.length ? `<div class="schedule-list">${[...state.scheduleRules].sort((a,b) => Number(a.weekday ?? 7) - Number(b.weekday ?? 7) || (parseMinutes(a.startTime) ?? 0) - (parseMinutes(b.startTime) ?? 0)).map((rule) => `<div class="schedule-item" data-edit-plan="${escapeAttr(rule.id)}" data-plan-date="${rule.repeat === 'once' ? rule.date : localDateKey(weekDates(new Date(), 0).find((day) => day.getDay() === Number(rule.weekday)) || new Date())}"><div class="schedule-time">${rule.repeat === 'weekly' ? `毎週${WEEKDAYS[rule.weekday]}` : safeText(rule.date)}<small>${rule.startTime ? timeLabel(rule.startTime) : '時間未定'}</small></div><div class="schedule-line" style="background:${escapeAttr(hobbyColor(rule.hobbyId))}"></div><div><div class="schedule-name">${safeText(rule.title || '自由日')}</div><div class="schedule-meta">${safeText(rule.isFreeDay ? '自由日' : activityCategoryName(rule))}</div></div><button class="icon-btn" data-plan-menu="${escapeAttr(rule.id)}" data-plan-date="${rule.repeat === 'once' ? escapeAttr(rule.date) : escapeAttr(localDateKey(weekDates(new Date(), 0).find((day) => day.getDay() === Number(rule.weekday)) || new Date()))}" aria-label="予定を操作">···</button></div>`).join('')}</div>` : emptyState(NAV_ICONS.schedule, 'まだ予定がありません', '毎週の楽しみや、たまの自由日を登録してみましょう。', '<button class="button small" data-action="new-plan" data-date="' + localDateKey() + '">＋ 予定を作る</button>')}</section>`;
}

function historyPage() {
  const records = sortRecords().filter((record) => historyActivityFilter === 'draft' ? record.isDraft : historyActivityFilter === 'all' || categoryKeyForRecord(record) === historyActivityFilter);
  const categoryNameKeys = new Set(Object.entries(CATEGORY_LABELS).flatMap(([key, label]) => [key.toLocaleLowerCase(), label.toLocaleLowerCase()]));
  const legacyHobbies = state.hobbies.filter((hobby) => !categoryNameKeys.has(hobby.name.trim().toLocaleLowerCase()));
  return `<div class="section-heading"><div><div class="eyebrow">YOUR ACTIVITY JOURNAL</div><h1>活動記録</h1><p class="welcome-copy">過ごした時間を、いつでも振り返ろう。</p></div><button class="button primary" data-action="new-record">＋ 活動を記録</button></div>
    <div class="table-toolbar"><div class="filters"><select class="filter-select" id="history-activity-filter"><option value="all">すべての活動分類</option><option value="draft" ${historyActivityFilter === 'draft' ? 'selected' : ''}>一時保存のみ</option>${Object.entries(CATEGORY_LABELS).map(([key, label]) => `<option value="${key}" ${historyActivityFilter === key ? 'selected' : ''}>${label}</option>`).join('')}${legacyHobbies.map((hobby) => `<option value="legacy:${escapeAttr(hobby.id)}" ${historyActivityFilter === `legacy:${hobby.id}` ? 'selected' : ''}>${safeText(hobby.name)}（過去の分類）</option>`).join('')}</select><span class="tag">${records.length} 件</span></div></div>
    ${records.length ? `<div class="records-list">${records.map((record) => { const date = new Date(record.startedAt); const categoryKey = categoryKeyForRecord(record); return `<article class="record-card" data-record-detail="${escapeAttr(record.id)}"><div class="record-date"><strong>${date.getDate()}</strong>${safeText(formatDate(date, { month: 'short' }))} · ${WEEKDAYS[date.getDay()]}</div><div class="record-stripe" style="background:${escapeAttr(categoryColorForKey(categoryKey))}"></div><div><div class="record-name">${safeText(record.title)} ${record.isDraft ? '<span class="tag">一時保存</span>' : ''}</div><div class="record-snippet">${safeText(record.reflection || '感想・メモはまだありません')}</div><div class="record-tags"><span class="tag">${safeText(categoryNameForKey(categoryKey))}</span>${record.mediaIds?.length ? `<span class="tag">${NAV_ICONS.gallery} 写真 ${record.mediaIds.length}</span>` : ''}${record.advice ? `<span class="tag">${NAV_ICONS.reports} 助言あり</span>` : ''}</div></div><div class="record-right">${record.isDraft ? '作業中' : formatDuration(durationMinutes(record))}<br><span style="color:#787482;font-size:11px">${date.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'})} – ${record.endedAt ? new Date(record.endedAt).toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'}) : '終了未定'}</span></div></article>`; }).join('')}</div>` : emptyState(NAV_ICONS.history, '活動記録はまだありません', '最初の活動を記録して、あなただけのログを始めましょう。', '<button class="button small" data-action="new-record">記録をつける</button>')}`;
}

function galleryPage() {
  const categories = ['all', ...Object.keys(CATEGORY_LABELS)];
  const media = [...state.media].filter((item) => galleryFilter === 'all' || item.category === galleryFilter).sort((a, b) => new Date(b.capturedAt || b.createdAt) - new Date(a.capturedAt || a.createdAt));
  return `<div class="section-heading"><div><div class="eyebrow">MADE, PLAYED, REMEMBERED</div><h1>ギャラリー</h1><p class="welcome-copy">作品や、好きな時間のかけらを集める。</p></div><button class="button primary" data-action="gallery-upload">＋ 写真を追加</button></div>
    <div class="table-toolbar"><div class="filters">${categories.map((category) => `<button class="button small ${galleryFilter === category ? 'primary' : ''}" data-gallery-filter="${category}">${category === 'all' ? 'すべて' : CATEGORY_LABELS[category]}</button>`).join('')}</div><span class="tag">${media.length} 枚</span></div>
    ${media.length ? `<div class="gallery-grid">${media.map((item) => `<article class="gallery-card" data-media-detail="${escapeAttr(item.id)}"><div class="gallery-image"><img data-media-image="${escapeAttr(item.id)}" alt="${safeText(item.fileName || '保存した画像')}" /></div><div class="gallery-info"><div class="gallery-title">${safeText(item.caption || item.fileName || CATEGORY_LABELS[item.category] || '画像')}</div><div class="gallery-meta">${safeText(CATEGORY_LABELS[item.category] || '写真')} · ${safeText(formatDate(new Date(item.capturedAt || item.createdAt), { year: 'numeric', month: 'short', day: 'numeric' }))}</div></div></article>`).join('')}</div>` : emptyState(NAV_ICONS.gallery, 'ギャラリーは空です', '記録に写真を添えるか、作品の画像を追加しましょう。', '<button class="button small" data-action="gallery-upload">＋ 写真を追加</button>')}`;
}

function reportAnchor() {
  if (reportPeriod === 'week') return weekDates(new Date(), reportOffset)[0];
  const anchor = new Date(); anchor.setDate(1); anchor.setMonth(anchor.getMonth() + reportOffset); return anchor;
}

function reportPage() {
  const anchor = reportAnchor();
  const range = rangeForPeriod(reportPeriod, anchor);
  const records = recordsForRange(state.records, range.from, range.to);
  const minutes = records.reduce((sum, record) => sum + durationMinutes(record), 0);
  const days = new Set(records.map((record) => localDateKey(new Date(record.startedAt)))).size;
  const plannedCount = rangeDays(range.start, range.end).reduce((count, date) => count + plansForDate(date, state.scheduleRules, state.scheduleExceptions).filter((plan) => !plan.isFreeDay).length, 0);
  const recordsByCategory = groupRecordsByActivityCategory(records);
  const largest = Math.max(1, ...[...recordsByCategory.values()].map((value) => value.minutes));
  const label = reportPeriod === 'week' ? `${range.start.getFullYear()}年 ${range.start.getMonth()+1}月 ${range.start.getDate()}日週` : `${anchor.getFullYear()}年 ${anchor.getMonth()+1}月`;
  const planRows = records.filter((record) => record.scheduleRuleId || record.plannedTitle);
  return `<div class="section-heading"><div><div class="eyebrow">A MOMENT TO LOOK BACK</div><h1>レポート</h1><p class="welcome-copy">過ごした時間を眺めて、次の楽しみにつなげる。</p></div><div class="section-actions"><button class="button small ${reportPeriod === 'week' ? 'primary' : ''}" data-period="week">週別</button><button class="button small ${reportPeriod === 'month' ? 'primary' : ''}" data-period="month">月別</button></div></div>
    <div class="report-top"><div class="week-nav"><button class="icon-btn" data-action="report-prev" aria-label="前の期間">‹</button><span class="week-label">${safeText(label)}</span><button class="icon-btn" data-action="report-next" aria-label="次の期間">›</button><button class="button small" data-action="report-current">現在</button></div><span class="tag">${records.length} 件の記録</span></div>
    <div class="report-metrics"><div class="report-metric"><span>活動時間</span><strong class="duration-metric">${formatDuration(minutes)}</strong></div><div class="report-metric"><span>活動した日</span><strong>${days}<small>日</small></strong></div><div class="report-metric"><span>活動回数</span><strong>${records.length}<small>回</small></strong></div></div>
    <div class="report-columns"><section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">活動内容ごとの記録</h2><p class="panel-subtitle">時間と回数</p></div></div>${recordsByCategory.size ? `<div class="report-bars">${[...recordsByCategory.entries()].sort((a,b)=>b[1].minutes-a[1].minutes).map(([categoryKey,value])=>`<div class="report-bar-row"><span class="report-bar-label">${safeText(categoryNameForKey(categoryKey))}</span><div class="report-track"><div class="report-fill" style="width:${Math.max(2,Math.round(value.minutes/largest*100))}%"></div></div><span class="report-hours"><span>${formatShortDuration(value.minutes)}</span><small>${value.count}回</small></span></div>`).join('')}</div>` : '<div class="muted" style="font-size:10px">この期間の記録はまだありません。</div>'}</section>
    <section class="panel panel-pad"><div class="panel-head"><div><h2 class="panel-title">予定と実績</h2><p class="panel-subtitle">記録時に予定を選択した活動</p></div><span class="tag">${plannedCount} 件予定</span></div><div class="compare-row" style="color:#8e8998"><span>活動</span><span>予定時間</span><span>実績</span></div>${planRows.length ? planRows.map((record)=>`<div class="compare-row"><span>${safeText(record.plannedTitle || record.title)}</span><span>${plannedDuration(record) ? formatDuration(plannedDuration(record)) : '—'}</span><span>${formatDuration(durationMinutes(record))}</span></div>`).join('') : `<div class="muted" style="padding:14px 0;font-size:10px;line-height:1.7">${plannedCount ? '予定に紐づけて記録すると、ここで実績を振り返れます。' : 'この期間の予定はありません。'}</div>`}</section></div>`;
}

function plannedDuration(record) {
  if (!record.plannedStartAt || !record.plannedEndAt) return 0;
  const minutes = (new Date(record.plannedEndAt) - new Date(record.plannedStartAt)) / 60000;
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : 0;
}

function rangeDays(start, end) {
  const values = [];
  const cursor = new Date(start);
  while (cursor < end) { values.push(new Date(cursor)); cursor.setDate(cursor.getDate() + 1); }
  return values;
}

function cloudPanelMarkup() {
  const user = cloudGateway?.session?.user;
  if (user?.id) return `<section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">クラウド同期</h2><p class="panel-subtitle">PCとiPhoneで同じ記録を使えます。</p></div><span class="tag" style="color:var(--green)">接続中</span></div><div class="notice">${safeText(user.email || 'Supabaseアカウント')} でログイン中です。写真も非公開ストレージへ同期します。</div>${syncStatusMarkup(user.id)}<div class="setting-row"><div><div class="setting-label">今すぐ同期</div><div class="setting-desc">別の端末の更新を取り込みます。</div></div><button class="button small" data-action="cloud-sync">同期する</button></div><div class="setting-row"><div><div class="setting-label">ログアウト</div><div class="setting-desc">端末内のキャッシュは残ります。</div></div><button class="button small" data-action="cloud-signout">ログアウト</button></div></section>`;
  return `<section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">クラウド同期</h2><p class="panel-subtitle">Supabaseに接続してPCとiPhoneの記録を同期。</p></div><span class="tag">未接続</span></div><form id="cloud-form"><div class="form-grid"><div class="field full"><label for="cloud-url">Supabase Project URL</label><input id="cloud-url" name="url" type="url" required placeholder="https://your-project.supabase.co" value="${escapeAttr(cloudConfig?.url || '')}"></div><div class="field full"><label for="cloud-key">公開用 publishable / anon key</label><input id="cloud-key" name="anonKey" type="password" required autocomplete="off" placeholder="sb_publishable_…" value="${escapeAttr(cloudConfig?.anonKey || '')}"><div class="field-hint">Dashboard → Project Settings → API Keys の公開用キーを使います。secret / service_role keyは入力しないでください。</div></div><div class="field"><label for="cloud-email">メールアドレス</label><input id="cloud-email" name="email" type="email" required autocomplete="username"></div><div class="field"><label for="cloud-password">パスワード</label><input id="cloud-password" name="password" type="password" required minlength="8" autocomplete="current-password"></div><div class="field full"><div class="field-hint">最初にSupabaseへ接続するときは「アカウント作成」。メール確認が有効なら、確認後にログインします。同じアカウントで各端末にログインしてください。</div></div><div class="field"><button class="button primary" type="button" data-action="cloud-signin">ログインして同期</button></div><div class="field"><button class="button" type="button" data-action="cloud-signup">アカウント作成</button></div></div></form></section>`;
}

function settingsPage() {
  const timezone = state.profile?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `<div class="section-heading"><div><div class="eyebrow">YOUR SPACE, YOUR RULES</div><h1>設定</h1><p class="welcome-copy">データを管理して、使いやすく整える。</p></div></div>
    <div class="settings-grid"><section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">以前の趣味データ</h2><p class="panel-subtitle">過去の記録に保存された分類です。新しい記録は共通の活動分類から選びます。</p></div></div>
      ${state.hobbies.length ? state.hobbies.map((hobby) => `<div class="setting-row"><div class="hobby-admin"><input class="color-input" type="color" value="${escapeAttr(hobbyColor(hobby.id))}" data-hobby-color="${escapeAttr(hobby.id)}" aria-label="${safeText(hobby.name)}の色"><span class="hobby-admin-name">${safeText(hobby.name)}</span></div><div><button class="icon-btn" data-edit-hobby="${escapeAttr(hobby.id)}" aria-label="趣味を編集">✎</button> <button class="icon-btn" data-delete-hobby="${escapeAttr(hobby.id)}" aria-label="趣味を削除">×</button></div></div>`).join('') : `<div class="muted" style="padding:14px 0;font-size:10px">過去の趣味データはありません。</div>`}
      <div class="setting-row"><div><div class="setting-label">タイムゾーン</div><div class="setting-desc">活動時刻の表示と日付集計に使います。</div></div><span class="tag">${safeText(timezone)}</span></div>
    </section>
    <div class="column">${cloudPanelMarkup()}<section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">データとバックアップ</h2><p class="panel-subtitle">写真も含めて保存・復元できます。</p></div></div><div class="notice">バックアップはこの端末にも保存してください。クラウド同期は別端末の記録を取り込みますが、独立したバックアップの代わりにはなりません。</div><div class="setting-row"><div><div class="setting-label">バックアップを書き出す</div><div class="setting-desc">JSONファイルに記録と写真を含めます。</div></div><button class="button small" data-action="backup">書き出す</button></div><div class="setting-row"><div><div class="setting-label">バックアップを復元</div><div class="setting-desc">この端末のデータをバックアップで置き換えます。</div></div><button class="button small" data-action="restore">ファイル選択</button></div><input id="backup-file" type="file" accept="application/json,.json" hidden></section>
      <section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">ホーム画面に追加</h2><p class="panel-subtitle">アプリのようにすばやく開けます。</p></div></div><div class="setting-desc install-tip">Safariの共有ボタンから「ホーム画面に追加」を選択してください。</div><div class="setting-desc">iPhone: Safariの共有ボタン → ホーム画面に追加。PC: ブラウザーのアドレスバーにあるインストールアイコンから追加できます。HTTPSで開いたときに利用できます。</div><div class="spacer-8"></div><button class="button small" data-action="install-pwa" ${installPrompt ? '' : 'disabled'}>アプリをインストール</button></section>
      <section class="panel settings-section"><div class="panel-head"><div><h2 class="panel-title">アプリについて</h2><p class="panel-subtitle">余白 — 自由時間ログ</p></div><span class="tag">v0.1</span></div><div class="setting-desc">Web標準APIで構成しています。共通JSONデータ形式を維持し、将来のCapacitorアプリ化や保存先の移行に備えます。</div></section></div></div>`;
}

function render() {
  if (!appUnlocked) { appRoot.innerHTML = loginMarkup(); return; }
  const pages = { home: dashboard, schedule: schedulePage, history: historyPage, gallery: galleryPage, reports: reportPage, settings: settingsPage };
  appRoot.innerHTML = shell((pages[view] || dashboard)());
  hydrateImages(appRoot);
}

async function hydrateImages(root) {
  const images = [...root.querySelectorAll('[data-media-image]')];
  await Promise.all(images.map(async (image) => {
    const mediaId = image.dataset.mediaImage;
    if (imageUrls.has(mediaId)) { image.src = imageUrls.get(mediaId); return; }
    try {
      const blob = await repo.getBlob(mediaId);
      if (!blob) { image.closest('.gallery-card')?.remove(); image.remove(); return; }
      const url = URL.createObjectURL(blob);
      imageUrls.set(mediaId, url);
      image.src = url;
    } catch { image.remove(); }
  }));
}

function showToast(message) {
  let toast = document.querySelector('#toast');
  if (!toast) { toast = document.createElement('div'); toast.id = 'toast'; toast.className = 'toast'; document.body.append(toast); }
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

function showModal(title, body, { actions = '', wide = false, className = '' } = {}) {
  modalRoot.innerHTML = `<div class="modal-backdrop" data-close-modal><section class="modal ${wide ? 'wide' : ''} ${className}" role="dialog" aria-modal="true" aria-label="${safeText(title)}"><div class="modal-head"><h2>${safeText(title)}</h2><button class="icon-btn" data-action="close-modal" aria-label="閉じる">×</button></div><div class="modal-body">${body}</div>${actions ? `<div class="modal-actions">${actions}</div>` : ''}</section></div>`;
}

function closeModal() {
  if (pendingCloudSetup && !cloudGateway) {
    const gateway = pendingCloudSetup.gateway;
    pendingCloudSetup = null;
    gateway?.signOut().catch(() => {});
  }
  modalRoot.innerHTML = '';
}

function timeWheel(part, count, selected) {
  const label = part === 'hour' ? '時' : '分';
  return `<div class="time-wheel" data-time-part="${part}" role="listbox" tabindex="0" aria-label="${label}">${Array.from({ length: count }, (_, number) => `<button type="button" role="option" tabindex="-1" data-time-number="${number}" aria-selected="${number === selected}">${String(number).padStart(2, '0')}</button>`).join('')}</div>`;
}
function timePickerField(label, name, value = '', optional = false) {
  const normalized = String(value || '').slice(0, 5);
  const valid = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(normalized);
  const [hour, minute] = (valid ? normalized : '00:00').split(':').map(Number);
  const pickerId = `time-${name}`;
  return `<div class="field time-picker" data-time-picker>
    <label for="${pickerId}">${label}</label>
    <input type="hidden" name="${name}" value="${valid ? normalized : ''}">
    <button type="button" class="time-toggle" id="${pickerId}" data-time-toggle aria-expanded="false"><span data-time-display>${valid ? normalized : '時刻を選択'}</span>${CLOCK_ICON}</button>
    <div class="time-picker-panel" hidden>
      <div class="time-wheels"><div><div class="time-wheel-label">時</div>${timeWheel('hour', 24, hour)}</div><div><div class="time-wheel-label">分</div>${timeWheel('minute', 60, minute)}</div></div>
      <label class="time-text-label">数字で入力 <input type="text" inputmode="numeric" maxlength="5" data-time-text placeholder="例 1234"></label>
      <div class="time-picker-actions">${optional ? '<button type="button" class="button small" data-time-clear>クリア</button>' : ''}<button type="button" class="button primary small" data-time-done>決定</button></div>
    </div>
  </div>`;
}
function selectTimeWheel(wheel, index, move = false) {
  const options = wheel.querySelectorAll('[data-time-number]');
  const next = Math.max(0, Math.min(options.length - 1, index));
  wheel.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
  options[next].setAttribute('aria-selected', 'true');
  wheel.dataset.selected = String(next);
  if (move) wheel.scrollTop = next * 36;
}
function updateTimePicker(picker) {
  const hour = picker.querySelector('[data-time-part="hour"]').dataset.selected || '0';
  const minute = picker.querySelector('[data-time-part="minute"]').dataset.selected || '0';
  const value = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  picker.querySelector('input[type="hidden"]').value = value;
  picker.querySelector('[data-time-display]').textContent = value;
  picker.querySelector('[data-time-text]').value = value;
}
function closeTimePickers(except = null) {
  for (const picker of modalRoot.querySelectorAll('[data-time-picker]')) {
    if (picker === except) continue;
    picker.querySelector('.time-picker-panel').hidden = true;
    picker.querySelector('[data-time-toggle]').setAttribute('aria-expanded', 'false');
  }
}
function openTimePicker(picker) {
  closeTimePickers(picker);
  const panel = picker.querySelector('.time-picker-panel');
  const value = picker.querySelector('input[type="hidden"]').value || '00:00';
  const [hour, minute] = value.split(':').map(Number);
  panel.hidden = false;
  picker.querySelector('[data-time-toggle]').setAttribute('aria-expanded', 'true');
  selectTimeWheel(picker.querySelector('[data-time-part="hour"]'), hour, true);
  selectTimeWheel(picker.querySelector('[data-time-part="minute"]'), minute, true);
  updateTimePicker(picker);
}
function applyTimeText(input) {
  const picker = input.closest('[data-time-picker]');
  const text = input.value.trim().replace(':', '');
  const digits = text.length === 3 ? '0' + text : text;
  const hour = Number(digits.slice(0, 2));
  const minute = Number(digits.slice(2));
  if (!/^\d{4}$/.test(digits) || hour > 23 || minute > 59) {
    updateTimePicker(picker);
    showToast('時は00〜23、分は00〜59で入力してください。');
    return false;
  }
  selectTimeWheel(picker.querySelector('[data-time-part="hour"]'), hour, true);
  selectTimeWheel(picker.querySelector('[data-time-part="minute"]'), minute, true);
  updateTimePicker(picker);
  return true;
}
function showPlanForm(plan = null, dateKey = localDateKey()) {
  const isEdit = Boolean(plan);
  const isWeekly = plan?.repeat === 'weekly';
  const displayedDate = plan?.occurrenceDate || plan?.date || dateKey;
  const date = dateFromKey(displayedDate);
  const dayOfWeek = isEdit && isWeekly ? Number(plan.weekday) : date.getDay();
  const scopeOptions = isWeekly ? `<div class="field full"><label>変更する範囲</label><select name="scope" id="plan-scope"><option value="one" ${plan.isOverride ? 'selected' : ''}>この日だけ変更</option><option value="series" ${!plan.isOverride ? 'selected' : ''}>毎週の予定を変更</option></select></div>` : '';
  const recurrence = isEdit ? `<div class="field"><label>繰り返し</label><input disabled value="${isWeekly ? '毎週' : 'この日だけ'}"></div>` : `<div class="field"><label>繰り返し</label><select name="repeat"><option value="weekly">毎週</option><option value="once">この日だけ</option></select></div>`;
  const body = `<form id="plan-form"><input type="hidden" name="id" value="${escapeAttr(plan?.id || '')}"><input type="hidden" name="date" value="${escapeAttr(displayedDate)}"><input type="hidden" name="exceptionId" value="${escapeAttr(plan?.exceptionId || '')}">
    <div class="form-grid">${scopeOptions}<div class="field full"><label for="plan-title">予定名</label><input name="title" id="plan-title" maxlength="80" placeholder="例: Blenderでモデリング" value="${escapeAttr(plan?.title || '')}"></div>
    <div class="field"><label for="plan-category">活動分類</label><select name="activityCategory" id="plan-category"><option value="">選択してください（任意）</option>${Object.entries(CATEGORY_LABELS).map(([key, label]) => `<option value="${key}" ${activityCategoryForPlan(plan) === key ? 'selected' : ''}>${label}</option>`).join('')}</select></div>${recurrence}
    <div class="field" data-repeat-fields="date" style="${isWeekly ? 'display:none' : ''}"><label for="plan-date">日付</label><input type="date" name="onceDate" id="plan-date" value="${escapeAttr(displayedDate)}"></div>
    <div class="field" data-repeat-fields="weekday" style="${isWeekly || !isEdit ? '' : 'display:none'}"><label for="plan-weekday">曜日</label><select name="weekday" id="plan-weekday">${WEEKDAYS.map((day,index)=>`<option value="${index}" ${index === dayOfWeek ? 'selected' : ''}>${day}曜日</option>`).join('')}</select></div>
    ${timePickerField('開始時刻', 'startTime', plan?.startTime || '', true)}${timePickerField('終了時刻', 'endTime', plan?.endTime || '', true)}
    <div class="field full"><label class="check-line"><input type="checkbox" name="isFreeDay" ${plan?.isFreeDay ? 'checked' : ''}> この日は自由日として設定</label><div class="field-hint">自由日には趣味の予定を表示せず、自分のペースで過ごせます。</div></div></div></form>`;
  const actions = `${isEdit ? '<button class="button danger small" data-action="delete-plan" data-plan-id="' + escapeAttr(plan.id) + '" data-plan-date="' + escapeAttr(displayedDate) + '">削除</button>' : '<span></span>'}<div class="modal-actions-right"><button class="button" data-action="close-modal">キャンセル</button><button class="button primary" data-action="save-plan">保存する</button></div>`;
  showModal(isEdit ? '予定を編集' : '予定を追加', body, { actions });
  modalRoot.querySelector('[name="repeat"]')?.addEventListener('change', (event) => {
    const once = event.target.value === 'once';
    modalRoot.querySelector('[data-repeat-fields="date"]').style.display = once ? '' : 'none';
    modalRoot.querySelector('[data-repeat-fields="weekday"]').style.display = once ? 'none' : '';
  });
  modalRoot.querySelector('#plan-scope')?.addEventListener('change', (event) => {
    const weekday = modalRoot.querySelector('[data-repeat-fields="weekday"]');
    if (weekday) weekday.style.display = event.target.value === 'one' ? 'none' : '';
  });
  if (modalRoot.querySelector('#plan-scope')?.value === 'one') {
    modalRoot.querySelector('[data-repeat-fields="weekday"]')?.style.setProperty('display', 'none');
  }
}

function showDeletePlan(planId, dateKey) {
  const plan = state.scheduleRules.find((rule) => rule.id === planId);
  if (!plan) { closeModal(); return; }
  if (plan.repeat === 'once') {
    showModal('予定を削除', '<p class="muted" style="font-size:11px;line-height:1.8">この予定を削除しますか？</p>', { actions: '<button class="button" data-action="close-modal">キャンセル</button><div class="modal-actions-right"><button class="button danger" data-confirm-delete-once="' + escapeAttr(plan.id) + '">予定を削除</button></div>' });
    return;
  }
  const exception = state.scheduleExceptions.find((item) => item.ruleId === planId && item.date === dateKey);
  const oneLabel = exception?.action === 'override' ? 'この日の変更を取り消す' : 'この日だけ予定を取り消す';
  showModal('削除する範囲', '<p class="muted" style="font-size:11px;line-height:1.8">毎週の予定全体を削除するか、この日だけ予定を取り消せます。</p>', { actions: `<button class="button" data-action="close-modal">やめる</button><div class="modal-actions-right"><button class="button danger small" data-delete-plan-one="${escapeAttr(plan.id)}" data-plan-date="${escapeAttr(dateKey)}">${oneLabel}</button><button class="button danger" data-delete-plan-series="${escapeAttr(plan.id)}">毎週の予定を削除</button></div>` });
}

function showRecordForm(existing = null) {
  const record = existing ? { ...existing } : createEmptyRecord();
  const now = new Date();
  const startDefault = now;
  const start = record.startedAt ? localDateTimeValue(new Date(record.startedAt)) : localDateTimeValue(startDefault);
  const end = record.endedAt ? localDateTimeValue(new Date(record.endedAt)) : '';
  const body = `<form id="record-form"><input type="hidden" name="id" value="${escapeAttr(record.id)}"><input type="hidden" name="existingMedia" value="${escapeAttr((record.mediaIds || []).join(','))}">
    <div class="form-grid"><div class="field full"><label for="record-title">活動内容</label><input id="record-title" name="title" required maxlength="100" placeholder="例: Blenderで小物を作った" value="${escapeAttr(record.title || '')}"></div>
    <div class="field"><label for="record-category">活動分類</label><select id="record-category" name="activityCategory">${activityCategoryOptions(activityCategoryForRecord(record))}</select></div>
    <div class="field"><label for="record-start-date">開始日</label><input id="record-start-date" name="startedDate" type="date" required value="${escapeAttr(start.slice(0, 10))}"></div>${timePickerField('開始時刻', 'startedTime', start.slice(11, 16))}
    <div class="field"><label for="record-end-date">終了日</label><input id="record-end-date" name="endedDate" type="date" value="${escapeAttr(end.slice(0, 10) || start.slice(0, 10))}"></div>${timePickerField('終了時刻', 'endedTime', end.slice(11, 16))}
    ${existing ? '<div class="field full"><label for="record-additional">追加の作業内容（任意）</label><textarea id="record-additional" name="additionalWork" maxlength="4000" placeholder="あとから行った作業を追記できます"></textarea><div class="field-hint">保存すると感想・メモの末尾に追加します。</div></div>' : ''}<div class="field full"><label for="record-reflection">感想・メモ</label><textarea id="record-reflection" name="reflection" maxlength="4000" placeholder="うまくいったこと、気づいたこと、次にやりたいこと…">${safeText(record.reflection || '')}</textarea></div>
    <div class="field"><label for="media-category">写真の分類</label><select name="category" id="media-category">${photoCategoryOptions(record)}</select><div class="field-hint">選んだ分類は、この記録に保存済みの写真と今回追加する写真に反映されます。</div></div>
    <div class="field full"><label class="check-line"><input type="checkbox" name="syncCategories" checked>活動分類と写真の分類を連動させる</label><div class="field-hint">チェック中は、どちらかを選ぶともう一方も同じ分類になります。別々にしたいときはチェックを外してください。</div></div>
    <div class="field"><label for="record-files">写真・制作物</label><input id="record-files" name="files" type="file" accept="image/*" multiple><div class="field-hint">画像ファイルを追加できます。最大8枚。</div></div>
    ${existing && record.mediaIds?.length ? `<div class="field full"><label>保存済みの写真</label><div class="photo-strip">${record.mediaIds.map((mediaId)=>`<img data-media-image="${escapeAttr(mediaId)}" alt="活動の写真">`).join('')}</div></div>` : ''}
    <div class="field full"><div class="notice">記録を保存すると、ChatGPTに共有する相談文を作成できます。既存のChatGPT会話を読み取ることはありません。</div></div></div></form>`;
  const actions = `<span></span><div class="modal-actions-right"><button class="button" data-action="close-modal">キャンセル</button><button class="button" data-action="save-record-draft">一時保存</button><button class="button primary" data-action="save-record">${existing?.isDraft ? '記録を完成' : existing ? '変更を保存' : '記録を保存'}</button></div>`;
  showModal(existing ? '活動記録を編集' : '活動を記録', body, { actions, wide: true });
  if (existing) hydrateImages(modalRoot);
}

function showHobbyForm(hobby = null) {
  const body = `<form id="hobby-form"><input type="hidden" name="id" value="${escapeAttr(hobby?.id || '')}"><div class="form-grid"><div class="field full"><label for="hobby-name">趣味の名前</label><input id="hobby-name" name="name" required maxlength="40" placeholder="例: Blender" value="${escapeAttr(hobby?.name || '')}"></div><div class="field full"><label for="hobby-color">アクセントカラー</label><input id="hobby-color" type="color" name="color" value="${escapeAttr(hobby?.color || HOBBY_COLORS[state.hobbies.length % HOBBY_COLORS.length])}"></div></div></form>`;
  showModal(hobby ? '趣味を編集' : '趣味を追加', body, { actions: '<span></span><div class="modal-actions-right"><button class="button" data-action="close-modal">キャンセル</button><button class="button primary" data-action="save-hobby">保存する</button></div>' });
}

function showRecordDetail(recordId) {
  const record = state.records.find((item) => item.id === recordId);
  if (!record) return;
  const start = new Date(record.startedAt); const end = record.endedAt ? new Date(record.endedAt) : null;
  const photos = (record.mediaIds || []).filter((mediaId) => getMedia(mediaId));
  const body = `<div class="detail-hero"><div><div class="eyebrow">${safeText(formatDate(start, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }))}</div><h2>${safeText(record.title)}</h2><div class="detail-meta">${safeText(activityCategoryNameForRecord(record))}　·　${start.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'})} – ${end ? end.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'}) : '終了未定'}　·　${record.isDraft ? '一時保存' : formatDuration(durationMinutes(record))}</div></div><span class="tag">${record.plannedTitle ? `予定: ${safeText(record.plannedTitle)}` : '自由記録'}</span></div>
    ${record.reflection ? `<div class="detail-section"><div class="detail-label">REFLECTION</div><div class="detail-text">${safeText(record.reflection)}</div></div>` : ''}
    ${photos.length ? `<div class="detail-section"><div class="detail-label">PHOTOS</div><div class="photo-strip">${photos.map((mediaId)=>`<img data-media-image="${escapeAttr(mediaId)}" data-open-media="${escapeAttr(mediaId)}" alt="活動の写真" style="cursor:zoom-in">`).join('')}</div></div>` : ''}
    <div class="detail-section"><div class="detail-label">CHATGPT ADVICE</div><div class="field" style="margin-top:8px"><textarea id="record-advice" placeholder="ChatGPTからもらったアドバイスを貼り付けて保存">${safeText(record.advice || '')}</textarea></div><div class="field-hint">助言を保存して、あとから活動記録と一緒に振り返れます。</div></div>`;
  const actions = `<button class="button danger small" data-action="delete-record" data-record-id="${escapeAttr(record.id)}">削除</button><div class="modal-actions-right"><button class="button small" data-action="edit-record" data-record-id="${escapeAttr(record.id)}">編集</button><button class="button small" data-action="share-record" data-record-id="${escapeAttr(record.id)}">↗ ChatGPTに相談</button><button class="button primary small" data-action="save-advice" data-record-id="${escapeAttr(record.id)}">助言を保存</button></div>`;
  showModal('活動の詳細', body, { actions, wide: true });
  hydrateImages(modalRoot);
}

function showGalleryUpload() {
  const body = `<form id="gallery-form"><div class="form-grid"><div class="field full"><label for="gallery-files">写真・制作物</label><input id="gallery-files" name="files" type="file" accept="image/*" multiple required><div class="field-hint">写真やスクリーンショットを選択してください。</div></div><div class="field"><label for="gallery-category">分類</label><select id="gallery-category" name="category">${Object.entries(CATEGORY_LABELS).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></div><div class="field"><label for="gallery-date">日付</label><input id="gallery-date" name="date" type="date" value="${localDateKey()}"></div><div class="field full"><label for="gallery-caption">メモ（任意）</label><input id="gallery-caption" name="caption" maxlength="100" placeholder="作品名や、その日のこと"></div></div></form>`;
  showModal('ギャラリーに追加', body, { actions: '<span></span><div class="modal-actions-right"><button class="button" data-action="close-modal">キャンセル</button><button class="button primary" data-action="save-gallery">追加する</button></div>' });
}

async function showMediaDetail(mediaId) {
  const media = getMedia(mediaId);
  if (!media) return;
  const blob = await repo.getBlob(mediaId);
  if (!blob) { showToast('画像ファイルが見つかりません。'); return; }
  const url = imageUrls.get(mediaId) || URL.createObjectURL(blob);
  imageUrls.set(mediaId, url);
  const body = `<img src="${url}" alt="${safeText(media.fileName || '保存した画像')}" style="display:block;width:100%;max-height:55vh;object-fit:contain;border-radius:12px;background:#0c0b10"><div class="detail-meta">${safeText(CATEGORY_LABELS[media.category] || '写真')} · ${safeText(formatDate(new Date(media.capturedAt || media.createdAt), { year: 'numeric', month: 'long', day: 'numeric' }))}${media.caption ? ` · ${safeText(media.caption)}` : ''}</div>`;
  showModal(media.caption || media.fileName || '画像', body, { actions: `<button class="button danger small" data-action="delete-media" data-media-id="${escapeAttr(media.id)}">画像を削除</button><div class="modal-actions-right"><button class="button" data-action="close-modal">閉じる</button></div>`, wide: true });
}

function commit() {
  stateRevision += 1;
  repo.save(state);
  if (cloudGateway?.session?.user?.id) {
    saveSyncStatus(cloudGateway.session.user.id, { phase: 'pending', error: '' });
    queueCloudSync();
  }
  render();
}

function queueCloudSync() {
  clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => syncCloud({ manual: false }), 700);
}

async function syncCloud({ manual = false } = {}) {
  if (!appUnlocked) return false;
  const userId = cloudGateway?.session?.user?.id;
  if (!userId) { if (manual) showToast('先にSupabaseへログインしてください。'); return; }
  if (cloudSyncing) { cloudSyncQueued = true; return; }
  cloudSyncing = true;
  saveSyncStatus(userId, { phase: 'syncing', error: '' });
  if (view === 'settings') render();
  try {
    do {
      cloudSyncQueued = false;
      const revisionAtStart = stateRevision;
      const localCopy = cloneState(state);
      const baseline = readCloudSnapshot(userId);
      const merged = await cloudGateway.syncState(baseline, localCopy, repo);
      writeCloudSnapshot(userId, merged);
      if (revisionAtStart === stateRevision) {
        state = merged;
        repo.save(state);
        render();
      } else {
        state = reconcileConcurrentEdits(localCopy, state, merged);
        repo.save(state);
        cloudSyncQueued = true;
      }
    } while (cloudSyncQueued);
    saveSyncStatus(userId, { phase: 'success', lastSuccess: new Date().toISOString(), error: '' });
    if (view === 'settings') render();
    if (manual) showToast('PCとiPhoneの記録を同期しました。');
    return true;
  } catch (error) {
    saveSyncStatus(userId, { phase: 'error', error: error.message || '通信エラー' });
    if (view === 'settings') render();
    if (manual || navigator.onLine) showToast(`同期できませんでした。端末内の記録は保存済みです。${error.message ? ` ${error.message}` : ''}`);
    return false;
  } finally {
    cloudSyncing = false;
  }
}

function initialCloudChoice(remote, gateway, ownerMismatch = false) {
  pendingCloudSetup = { remote, gateway, ownerMismatch };
  if (ownerMismatch) {
    showModal('別のアカウントの記録があります', '<p class="muted" style="font-size:11px;line-height:1.8">この端末には前のSupabaseアカウントの記録が残っています。アカウント間で記録を混ぜないため、クラウド側の記録に切り替えます。前のアカウントの未同期データが必要な場合は、先にログインし直してバックアップしてください。</p>', { actions: '<button class="button" data-action="close-modal">キャンセル</button><div class="modal-actions-right"><button class="button primary" data-action="cloud-use-remote">このアカウントの記録を読み込む</button></div>' });
    return;
  }
  showModal('同期するデータを選ぶ', '<p class="muted" style="font-size:11px;line-height:1.8">この端末とSupabaseの両方に記録があります。初回だけ、どちらの記録を使うか選んでください。</p><div class="notice">「両方をまとめる」は同じIDの記録は端末側を優先し、別々の記録は両方残します。</div>', { actions: '<button class="button" data-action="cloud-use-remote">クラウドの記録を使う</button><div class="modal-actions-right"><button class="button primary" data-action="cloud-merge">両方をまとめる</button></div>' });
}

async function finishInitialCloudChoice(mode) {
  if (!pendingCloudSetup) return;
  const { remote, gateway, ownerMismatch } = pendingCloudSetup;
  const local = repo.load();
  const userId = gateway.session.user.id;
  cloudGateway = gateway;
  if (mode === 'remote') {
    if (ownerMismatch) {
      try {
        await repo.clearMedia();
        for (const [mediaId, url] of imageUrls) URL.revokeObjectURL(url);
        imageUrls.clear();
        for (const media of remote.media) await repo.putBlob(media.id, await gateway.download(media.objectPath));
      } catch (error) {
        await gateway.signOut().catch(() => {});
        cloudGateway = null; pendingCloudSetup = null; modalRoot.innerHTML = '';
        showToast(error.message || 'クラウドの画像を読み込めませんでした。');
        return;
      }
    }
    state = remote;
    repo.save(state);
    setLocalCloudOwner(userId);
    writeCloudSnapshot(userId, remote);
    stateRevision += 1;
    pendingCloudSetup = null;
    closeModal(); render(); showToast('クラウドの記録を読み込みました。');
    return;
  }
  state = combineInitialStates(local, remote);
  setLocalCloudOwner(userId);
  repo.save(state);
  writeCloudSnapshot(userId, remote);
  stateRevision += 1;
  pendingCloudSetup = null;
  closeModal(); render();
  await syncCloud({ manual: true });
}

async function connectCloud(signUp = false) {
  const form = document.querySelector('#cloud-form');
  if (!form?.reportValidity()) return;
  const data = new FormData(form);
  const email = String(data.get('email') || '').trim();
  const password = String(data.get('password') || '');
  try {
    cloudConfig = { url: String(data.get('url') || '').trim(), anonKey: String(data.get('anonKey') || '').trim() };
    const gateway = new SupabaseGateway(cloudConfig);
    cloudConfig = gateway.config;
    writeCloudConfig(cloudConfig);
    if (signUp) {
      const result = await gateway.signUp(email, password);
      if (!result?.access_token) {
        cloudGateway = null; render(); showToast('確認メールを送信しました。メール確認後、この画面からログインしてください。'); return;
      }
    } else await gateway.signIn(email, password);
    const remote = await gateway.pullState(repo);
    const local = repo.load();
    const previousOwner = localCloudOwner();
    if (previousOwner && previousOwner !== gateway.session.user.id && cloudHasData(local)) {
      initialCloudChoice(remote, gateway, true);
      return;
    }
    const hasLocal = cloudHasData(local);
    const hasRemote = cloudHasData(remote);
    if (hasLocal && hasRemote) { initialCloudChoice(remote, gateway); return; }
    state = hasRemote ? remote : combineInitialStates(local, remote);
    cloudGateway = gateway;
    setLocalCloudOwner(gateway.session.user.id);
    repo.save(state);
    writeCloudSnapshot(gateway.session.user.id, remote);
    stateRevision += 1;
    render();
    if (!hasRemote && hasLocal) await syncCloud({ manual: true });
    else showToast(hasRemote ? 'クラウドの記録を読み込みました。' : 'Supabaseへ接続しました。');
  } catch (error) {
    cloudGateway = null;
    render();
    showToast(error.message || 'Supabaseへ接続できませんでした。URL・キー・SQL設定を確認してください。');
  }
}

async function disconnectCloud() {
  if (!cloudGateway) return;
  if (cloudSyncing) { showToast('同期が終わってからログアウトしてください。'); return; }
  const gateway = cloudGateway;
  appUnlocked = false;
  cloudGateway = null;
  loginMessage = '';
  closeModal();
  render();
  try { await gateway.signOut(); }
  catch { /* The local session is cleared even when the network is unavailable. */ }
  render();
  showToast('ログアウトしました。');
}

function planToRuleFields(formData) {
  return {
    title: String(formData.get('title') || '').trim(),
    activityCategory: formData.get('activityCategory') || '',
    hobbyId: '',
    startTime: formData.get('startTime') || '',
    endTime: formData.get('endTime') || '',
    isFreeDay: formData.get('isFreeDay') === 'on',
  };
}

function savePlan() {
  const form = document.querySelector('#plan-form');
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const existingId = data.get('id');
  const fields = planToRuleFields(data);
  if (fields.startTime && fields.endTime && parseMinutes(fields.endTime) <= parseMinutes(fields.startTime)) {
    showToast('終了時刻は開始時刻より後にしてください。'); return;
  }
  if (!fields.isFreeDay && !fields.title) { showToast('予定名を入力してください。'); return; }
  if (fields.isFreeDay) { fields.title = fields.title || '自由日'; fields.activityCategory = ''; fields.hobbyId = ''; fields.startTime = ''; fields.endTime = ''; }
  if (!existingId) {
    const repeat = data.get('repeat') || 'weekly';
    state.scheduleRules.push({ id: id(), ...fields, repeat, weekday: repeat === 'weekly' ? Number(data.get('weekday')) : null, date: repeat === 'once' ? data.get('onceDate') : null, activeFrom: '', activeUntil: '', createdAt: new Date().toISOString() });
  } else {
    const rule = state.scheduleRules.find((item) => item.id === existingId);
    if (!rule) return;
    const scope = data.get('scope') || 'series';
    if (!fields.activityCategory) {
      const date = data.get('date');
      const oldOverride = scope === 'one' ? state.scheduleExceptions.find((item) => item.ruleId === rule.id && item.date === date && item.action === 'override') : null;
      fields.hobbyId = oldOverride?.hobbyId || rule.hobbyId || '';
    }
    if (rule.repeat === 'weekly' && scope === 'one') {
      const date = data.get('date');
      const previous = state.scheduleExceptions.find((item) => item.ruleId === rule.id && item.date === date);
      const exception = { id: previous?.id || id(), ruleId: rule.id, date, action: 'override', ...fields };
      state.scheduleExceptions = state.scheduleExceptions.filter((item) => !(item.ruleId === rule.id && item.date === date));
      state.scheduleExceptions.push(exception);
  } else Object.assign(rule, fields, rule.repeat === 'weekly' ? { weekday: Number(data.get('weekday')) } : { date: data.get('onceDate') }, { updatedAt: new Date().toISOString() });
  }
  commit(); closeModal(); showToast('予定を保存しました。');
}

function deletePlanOne(planId, date) {
  const existing = state.scheduleExceptions.find((item) => item.ruleId === planId && item.date === date);
  if (existing?.action === 'override') state.scheduleExceptions = state.scheduleExceptions.filter((item) => item.id !== existing.id);
  else {
    state.scheduleExceptions = state.scheduleExceptions.filter((item) => !(item.ruleId === planId && item.date === date));
    state.scheduleExceptions.push({ id: id(), ruleId: planId, date, action: 'skip' });
  }
  commit(); closeModal(); showToast('この日の予定を更新しました。');
}

function deletePlanSeries(planId) {
  state.scheduleRules = state.scheduleRules.filter((item) => item.id !== planId);
  state.scheduleExceptions = state.scheduleExceptions.filter((item) => item.ruleId !== planId);
  state.records = state.records.map((record) => record.scheduleRuleId === planId ? { ...record, scheduleRuleId: null, updatedAt: new Date().toISOString() } : record);
  commit(); closeModal(); showToast('毎週の予定を削除しました。');
}

async function saveRecord(asDraft = false) {
  const form = document.querySelector('#record-form');
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const startValue = String(data.get('startedDate')) + 'T' + String(data.get('startedTime'));
  const endValue = data.get('endedDate') && data.get('endedTime') ? String(data.get('endedDate')) + 'T' + String(data.get('endedTime')) : '';
  const startedAt = new Date(startValue); const endedAt = endValue ? new Date(endValue) : null;
  if (!Number.isFinite(startedAt.getTime())) { showToast('開始日時を入力してください。'); return; }
  if ((!asDraft && !endedAt) || (endedAt && !(endedAt > startedAt))) { showToast('終了時刻は開始時刻より後にしてください。'); return; }
  const title = String(data.get('title') || '').trim();
  if (!title) { showToast('活動内容を入力してください。'); return; }
  const recordId = data.get('id');
  const current = state.records.find((record) => record.id === recordId);
  const activityCategory = data.get('activityCategory') || '';
  const photoCategory = data.get('category') || '';
  const values = {
    title, activityCategory, hobbyId: current?.hobbyId || '', startedAt: startedAt.toISOString(), endedAt: endedAt?.toISOString() || '', isDraft: asDraft,
    reflection: [String(data.get('reflection') || '').trim(), String(data.get('additionalWork') || '').trim() ? '追加の作業内容\n' + String(data.get('additionalWork')).trim() : ''].filter(Boolean).join('\n\n'), scheduleRuleId: current?.scheduleRuleId || null,
    plannedTitle: current?.plannedTitle || '',
    plannedStartAt: current?.plannedStartAt || '',
    plannedEndAt: current?.plannedEndAt || '',
    updatedAt: new Date().toISOString(),
  };
  if (values.reflection.length > 4000) { showToast('感想・メモと追加作業は合計4000文字以内にしてください。'); return; }
  const files = [...(data.getAll('files') || [])].filter((file) => file instanceof File && file.size > 0);
  if (files.length && !photoCategory) { showToast('追加する写真の分類を選択してください。'); return; }
  if ((current?.mediaIds?.length || 0) + files.length > 8) { showToast('写真は1つの記録につき8枚までです。'); return; }
  if (files.some((file) => file.size > 10 * 1024 * 1024)) { showToast('画像は1枚10MB以下にしてください。クラウド保存の上限です。'); return; }
  const mediaIds = [...(current?.mediaIds || [])];
  const newMediaItems = [];
  try {
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const media = await repo.addMedia(file, { fileName: file.name, category: photoCategory, recordId });
      newMediaItems.push(media);
      mediaIds.push(media.id);
    }
  } catch (error) { showToast(error.message || '写真を保存できませんでした。'); return; }
  const existingMediaIds = new Set(current?.mediaIds || []);
  if (photoCategory && existingMediaIds.size) {
    state.media = state.media.map((media) => existingMediaIds.has(media.id) ? { ...media, category: photoCategory } : media);
  }
  state.media.push(...newMediaItems);
  const record = { ...(current || createEmptyRecord()), ...values, id: recordId, mediaIds };
  if (current) state.records = state.records.map((item) => item.id === recordId ? record : item);
  else state.records.unshift(record);
  commit(); closeModal(); showToast(asDraft ? '活動記録を一時保存しました。' : current ? '記録を更新しました。' : '活動を記録しました。');
}

function saveHobby() {
  const form = document.querySelector('#hobby-form'); if (!form.reportValidity()) return;
  const data = new FormData(form); const name = String(data.get('name') || '').trim();
  if (!name) return;
  const hobbyId = data.get('id');
  if (hobbyId) {
    const hobby = state.hobbies.find((item) => item.id === hobbyId);
    if (hobby) Object.assign(hobby, { name, color: data.get('color') });
  } else state.hobbies.push({ id: id(), name, color: data.get('color') || HOBBY_COLORS[0], createdAt: new Date().toISOString() });
  commit(); closeModal(); showToast('趣味を保存しました。');
}

async function saveGallery() {
  const form = document.querySelector('#gallery-form'); if (!form.reportValidity()) return;
  const data = new FormData(form); const files = [...data.getAll('files')].filter((file) => file instanceof File && file.size > 0);
  if (!files.length) { showToast('画像を選択してください。'); return; }
  if (files.length > 20) { showToast('一度に追加できる画像は20枚までです。'); return; }
  if (files.some((file) => file.size > 10 * 1024 * 1024)) { showToast('画像は1枚10MB以下にしてください。クラウド保存の上限です。'); return; }
  try {
    const date = data.get('date') ? dateFromKey(data.get('date')).toISOString() : new Date().toISOString();
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const media = await repo.addMedia(file, { fileName: file.name, category: data.get('category'), capturedAt: date });
      media.caption = String(data.get('caption') || '').trim();
      state.media.push(media);
    }
  } catch (error) { showToast(error.message || '画像を保存できませんでした。'); return; }
  commit(); closeModal(); showToast(`${files.length}枚をギャラリーに追加しました。`);
}

async function shareRecord(recordId) {
  const record = state.records.find((item) => item.id === recordId); if (!record) return;
  const text = buildChatGPTText(record, activityCategoryNameForRecord(record));
  let files = [];
  try {
    for (const mediaId of record.mediaIds || []) {
      const blob = await repo.getBlob(mediaId);
      if (blob && blob.type.startsWith('image/')) files.push(new File([blob], getMedia(mediaId)?.fileName || `activity-${files.length + 1}.jpg`, { type: blob.type }));
    }
  } catch { files = []; }
  try {
    if (navigator.share) {
      const payload = { title: '活動の振り返り', text };
      if (files.length && navigator.canShare?.({ files })) payload.files = files;
      if (navigator.canShare?.(payload) !== false) {
        await navigator.share(payload);
        showToast('共有メニューを開きました。ChatGPTを選択してください。');
        return;
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError') return;
  }
  await copyText(text);
  window.open('https://chatgpt.com/', '_blank', 'noopener,noreferrer');
  showToast(files.length ? '相談文をコピーしました。画像はギャラリーから共有できます。' : '相談文をコピーしてChatGPTを開きました。');
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const area = document.createElement('textarea'); area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area); area.select();
    const success = document.execCommand('copy'); area.remove();
    if (!success) showModal('ChatGPTに相談する', `<div class="field"><label for="share-prompt">文章をコピーしてChatGPTへ貼り付けてください</label><textarea id="share-prompt" readonly>${safeText(text)}</textarea></div>`, { actions: '<div></div><div class="modal-actions-right"><button class="button" data-action="close-modal">閉じる</button><a class="button primary" href="https://chatgpt.com/" target="_blank" rel="noopener">ChatGPTを開く ↗</a></div>' });
    return success;
  }
  return true;
}

async function deleteRecord(recordId) {
  const record = state.records.find((item) => item.id === recordId); if (!record) return;
  if (!confirm('この活動記録を削除しますか？添付写真も削除されます。')) return;
  const ids = new Set(record.mediaIds || []);
  for (const mediaId of ids) { await repo.deleteBlob(mediaId).catch(() => {}); imageUrls.get(mediaId) && URL.revokeObjectURL(imageUrls.get(mediaId)); imageUrls.delete(mediaId); }
  state.media = state.media.filter((media) => !ids.has(media.id));
  state.records = state.records.filter((item) => item.id !== recordId);
  commit(); closeModal(); showToast('活動記録を削除しました。');
}

async function deleteMedia(mediaId) {
  const media = getMedia(mediaId); if (!media) return;
  if (!confirm('この画像を削除しますか？')) return;
  await repo.deleteBlob(mediaId).catch(() => {});
  imageUrls.get(mediaId) && URL.revokeObjectURL(imageUrls.get(mediaId)); imageUrls.delete(mediaId);
  state.media = state.media.filter((item) => item.id !== mediaId);
  state.records = state.records.map((record) => ({ ...record, mediaIds: (record.mediaIds || []).filter((idValue) => idValue !== mediaId) }));
  commit(); closeModal(); showToast('画像を削除しました。');
}

async function exportBackup() {
  try {
    const backup = await repo.makeBackup(state);
    const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
    anchor.href = url; anchor.download = `yohaku-backup-${localDateKey()}.json`; anchor.click(); URL.revokeObjectURL(url);
    showToast('バックアップを書き出しました。');
  } catch (error) { showToast(error.message || 'バックアップを作成できませんでした。'); }
}

async function importBackup(file) {
  if (!file) return;
  if (!confirm('現在の記録をバックアップで置き換えます。続けますか？')) return;
  try {
    const backup = JSON.parse(await file.text());
    state = await repo.restoreBackup(backup); commit(); showToast('バックアップを復元しました。');
  } catch (error) { showToast(error.message || 'バックアップを読み込めませんでした。'); }
}

function deleteHobby(hobbyId) {
  const hobby = hobbyById(hobbyId); if (!hobby) return;
  if (!confirm(`「${hobby.name}」を削除しますか？既存の記録は残り、趣味との関連が外れます。`)) return;
  state.hobbies = state.hobbies.filter((item) => item.id !== hobbyId);
  state.scheduleRules = state.scheduleRules.map((item) => item.hobbyId === hobbyId ? { ...item, hobbyId: '' } : item);
  state.scheduleExceptions = state.scheduleExceptions.map((item) => item.hobbyId === hobbyId ? { ...item, hobbyId: '' } : item);
  state.records = state.records.map((item) => item.hobbyId === hobbyId ? { ...item, hobbyId: '' } : item);
  commit(); showToast('趣味を削除しました。');
}

function findPlan(planId, date) {
  const day = dateFromKey(date);
  return plansForDate(day, state.scheduleRules, state.scheduleExceptions).find((item) => item.id === planId)
    || state.scheduleRules.find((item) => item.id === planId);
}

document.addEventListener('click', async (event) => {
  if (!(event.target instanceof Element)) return;
  if (!appRoot.contains(event.target) && !modalRoot.contains(event.target)) return;
  const target = event.target.closest('button, [data-record-detail], [data-edit-plan], [data-media-detail]');
  if (!target) return;
  if (target.dataset.view) { view = target.dataset.view; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (target.dataset.planMenu) { const plan = findPlan(target.dataset.planMenu, target.dataset.planDate || localDateKey()); if (plan) showPlanForm(plan, target.dataset.planDate); return; }
  if (target.dataset.recordDetail) { showRecordDetail(target.dataset.recordDetail); return; }
  if (target.dataset.mediaDetail) { await showMediaDetail(target.dataset.mediaDetail); return; }
  const planTarget = target.dataset.editPlan ? target : target.closest('[data-edit-plan]');
  if (planTarget) { const plan = findPlan(planTarget.dataset.editPlan, planTarget.dataset.planDate || localDateKey()); if (plan) showPlanForm(plan, planTarget.dataset.planDate); return; }
  if (target.dataset.action === 'new-record') { showRecordForm(); return; }
  if (target.dataset.action === 'new-plan') { showPlanForm(null, target.dataset.date || localDateKey()); return; }
  if (target.dataset.action === 'new-hobby') { showHobbyForm(); return; }
  if (target.dataset.action === 'close-modal') { closeModal(); return; }
  if (target.dataset.action === 'save-plan') { savePlan(); return; }
  if (target.dataset.action === 'delete-plan') { showDeletePlan(target.dataset.planId, target.dataset.planDate); return; }
  if (target.dataset.confirmDeleteOnce) {
    const deletedId = target.dataset.confirmDeleteOnce;
    state.scheduleRules = state.scheduleRules.filter((item) => item.id !== deletedId);
    state.records = state.records.map((record) => record.scheduleRuleId === deletedId ? { ...record, scheduleRuleId: null, updatedAt: new Date().toISOString() } : record);
    commit(); closeModal(); showToast('予定を削除しました。'); return;
  }
  if (target.dataset.deletePlanOne) { deletePlanOne(target.dataset.deletePlanOne, target.dataset.planDate); return; }
  if (target.dataset.deletePlanSeries) { deletePlanSeries(target.dataset.deletePlanSeries); return; }
  if (target.dataset.action === 'save-record-draft') { await saveRecord(true); return; }
  if (target.dataset.action === 'save-record') { await saveRecord(); return; }
  if (target.dataset.action === 'save-hobby') { saveHobby(); return; }
  if (target.dataset.action === 'edit-record') { const record = state.records.find((item) => item.id === target.dataset.recordId); if (record) showRecordForm(record); return; }
  if (target.dataset.action === 'delete-record') { await deleteRecord(target.dataset.recordId); return; }
  if (target.dataset.action === 'share-record') { await shareRecord(target.dataset.recordId); return; }
  if (target.dataset.action === 'save-advice') {
    const record = state.records.find((item) => item.id === target.dataset.recordId); const advice = document.querySelector('#record-advice')?.value.trim();
    if (record) { record.advice = advice || ''; record.updatedAt = new Date().toISOString(); commit(); showRecordDetail(record.id); showToast('助言を保存しました。'); } return;
  }
  if (target.dataset.action === 'gallery-upload') { showGalleryUpload(); return; }
  if (target.dataset.action === 'save-gallery') { await saveGallery(); return; }
  if (target.dataset.action === 'delete-media') { await deleteMedia(target.dataset.mediaId); return; }
  if (target.dataset.action === 'backup') { await exportBackup(); return; }
  if (target.dataset.action === 'restore') { document.querySelector('#backup-file')?.click(); return; }
  if (target.dataset.action === 'cloud-signin') { await connectCloud(false); return; }
  if (target.dataset.action === 'cloud-signup') { await connectCloud(true); return; }
  if (target.dataset.action === 'cloud-sync') { await syncCloud({ manual: true }); return; }
  if (target.dataset.action === 'cloud-signout') { await disconnectCloud(); return; }
  if (target.dataset.action === 'cloud-use-remote') { await finishInitialCloudChoice('remote'); return; }
  if (target.dataset.action === 'cloud-merge') { await finishInitialCloudChoice('merge'); return; }
  if (target.dataset.action === 'install-pwa') {
    if (installPrompt) { installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; render(); }
    else showToast('iPhoneはSafariの共有メニューから「ホーム画面に追加」を選んでください。'); return;
  }
  if (target.dataset.action === 'week-prev') { weekOffset--; render(); return; }
  if (target.dataset.action === 'week-next') { weekOffset++; render(); return; }
  if (target.dataset.action === 'week-today') { weekOffset = 0; render(); return; }
  if (target.dataset.action === 'report-prev') { reportOffset--; render(); return; }
  if (target.dataset.action === 'report-next') { reportOffset++; render(); return; }
  if (target.dataset.action === 'report-current') { reportOffset = 0; render(); return; }
  if (target.dataset.period) { reportPeriod = target.dataset.period; reportOffset = 0; render(); return; }
  if (target.dataset.galleryFilter) { galleryFilter = target.dataset.galleryFilter; render(); return; }
  if (target.dataset.editHobby) { showHobbyForm(hobbyById(target.dataset.editHobby)); return; }
  if (target.dataset.deleteHobby) { deleteHobby(target.dataset.deleteHobby); return; }
});

appRoot.addEventListener('change', (event) => {
  if (event.target.id === 'history-activity-filter') { historyActivityFilter = event.target.value; render(); return; }
  if (event.target.dataset.hobbyColor) {
    const hobby = hobbyById(event.target.dataset.hobbyColor);
    if (hobby) { hobby.color = event.target.value; commit(); showToast('色を更新しました。'); }
  }
});
appRoot.addEventListener('submit', (event) => {
  event.preventDefault();
  if (event.target.id === 'owner-login-form') ownerLogin(event.target);
});

appRoot.addEventListener('click', (event) => {
  if (event.target.matches('[data-open-media]')) showMediaDetail(event.target.dataset.openMedia);
});

modalRoot.addEventListener('click', (event) => {
  const picker = event.target.closest('[data-time-picker]');
  if (event.target.closest('[data-time-toggle]') && picker) {
    if (picker.querySelector('.time-picker-panel').hidden) openTimePicker(picker);
    else closeTimePickers();
    return;
  }
  if (event.target.closest('[data-time-done]') && picker) { closeTimePickers(); picker.querySelector('[data-time-toggle]').focus(); return; }
  if (event.target.closest('[data-time-clear]') && picker) {
    picker.querySelector('input[type="hidden"]').value = '';
    picker.querySelector('[data-time-display]').textContent = '時刻を選択';
    closeTimePickers(); picker.querySelector('[data-time-toggle]').focus(); return;
  }
  const option = event.target.closest('[data-time-number]');
  if (option && picker) {
    selectTimeWheel(option.closest('.time-wheel'), Number(option.dataset.timeNumber), true);
    updateTimePicker(picker); return;
  }
  if (!picker) closeTimePickers();
  if (event.target.matches('[data-close-modal]')) closeModal();
  if (event.target.matches('[data-open-media]')) showMediaDetail(event.target.dataset.openMedia);
});
modalRoot.addEventListener('scroll', (event) => {
  const wheel = event.target;
  if (!(wheel instanceof HTMLElement) || !wheel.matches('.time-wheel')) return;
  const picker = wheel.closest('[data-time-picker]');
  if (picker.querySelector('.time-picker-panel').hidden) return;
  selectTimeWheel(wheel, Math.round(wheel.scrollTop / 36));
  updateTimePicker(picker);
}, true);
modalRoot.addEventListener('keydown', (event) => {
  const picker = event.target.closest('[data-time-picker]');
  if (!picker || picker.querySelector('.time-picker-panel').hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation(); closeTimePickers();
    picker.querySelector('[data-time-toggle]').focus(); return;
  }
  if (event.target.matches('[data-time-text]') && event.key === 'Enter') {
    event.preventDefault(); applyTimeText(event.target); return;
  }
  if (!event.target.matches('.time-wheel')) return;
  const wheel = event.target;
  const current = Number(wheel.dataset.selected || 0);
  const next = { ArrowUp: current - 1, ArrowDown: current + 1, Home: 0, End: wheel.children.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault(); selectTimeWheel(wheel, next, true); updateTimePicker(picker);
});
modalRoot.addEventListener('change', (event) => {
  if (event.target.matches('[data-time-text]')) { applyTimeText(event.target); return; }
  const form = event.target.closest('#record-form');
  if (!form) return;
  if (event.target.matches('[name="syncCategories"]')) {
    if (event.target.checked) {
      const category = form.elements.activityCategory.value || form.elements.category.value;
      if (category) {
        form.elements.activityCategory.value = category;
        form.elements.category.value = category;
      }
    }
    return;
  }
  if (!event.target.matches('#record-category, #media-category') || !form.elements.syncCategories.checked || !event.target.value) return;
  const other = event.target.id === 'record-category' ? form.elements.category : form.elements.activityCategory;
  other.value = event.target.value;
});
modalRoot.addEventListener('submit', (event) => event.preventDefault());

document.addEventListener('change', (event) => {
  if (event.target.id === 'backup-file') importBackup(event.target.files?.[0]);
});

document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); installPrompt = event; if (view === 'settings') render(); });
window.addEventListener('appinstalled', () => { installPrompt = null; showToast('ホーム画面に追加しました。'); });
window.addEventListener('online', () => { if (cloudGateway?.session?.user?.id) queueCloudSync(); });

// Pull down from the top in the installed app to refresh the journal.
function enablePullToRefresh() {
  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  if (!standalone || !('ontouchstart' in window)) return;
  document.documentElement.classList.add('standalone-pull-refresh');
  let gesture = null;
  let refreshing = false;
  const indicator = document.createElement('div');
  indicator.className = 'pull-refresh-indicator';
  indicator.setAttribute('role', 'status');
  indicator.hidden = true;
  document.body.append(indicator);

  function resetGesture() {
    gesture = null;
    if (!refreshing) {
      indicator.hidden = true;
      indicator.style.transform = '';
    }
  }
  function hasUnsavedSettings() {
    return [...document.querySelectorAll('#cloud-form input')].some((input) => input.value !== input.defaultValue);
  }
  async function refresh() {
    if (refreshing || cloudSyncing || modalRoot.children.length || hasUnsavedSettings()) return;
    refreshing = true;
    indicator.hidden = false;
    indicator.style.transform = '';
    indicator.textContent = '更新中…';
    indicator.classList.add('is-refreshing');
    try {
      if (!navigator.onLine) { showToast('オフラインです。保存済みの記録を表示しています。'); return; }
      if (cloudGateway?.session?.user?.id) {
        const synced = await syncCloud({ manual: false });
        if (!synced) return;
      } else render();
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration().catch(() => null);
        if (registration) await registration.update().catch(() => {});
      }
      if (modalRoot.children.length || hasUnsavedSettings()) {
        showToast('編集中の内容を保存してから画面を更新してください。');
        return;
      }
      try { sessionStorage.setItem('yohaku.refresh-view', view); } catch {}
      location.reload();
    } finally {
      refreshing = false;
      indicator.classList.remove('is-refreshing');
      resetGesture();
    }
  }
  window.addEventListener('touchstart', (event) => {
    if (refreshing || cloudSyncing || modalRoot.children.length || hasUnsavedSettings() || event.touches.length !== 1 || window.scrollY > 0) return;
    if (event.target.closest?.('input, textarea, select, button, .week-grid, .time-wheel')) return;
    gesture = { x: event.touches[0].clientX, y: event.touches[0].clientY, distance: 0 };
  }, { passive: true });
  window.addEventListener('touchmove', (event) => {
    if (!gesture || event.touches.length !== 1 || window.scrollY > 0) { resetGesture(); return; }
    const dx = event.touches[0].clientX - gesture.x;
    const dy = event.touches[0].clientY - gesture.y;
    if (dy < -8 || Math.abs(dx) > Math.max(12, dy)) { resetGesture(); return; }
    if (dy <= 8) return;
    if (event.cancelable) event.preventDefault();
    gesture.distance = Math.min(dy * 0.5, 110);
    indicator.hidden = false;
    indicator.style.transform = 'translateY(' + Math.min(gesture.distance, 72) + 'px)';
    indicator.textContent = gesture.distance >= 60 ? '離して更新' : '下に引いて更新';
  }, { passive: false });
  window.addEventListener('touchend', () => {
    const shouldRefresh = gesture && gesture.distance >= 60;
    resetGesture();
    if (shouldRefresh) refresh().catch(() => showToast('更新できませんでした。もう一度お試しください。'));
  }, { passive: true });
  window.addEventListener('touchcancel', resetGesture, { passive: true });
}
enablePullToRefresh();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  let hadController = Boolean(navigator.serviceWorker.controller);
  let updateAvailable = false;
  let settingsEdited = false;
  let lastUpdateCheck = 0;
  let registration;
  document.addEventListener('input', (event) => {
    if (event.target.closest?.('#cloud-form')) settingsEdited = true;
  });
  function offerAppUpdate() {
    updateAvailable = true;
    const banner = document.querySelector('#app-update-banner') || document.createElement('div');
    banner.id = 'app-update-banner';
    banner.className = 'app-update-banner';
    banner.setAttribute('role', 'status');
    banner.innerHTML = '<span>余白の新しい版を準備しました。</span><button type="button" class="button primary small">更新する</button>';
    if (!banner.isConnected) document.body.append(banner);
    banner.querySelector('button').onclick = () => {
      if (modalRoot.children.length || cloudSyncing) {
        showToast('編集中の内容を保存し、同期が終わってから更新してください。');
        return;
      }
      if (settingsEdited && !confirm('入力中の設定を破棄して更新しますか？')) return;
      location.reload();
    };
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) { hadController = true; return; }
    if (!modalRoot.children.length && !settingsEdited && !cloudSyncing && document.visibilityState === 'visible') {
      location.reload();
    } else offerAppUpdate();
  });
  function checkAppUpdate() {
    if (!registration || !navigator.onLine || Date.now() - lastUpdateCheck < 60000) return;
    lastUpdateCheck = Date.now();
    registration.update().catch(() => {});
    if (updateAvailable && !modalRoot.children.length) offerAppUpdate();
  }
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((result) => {
    registration = result;
    checkAppUpdate();
  }).catch(() => {});
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkAppUpdate();
  });
  window.addEventListener('online', checkAppUpdate);
}
render();
