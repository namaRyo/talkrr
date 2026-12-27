import { fromBase64, toBase64 } from "./crypto.js";

let opened;

function open() {
  if (opened) return opened;
  const pending = new Promise((resolve, reject) => {
    const request = indexedDB.open("talkrr-history", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("messages", { keyPath: ["room", "id"] });
      store.createIndex("room", "room");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { if (opened === pending) opened = null; };
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      if (opened === pending) opened = null;
      reject(request.error);
    };
  });
  opened = pending;
  return pending;
}

async function store(mode, action) {
  try {
    const db = await open();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("messages", mode);
      const request = action(transaction.objectStore("messages"));
      let result;
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) {
    const current = opened;
    opened = null;
    current?.then((db) => db.close()).catch(() => {});
    throw error;
  }
}

export async function localMessages(room, keyReady) {
  const records = await store("readonly", (s) => s.index("room").getAll(IDBKeyRange.only(room)));
  const key = await keyReady;
  const list = await Promise.all(records.map(async (record) => {
    const message = await key.open(record.body);
    if (message.data) message.data = fromBase64(message.data).buffer;
    return message;
  }));
  return list.sort((a, b) => a.id - b.id);
}

export async function saveMessage(room, message, keyReady) {
  const data = message.data ? toBase64(new Uint8Array(message.data)) : undefined;
  const body = await (await keyReady).seal({ ...message, data, room: undefined });
  return store("readwrite", (s) => s.put({ room, id: message.id, body }));
}

export function deleteMessage(room, id) {
  return store("readwrite", (s) => s.delete([room, id]));
}

export async function deleteLocalHistory() {
  if (opened) (await opened).close();
  opened = null;
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase("talkrr-history");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function deleteLocalRoom(room) {
  const ids = await store("readonly", (s) => s.index("room").getAllKeys(IDBKeyRange.only(room)));
  await Promise.all(ids.map((key) => store("readwrite", (s) => s.delete(key))));
}
