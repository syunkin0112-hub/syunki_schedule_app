import { id } from './domain.js';

const STATE_KEY = 'yohaku.state.v1';
const DB_NAME = 'yohaku-media';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';

function blankState() {
  return {
    schemaVersion: 1,
    profile: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Tokyo' },
    hobbies: [],
    scheduleRules: [],
    scheduleExceptions: [],
    records: [],
    media: [],
  };
}

function openMediaDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('このブラウザーでは画像保存を利用できません。'));
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) database.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('画像保存領域を開けませんでした。'));
  });
}

async function mediaTransaction(mode, callback) {
  const database = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
    const request = callback(store);
    if (request) {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('画像データにアクセスできませんでした。'));
    } else {
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error || new Error('画像データを保存できませんでした。'));
    }
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => database.close();
  });
}

export class LocalRepository {
  constructor() {
    this.kind = 'local';
  }

  load() {
    try {
      const serialized = localStorage.getItem(STATE_KEY);
      if (!serialized) return blankState();
      const state = JSON.parse(serialized);
      return { ...blankState(), ...state, profile: { ...blankState().profile, ...state.profile } };
    } catch {
      return blankState();
    }
  }

  save(state) {
    localStorage.setItem(STATE_KEY, JSON.stringify({ ...state, schemaVersion: 1 }));
  }

  async putBlob(mediaId, blob) {
    await mediaTransaction('readwrite', (store) => store.put(blob, mediaId));
  }

  async getBlob(mediaId) {
    return mediaTransaction('readonly', (store) => store.get(mediaId));
  }

  async deleteBlob(mediaId) {
    await mediaTransaction('readwrite', (store) => store.delete(mediaId));
  }

  async clearMedia() {
    await mediaTransaction('readwrite', (store) => store.clear());
  }

  async makeBackup(state) {
    const files = [];
    for (const media of state.media || []) {
      const blob = await this.getBlob(media.id);
      if (blob) files.push({ id: media.id, dataUrl: await blobToDataUrl(blob) });
    }
    return { format: 'yohaku-backup', version: 1, exportedAt: new Date().toISOString(), state, files };
  }

  async restoreBackup(backup) {
    if (backup?.format !== 'yohaku-backup' || !backup.state || !Array.isArray(backup.state.records)) {
      throw new Error('余白のバックアップ形式ではありません。');
    }
    for (const file of backup.files || []) {
      if (!file.id || !file.dataUrl) continue;
      const response = await fetch(file.dataUrl);
      await this.putBlob(file.id, await response.blob());
    }
    const state = { ...blankState(), ...backup.state, schemaVersion: 1 };
    this.save(state);
    return state;
  }

  async addMedia(blob, details = {}) {
    const mediaId = id();
    await this.putBlob(mediaId, blob);
    return {
      id: mediaId,
      fileName: details.fileName || 'image',
      mimeType: blob.type || 'application/octet-stream',
      size: blob.size || 0,
      capturedAt: details.capturedAt || new Date().toISOString(),
      category: details.category || 'photo',
      recordId: details.recordId || null,
      createdAt: new Date().toISOString(),
    };
  }
}

export async function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('画像の読み込みに失敗しました。'));
    reader.readAsDataURL(blob);
  });
}

export function createRepository() {
  return new LocalRepository();
}

export function createEmptyRecord() {
  return {
    id: id(),
    hobbyId: '',
    activityCategory: '',
    title: '',
    startedAt: '',
    endedAt: '',
    reflection: '',
    advice: '',
    plannedTitle: '',
    plannedStartAt: '',
    plannedEndAt: '',
    scheduleRuleId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}
