const CONFIG_KEY = 'yohaku.supabase.config.v1';
const SESSION_PREFIX = 'yohaku.supabase.session.';
const BUCKET = 'activity-media';

function byId(items = []) { return new Map(items.map((item) => [item.id, item])); }
function equal(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
function apiPath(path) { return path.split('/').map((part, index) => index === 0 ? part : encodeURIComponent(part)).join('/'); }

export function readCloudConfig() {
  try { return JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null'); }
  catch { return null; }
}

export function writeCloudConfig(config) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}

export function validateCloudConfig(urlValue, keyValue) {
  let url;
  try { url = new URL(String(urlValue || '').trim()); }
  catch { throw new Error('SupabaseのURLを確認してください。'); }
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const supabaseHost = url.hostname === 'supabase.co' || url.hostname.endsWith('.supabase.co');
  if ((!supabaseHost && !localHost) || (url.protocol !== 'https:' && !(localHost && url.protocol === 'http:'))) {
    throw new Error('SupabaseのHTTPS URL（ローカル開発時はlocalhost）を入力してください。');
  }
  const key = String(keyValue || '').trim();
  if (!key) throw new Error('公開用のpublishable/anon keyを入力してください。');
  if (key.startsWith('sb_secret_')) throw new Error('secret keyはブラウザーに入力できません。publishable keyを使ってください。');
  if (key.startsWith('eyJ')) {
    try {
      const payload = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (payload.role === 'service_role') throw new Error('service_role keyはブラウザーに入力できません。anon keyを使ってください。');
    } catch (error) {
      if (error instanceof Error && error.message.includes('service_role')) throw error;
    }
  }
  return { url: url.origin, anonKey: key };
}

export class SupabaseGateway {
  constructor(config, { persistSession = true } = {}) {
    this.persistSession = persistSession;
    this.config = validateCloudConfig(config?.url, config?.anonKey);
    this.base = this.config.url;
    this.sessionKey = `${SESSION_PREFIX}${new URL(this.base).hostname}`;
    if (!this.persistSession) {
      try { localStorage.removeItem(this.sessionKey); } catch {}
    }
    this.session = this.loadSession();
  }

  loadSession() {
    if (!this.persistSession) return null;
    try { return JSON.parse(localStorage.getItem(this.sessionKey) || 'null'); }
    catch { return null; }
  }

  saveSession(session) {
    this.session = session;
    if (!this.persistSession) { localStorage.removeItem(this.sessionKey); return; }
    if (session) localStorage.setItem(this.sessionKey, JSON.stringify(session));
    else localStorage.removeItem(this.sessionKey);
  }

  async request(path, { method = 'GET', body, headers = {}, auth = true, retry = true } = {}) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set('apikey', this.config.anonKey);
    if (auth && this.session?.access_token) requestHeaders.set('Authorization', `Bearer ${this.session.access_token}`);
    let requestBody = body;
    if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !(body instanceof FormData)) {
      requestHeaders.set('Content-Type', 'application/json');
      requestBody = JSON.stringify(body);
    }
    const response = await fetch(`${this.base}${path}`, { method, headers: requestHeaders, body: requestBody });
    if (response.status === 401 && auth && retry && this.session?.refresh_token && !path.includes('/auth/v1/')) {
      await this.refreshSession();
      return this.request(path, { method, body, headers, auth, retry: false });
    }
    if (!response.ok) {
      let details = '';
      try {
        const value = await response.json();
        details = value.msg || value.message || value.error_description || value.error || '';
      } catch { details = await response.text().catch(() => ''); }
      const error = new Error(details || `Supabase request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') || '';
    return contentType.includes('application/json') ? response.json() : response.blob();
  }

  async signUp(email, password) {
    const query = new URLSearchParams({ redirect_to: location.origin });
    const result = await this.request(`/auth/v1/signup?${query}`, { method: 'POST', body: { email, password }, auth: false });
    if (result?.access_token) this.saveSession(result);
    return result;
  }

  async signIn(email, password) {
    const result = await this.request('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password }, auth: false });
    this.saveSession(result);
    return result;
  }

  async refreshSession() {
    if (!this.session?.refresh_token) throw new Error('ログイン状態を更新できません。もう一度ログインしてください。');
    const result = await this.request('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: this.session.refresh_token }, auth: false, retry: false });
    this.saveSession(result);
    return result;
  }

  async signOut() {
    try { if (this.session?.access_token) await this.request('/auth/v1/logout?scope=local', { method: 'POST' }); }
    finally { this.saveSession(null); }
  }

  async table(table, filters = {}) {
    const result = [];
    for (let offset = 0; ; offset += 1000) {
      const params = new URLSearchParams({ select: '*', limit: '1000', offset: String(offset), ...filters });
      const page = await this.request(`/rest/v1/${table}?${params}`);
      result.push(...page);
      if (page.length < 1000) return result;
    }
  }

  async upsert(table, rows) {
    if (!rows.length) return;
    for (let start = 0; start < rows.length; start += 200) {
      const chunk = rows.slice(start, start + 200);
      await this.request(`/rest/v1/${table}?on_conflict=id`, {
        method: 'POST', body: chunk,
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      });
    }
  }

  async deleteIds(table, ids) {
    const validIds = ids.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
    if (validIds.length !== ids.length) throw new Error('UUID形式でないデータIDがあり、クラウド削除を中止しました。');
    for (let start = 0; start < validIds.length; start += 100) {
      const chunk = validIds.slice(start, start + 100);
      if (!chunk.length) continue;
      const params = new URLSearchParams({ id: `in.(${chunk.join(',')})` });
      await this.request(`/rest/v1/${table}?${params}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    }
  }

  async upload(path, blob) {
    return this.request(`/storage/v1/object/${BUCKET}/${apiPath(path)}`, {
      method: 'POST', body: blob,
      headers: { 'Content-Type': blob.type || 'application/octet-stream', 'x-upsert': 'true' },
    });
  }

  async download(path) {
    return this.request(`/storage/v1/object/${BUCKET}/${apiPath(path)}`);
  }

  async removeFiles(paths) {
    if (!paths.length) return;
    try { await this.request(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', body: { prefixes: paths } }); }
    catch (error) { if (error.status !== 404) throw error; }
  }

  async readRemoteState() {
    const userId = this.session?.user?.id;
    if (!userId) throw new Error('ログイン状態を確認できません。もう一度ログインしてください。');
    const [profiles, hobbies, rules, exceptions, records, assets] = await Promise.all([
      this.table('profiles', { id: `eq.${userId}` }),
      this.table('hobbies', { order: 'sort_order.asc,created_at.asc' }),
      this.table('schedule_rules', { order: 'created_at.asc' }),
      this.table('schedule_exceptions', { order: 'occurrence_date.asc' }),
      this.table('activity_records', { order: 'started_at.desc' }),
      this.table('media_assets', { order: 'created_at.asc' }),
    ]);
    const media = assets.map((item) => ({
      id: item.id, fileName: item.file_name, mimeType: item.mime_type, size: Number(item.byte_size || 0),
      capturedAt: item.captured_at, category: item.category, recordId: item.record_id || null,
      createdAt: item.created_at, caption: item.caption || '', objectPath: item.object_path,
    }));
    const mediaByRecord = new Map();
    for (const item of media) {
      if (!item.recordId) continue;
      const ids = mediaByRecord.get(item.recordId) || [];
      ids.push(item.id); mediaByRecord.set(item.recordId, ids);
    }
    return {
      schemaVersion: 1,
      profile: { displayName: profiles[0]?.display_name || '', timezone: profiles[0]?.timezone || 'UTC' },
      hobbies: hobbies.map((item) => ({ id: item.id, name: item.name, color: item.color, createdAt: item.created_at, sortOrder: item.sort_order })),
      scheduleRules: rules.map((item) => ({
        id: item.id, userId: item.user_id, hobbyId: item.hobby_id || '', activityCategory: item.activity_category || '', title: item.title,
        repeat: item.repeat, weekday: item.weekday, date: item.scheduled_date,
        startTime: item.start_time?.slice(0, 5) || '', endTime: item.end_time?.slice(0, 5) || '',
        isFreeDay: item.is_free_day, activeFrom: item.active_from, activeUntil: item.active_until,
        createdAt: item.created_at, updatedAt: item.updated_at,
      })),
      scheduleExceptions: exceptions.map((item) => ({
        id: item.id, userId: item.user_id, ruleId: item.rule_id, date: item.occurrence_date,
        action: item.action, title: item.title, hobbyId: item.hobby_id || '', activityCategory: item.activity_category || '',
        startTime: item.start_time?.slice(0, 5) || '', endTime: item.end_time?.slice(0, 5) || '', isFreeDay: item.is_free_day,
      })),
      records: records.map((item) => ({
        id: item.id, hobbyId: item.hobby_id || '', activityCategory: item.activity_category || '', scheduleRuleId: item.schedule_rule_id || null,
        title: item.title, startedAt: item.started_at, endedAt: item.ended_at || '', isDraft: Boolean(item.is_draft), reflection: item.reflection || '',
        advice: item.advice || '', plannedTitle: item.planned_title || '',
        plannedStartAt: item.planned_start_at || '', plannedEndAt: item.planned_end_at || '',
        createdAt: item.created_at, updatedAt: item.updated_at, mediaIds: mediaByRecord.get(item.id) || [],
      })),
      media,
    };
  }

  async pullState(repository) {
    const remote = await this.readRemoteState();
    for (let start = 0; start < remote.media.length; start += 3) {
      await Promise.all(remote.media.slice(start, start + 3).map(async (item) => {
        const existing = await repository.getBlob(item.id);
        if (existing) return;
        const blob = await this.download(item.objectPath);
        await repository.putBlob(item.id, blob);
      }));
    }
    return remote;
  }

  async syncState(baseState, localState, repository) {
    const remote = await this.readRemoteState();
    const base = baseState || emptyState();
    const desired = {
      schemaVersion: 1,
      profile: mergeProfile(base.profile, localState.profile, remote.profile),
      hobbies: mergeCollection(base.hobbies, localState.hobbies, remote.hobbies),
      scheduleRules: mergeCollection(base.scheduleRules, localState.scheduleRules, remote.scheduleRules),
      scheduleExceptions: mergeCollection(base.scheduleExceptions, localState.scheduleExceptions, remote.scheduleExceptions),
      records: mergeCollection(base.records, localState.records, remote.records),
      media: mergeCollection(base.media, localState.media, remote.media),
    };
    const remoteMedia = byId(remote.media);
    const mediaToDelete = remote.media.filter((item) => !byId(desired.media).has(item.id));

    for (const item of desired.media) {
      let blob = await repository.getBlob(item.id);
      if (!blob && remoteMedia.has(item.id)) {
        blob = await this.download(item.objectPath || remoteMedia.get(item.id).objectPath);
        await repository.putBlob(item.id, blob);
      }
      if (!remoteMedia.has(item.id)) {
        if (!blob) throw new Error(`画像「${item.fileName || item.id}」がこの端末にありません。バックアップから復元してください。`);
        item.objectPath = `${this.session.user.id}/${item.id}`;
        await this.upload(item.objectPath, blob);
      } else item.objectPath = item.objectPath || remoteMedia.get(item.id).objectPath;
    }

    const userId = this.session.user.id;
    const desiredRows = stateToRows(desired, userId);
    const remoteRows = stateToRows(remote, userId);
    const tableConfigs = [
      ['hobbies', 'hobbies'], ['schedule_rules', 'scheduleRules'], ['schedule_exceptions', 'scheduleExceptions'],
      ['activity_records', 'records'], ['media_assets', 'media'],
    ];
    for (const [tableName, key] of tableConfigs) {
      const remoteById = byId(remoteRows[key]);
      const changed = desiredRows[key].filter((row) => !equal(row, remoteById.get(row.id)));
      await this.upsert(tableName, changed);
    }
    const profileRow = desiredRows.profile;
    if (!equal(profileRow, remoteRows.profile)) await this.upsert('profiles', [profileRow]);

    if (mediaToDelete.length) await this.removeFiles(mediaToDelete.map((item) => item.objectPath).filter(Boolean));
    for (const [tableName, key] of [['media_assets', 'media'], ['schedule_exceptions', 'scheduleExceptions'], ['activity_records', 'records'], ['schedule_rules', 'scheduleRules'], ['hobbies', 'hobbies']]) {
      const desiredIds = new Set(desired[key].map((item) => item.id));
      await this.deleteIds(tableName, remote[key].filter((item) => !desiredIds.has(item.id)).map((item) => item.id));
    }
    return desired;
  }
}

function emptyState() {
  return { schemaVersion: 1, profile: { displayName: '', timezone: 'UTC' }, hobbies: [], scheduleRules: [], scheduleExceptions: [], records: [], media: [] };
}

function mergeProfile(base = {}, local = {}, remote = {}) {
  return equal(base, local) ? { ...remote } : { ...remote, ...local };
}

function mergeCollection(baseItems = [], localItems = [], remoteItems = []) {
  const base = byId(baseItems); const local = byId(localItems); const remote = byId(remoteItems);
  const result = new Map(remote);
  for (const [id, item] of base) if (!local.has(id)) result.delete(id);
  for (const [id, item] of local) {
    if (!base.has(id) || !equal(item, base.get(id))) result.set(id, item);
  }
  return [...result.values()];
}

function stateToRows(state, userId) {
  const val = (value) => value || null;
  return {
    profile: {
      id: userId,
      display_name: state.profile?.displayName || '',
      timezone: state.profile?.timezone || 'UTC',
    },
    hobbies: state.hobbies.map((item, index) => ({
      id: item.id, user_id: userId, name: item.name, color: item.color || '#a58aff',
      sort_order: Number(item.sortOrder ?? index), created_at: item.createdAt || new Date().toISOString(),
    })),
    scheduleRules: state.scheduleRules.map((item) => ({
      id: item.id, user_id: userId, hobby_id: val(item.hobbyId), title: item.title,
      activity_category: val(item.activityCategory),
      repeat: item.repeat || 'weekly', weekday: item.repeat === 'weekly' ? Number(item.weekday) : null,
      scheduled_date: item.repeat === 'once' ? val(item.date) : null,
      start_time: val(item.startTime), end_time: val(item.endTime), is_free_day: Boolean(item.isFreeDay),
      active_from: val(item.activeFrom), active_until: val(item.activeUntil),
      created_at: item.createdAt || new Date().toISOString(), updated_at: item.updatedAt || item.createdAt || new Date().toISOString(),
    })),
    scheduleExceptions: state.scheduleExceptions.map((item) => ({
      id: item.id, user_id: userId, rule_id: item.ruleId, occurrence_date: item.date,
      action: item.action, title: val(item.title), hobby_id: val(item.hobbyId), activity_category: val(item.activityCategory),
      start_time: val(item.startTime), end_time: val(item.endTime), is_free_day: item.isFreeDay ?? null,
    })),
    records: state.records.map((item) => ({
      id: item.id, user_id: userId, hobby_id: val(item.hobbyId), schedule_rule_id: val(item.scheduleRuleId),
      activity_category: val(item.activityCategory),
      title: item.title, started_at: item.startedAt, ended_at: val(item.endedAt), is_draft: Boolean(item.isDraft), reflection: item.reflection || '',
      advice: item.advice || '', planned_title: item.plannedTitle || '',
      planned_start_at: val(item.plannedStartAt), planned_end_at: val(item.plannedEndAt),
      created_at: item.createdAt || new Date().toISOString(), updated_at: item.updatedAt || item.createdAt || new Date().toISOString(),
    })),
    media: state.media.map((item) => ({
      id: item.id, user_id: userId, record_id: val(item.recordId),
      object_path: item.objectPath || `${userId}/${item.id}`, file_name: item.fileName || '',
      mime_type: item.mimeType || 'application/octet-stream', byte_size: Number(item.size || 0),
      category: item.category || 'photo', caption: item.caption || '',
      captured_at: item.capturedAt || item.createdAt || new Date().toISOString(),
      created_at: item.createdAt || new Date().toISOString(),
    })),
  };
}

export function cloudHasData(state) {
  return Boolean(state && ['hobbies', 'scheduleRules', 'scheduleExceptions', 'records', 'media'].some((key) => state[key]?.length));
}

export function combineInitialStates(local, remote) {
  const combine = (left = [], right = []) => {
    const merged = new Map(right.map((item) => [item.id, item]));
    for (const item of left) merged.set(item.id, item);
    return [...merged.values()];
  };
  return {
    schemaVersion: 1,
    profile: { ...remote.profile, ...local.profile },
    hobbies: combine(local.hobbies, remote.hobbies),
    scheduleRules: combine(local.scheduleRules, remote.scheduleRules),
    scheduleExceptions: combine(local.scheduleExceptions, remote.scheduleExceptions),
    records: combine(local.records, remote.records),
    media: combine(local.media, remote.media),
  };
}
