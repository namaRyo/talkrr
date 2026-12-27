import { test } from "node:test";
import assert from "node:assert/strict";
import { newKey, openKey } from "../public/crypto.js";

const records = new Map();
const keyOf = (key) => JSON.stringify(key);
let failNextOpen = false;

function request(transaction, run) {
  const result = {};
  queueMicrotask(() => {
    try {
      result.result = run();
      result.onsuccess?.();
      transaction.oncomplete?.();
    } catch (error) {
      result.error = transaction.error = error;
      result.onerror?.();
      transaction.onabort?.();
    }
  });
  return result;
}

const objectStore = (transaction) => ({
  createIndex() {},
  put(value) { return request(transaction, () => { records.set(keyOf([value.room, value.id]), value); }); },
  delete(key) { return request(transaction, () => { records.delete(keyOf(key)); }); },
  index() {
    return {
      getAll({ only: room }) { return request(transaction, () => [...records.values()].filter((r) => r.room === room)); },
      getAllKeys({ only: room }) { return request(transaction, () => [...records.values()].filter((r) => r.room === room).map((r) => [r.room, r.id])); },
    };
  },
});

globalThis.IDBKeyRange = { only: (value) => ({ only: value }) };
globalThis.indexedDB = {
  open() {
    const result = { result: { close() {}, createObjectStore: () => objectStore({}), transaction: () => {
      const transaction = {};
      transaction.objectStore = () => objectStore(transaction);
      return transaction;
    } } };
    queueMicrotask(() => {
      if (failNextOpen) {
        failNextOpen = false;
        result.error = new Error("一時的なオープン失敗");
        result.onerror?.();
        return;
      }
      result.onupgradeneeded?.();
      result.onsuccess?.();
    });
    return result;
  },
  deleteDatabase() {
    const result = {};
    queueMicrotask(() => { records.clear(); result.onsuccess?.(); });
    return result;
  },
};

const { deleteLocalHistory, deleteLocalRoom, deleteMessage, localMessages, saveMessage } = await import("../public/local.js");

test("ブラウザ履歴は暗号文で保存し、本文と画像データを復元できる", async () => {
  const key = await openKey(newKey());
  const data = new Uint8Array([1, 2, 3, 250]).buffer;
  await saveMessage("room-1", { id: 1, at: 123, text: "秘密の本文", data }, key);
  assert.equal(records.size, 1);
  assert.ok(!JSON.stringify([...records.values()]).includes("秘密の本文"));
  assert.ok(![...records.values()][0].data);
  const [message] = await localMessages("room-1", key);
  assert.equal(message.text, "秘密の本文");
  assert.deepEqual(new Uint8Array(message.data), new Uint8Array(data));
  await deleteMessage("room-1", 1);
  assert.deepEqual(await localMessages("room-1", key), []);
  await saveMessage("room-1", { id: 2, text: "削除" }, key);
  await saveMessage("room-2", { id: 3, text: "別の部屋" }, key);
  await deleteLocalRoom("room-1");
  assert.deepEqual(await localMessages("room-1", key), []);
  assert.equal((await localMessages("room-2", key))[0].text, "別の部屋");
  await deleteLocalHistory();
  assert.equal(records.size, 0);
});

test("IndexedDBのオープンに一時的に失敗しても次の保存で開き直す", async () => {
  const key = await openKey(newKey());
  failNextOpen = true;
  await assert.rejects(saveMessage("room-retry", { id: 1, at: 123, text: "再接続後の本文" }, key), /一時的なオープン失敗/);
  await saveMessage("room-retry", { id: 1, at: 123, text: "再接続後の本文" }, key);
  const [message] = await localMessages("room-retry", key);
  assert.equal(message.text, "再接続後の本文");
  await deleteLocalHistory();
});
