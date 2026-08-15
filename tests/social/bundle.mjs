// src/stores/conversations.ts
import { defineStore } from "pinia";
import { ref, computed } from "vue";

// tests/social/stubs/preferences.js
var __store = /* @__PURE__ */ new Map();
var Preferences = {
  async get({ key }) {
    return { value: __store.has(key) ? __store.get(key) : null };
  },
  async set({ key, value }) {
    __store.set(key, value);
  },
  async remove({ key }) {
    __store.delete(key);
  }
};
function __reset() {
  __store.clear();
}

// tests/social/stubs/empty.js
var Filesystem = { async writeFile() {
} };
var Directory = { Documents: "DOCUMENTS" };
var Encoding = { UTF8: "utf8" };
var marked = async (s) => s;
var bleService = { getDeviceAddressByPubkey: () => void 0, getPeersSortedByDistance: () => [] };
async function transportSend() {
  return null;
}
var useSettingsStore = () => ({ settings: {} });
async function loadConversations() {
  return [];
}
async function saveConversations() {
}
async function loadMessages() {
  return [];
}
async function saveMessages() {
}
var debugLogger = {
  info() {
  },
  warn() {
  },
  error() {
  },
  success() {
  },
  debug() {
  }
};

// src/stores/conversations.ts
var CONVERSATIONS_KEY = "immunechat_conversations";
var CONTACTS_KEY = "immunechat_contacts";
var PENDING_QUEUE_KEY = "immunechat_pending_queue";
var PENDING_TTL_MS = 24 * 60 * 60 * 1e3;
var _pendingRetentionMs = PENDING_TTL_MS;
var ACK_WAITING_KEY = "immunechat_ack_waiting";
var ACK_TTL_MS = 3 * 60 * 60 * 1e3;
var LEGACY_SOCIAL_TS = 1;
var useConversationsStore = defineStore("conversations", () => {
  const conversations = ref(/* @__PURE__ */ new Map());
  const ackWaitingMap = ref(/* @__PURE__ */ new Map());
  const pendingQueue = ref([]);
  const messages = ref(/* @__PURE__ */ new Map());
  const contacts = ref(/* @__PURE__ */ new Map());
  const followTimestamps = ref(/* @__PURE__ */ new Map());
  const blockTimestamps = ref(/* @__PURE__ */ new Map());
  const followList = computed(() => new Set([...followTimestamps.value.entries()].filter(([, ts]) => ts > 0).map(([k]) => k)));
  const blockList = computed(() => new Set([...blockTimestamps.value.entries()].filter(([, ts]) => ts > 0).map(([k]) => k)));
  async function load() {
    const convArr = await loadConversations();
    convArr.forEach((c) => conversations.value.set(c.id, c));
    await _migrateLegacyStoreKeys();
    const { value: contactValue } = await Preferences.get({ key: CONTACTS_KEY });
    if (contactValue) {
      const data = JSON.parse(contactValue);
      data.contacts?.forEach((p) => contacts.value.set(p.publicKey, p));
      if (data.followTimestamps) {
        Object.entries(data.followTimestamps).forEach(([k, ts]) => followTimestamps.value.set(k, ts));
      } else {
        data.following?.forEach((k) => followTimestamps.value.set(k, LEGACY_SOCIAL_TS));
      }
      if (data.blockTimestamps) {
        Object.entries(data.blockTimestamps).forEach(([k, ts]) => blockTimestamps.value.set(k, ts));
      } else {
        data.blocked?.forEach((k) => blockTimestamps.value.set(k, LEGACY_SOCIAL_TS));
      }
    }
    const invalidIds = [];
    for (const [id, conv] of conversations.value.entries()) {
      const pubkey = conv.peerPublicKey ?? conv.peerPubkey;
      const isInvalid = !pubkey || pubkey === "undefined" || pubkey.length < 8 || pubkey.startsWith("peer_") || !/^[0-9a-f]+$/.test(pubkey);
      if (isInvalid) {
        invalidIds.push(id);
      }
    }
    for (const id of invalidIds) {
      conversations.value.delete(id);
      await saveMessages(id, []);
      await Preferences.remove({ key: `msgs_${id}` });
    }
    if (invalidIds.length > 0) await _saveConversations();
    debugLogger.info("APP", `load() followList restored`, `count=${followList.value.size} keys=[${Array.from(followList.value).map((k) => k.slice(0, 8)).join(",")}]`);
    await _loadAckWaiting();
    const { value: queueValue } = await Preferences.get({ key: PENDING_QUEUE_KEY });
    if (queueValue) {
      const now = Date.now();
      const allQueued = JSON.parse(queueValue);
      pendingQueue.value = allQueued.filter((m) => m.expiresAt > now);
      debugLogger.info("APP", `pendingQueue restored: ${pendingQueue.value.length} msgs`);
    }
    for (const conv of conversations.value.values()) {
      const msgs = await loadMessages(conv.id);
      if (msgs.length > 0) messages.value.set(conv.id, msgs);
    }
  }
  async function _migrateLegacyStoreKeys() {
    try {
      const { value: convValue } = await Preferences.get({ key: CONVERSATIONS_KEY });
      if (!convValue) return;
      const arr = JSON.parse(convValue);
      for (const c of arr) {
        if (!conversations.value.has(c.id)) conversations.value.set(c.id, c);
        const { value: msgValue } = await Preferences.get({ key: `msgs_${c.id}` });
        if (msgValue) {
          const msgs = JSON.parse(msgValue);
          await saveMessages(c.id, msgs);
          messages.value.set(c.id, msgs);
        }
      }
      await saveConversations(Array.from(conversations.value.values()));
      for (const c of arr) await Preferences.remove({ key: `msgs_${c.id}` });
      await Preferences.remove({ key: CONVERSATIONS_KEY });
      debugLogger.success("DB", `\u5E97\u72EC\u81EA\u30AD\u30FC\u79FB\u884C\u5B8C\u4E86: \u4F1A\u8A71${arr.length}\u4EF6`);
    } catch (e) {
      debugLogger.warn("DB", `\u5E97\u72EC\u81EA\u30AD\u30FC\u79FB\u884C\u30B9\u30AD\u30C3\u30D7: ${e}`);
    }
  }
  function getConversationByPeer(peerPublicKey) {
    return Array.from(conversations.value.values()).find((c) => c.peerPublicKey === peerPublicKey) ?? null;
  }
  function getOrCreateConversation(peerPublicKey) {
    for (const conv2 of conversations.value.values()) {
      if (conv2.peerPublicKey === peerPublicKey) return conv2;
    }
    const conv = {
      id: `conv_${peerPublicKey}`,
      peerPubkey: peerPublicKey,
      peerPublicKey,
      peerProfile: contacts.value.get(peerPublicKey) ?? null,
      lastMessage: void 0,
      unreadCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    conversations.value.set(conv.id, conv);
    _saveConversations();
    return conv;
  }
  function getConversationsSorted() {
    return Array.from(conversations.value.values()).filter((c) => {
      const key = c.peerPublicKey ?? c.peerPubkey ?? "";
      return /^[0-9a-f]{64}$/.test(key) && (blockTimestamps.value.get(key) ?? 0) <= 0;
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async function addMessage(conversationId, message) {
    const list = messages.value.get(conversationId) ?? [];
    if (list.some((m) => m.id === message.id)) {
      return false;
    }
    const nextList = [...list, message];
    messages.value.set(conversationId, nextList);
    const conv = conversations.value.get(conversationId);
    if (conv) {
      conv.lastMessage = message;
      conv.updatedAt = message.createdAt;
      if (!message.read && message.senderPublicKey !== conv.peerPublicKey) {
      } else if (!message.read) {
        conv.unreadCount++;
      }
    }
    await _saveMessages(conversationId, nextList);
    await _saveConversations();
    return true;
  }
  function parseFileContent(content) {
    try {
      const prefix = content.startsWith("__IMG__") ? "__IMG__" : content.startsWith("__FILE__") ? "__FILE__" : null;
      if (!prefix) return null;
      const obj = JSON.parse(content.slice(prefix.length));
      const uri = obj.uri ?? "";
      const base64 = uri.includes(",") ? uri.split(",")[1] : uri;
      return { name: obj.name ?? "file", mimeType: obj.mimeType ?? "application/octet-stream", data: base64 };
    } catch {
      return null;
    }
  }
  async function markRetracted(conversationId, messageId) {
    const list = messages.value.get(conversationId) ?? [];
    const target = list.find((m) => m.id === messageId);
    if (target) {
      target.content = "(\u3053\u306E\u30E1\u30C3\u30BB\u30FC\u30B8\u306F\u53D6\u308A\u6D88\u3055\u308C\u307E\u3057\u305F)";
      target.status = "retracted";
      await _saveMessages(conversationId, list);
      debugLogger.success("APP", `markRetracted: ${messageId.slice(0, 16)}`);
    }
  }
  async function markAsRead(conversationId) {
    const list = messages.value.get(conversationId) ?? [];
    list.forEach((m) => m.read = true);
    const conv = conversations.value.get(conversationId);
    if (conv) conv.unreadCount = 0;
    await _saveMessages(conversationId, list);
    await _saveConversations();
  }
  function getMessages(conversationId) {
    return messages.value.get(conversationId) ?? [];
  }
  async function sendMessage(peerPublicKey, content, attachments = []) {
    if (!peerPublicKey || peerPublicKey.length < 16) {
      debugLogger.error("APP", "sendMessage: invalid peerPublicKey", `value="${peerPublicKey}"`);
      return "";
    }
    const conv = getOrCreateConversation(peerPublicKey);
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const bleAddress = bleService.getDeviceAddressByPubkey(peerPublicKey);
    const initialTransport = bleAddress ? "ble" : "nostr";
    const message = {
      id: messageId,
      senderPubkey: "",
      senderPublicKey: "",
      recipientPubkey: peerPublicKey,
      recipientPublicKey: peerPublicKey,
      conversationId: conv.id,
      content,
      attachments,
      read: true,
      status: "sending",
      transport: initialTransport,
      createdAt: Date.now()
    };
    await addMessage(conv.id, message);
    await _saveMessages(conv.id, messages.value.get(conv.id) ?? []);
    const now = Date.now();
    const ACK_QUEUE_MAX = 5;
    const peerEntries = [...ackWaitingMap.value.entries()].filter(([, v]) => v.peerPublicKey === peerPublicKey).sort(([, a], [, b]) => a.sentAt - b.sentAt);
    if (peerEntries.length >= ACK_QUEUE_MAX) {
      const [oldestId] = peerEntries[0];
      ackWaitingMap.value.delete(oldestId);
    }
    ackWaitingMap.value.set(messageId, {
      peerPublicKey,
      content,
      attachments,
      sentAt: now,
      expiresAt: now + ACK_TTL_MS
    });
    await _saveAckWaiting();
    return messageId;
  }
  async function _saveAckWaiting() {
    const obj = {};
    ackWaitingMap.value.forEach((v, k) => {
      obj[k] = v;
    });
    await Preferences.set({ key: ACK_WAITING_KEY, value: JSON.stringify(obj) });
  }
  async function _loadAckWaiting() {
    try {
      const { value } = await Preferences.get({ key: ACK_WAITING_KEY });
      if (!value) return;
      const now = Date.now();
      const obj = JSON.parse(value);
      const map = /* @__PURE__ */ new Map();
      const expiredEntries = [];
      for (const [k, v] of Object.entries(obj)) {
        const entry = v;
        if (entry.expiresAt > now) {
          map.set(k, entry);
        } else {
          expiredEntries.push([k, entry]);
        }
      }
      if (expiredEntries.length > 0) {
        Promise.resolve().then(async () => {
          for (const [msgId, entry] of expiredEntries) {
            const conv = getOrCreateConversation(entry.peerPublicKey);
            const msgs = messages.value.get(conv.id) ?? [];
            const msg = msgs.find((m) => m.id === msgId);
            if (msg && (msg.status === "sent" || msg.status === "pending")) {
              msg.status = "failed";
              await _saveMessages(conv.id, msgs);
              debugLogger.warn("APP", `ACK timeout: msg marked failed ${msgId.slice(0, 16)}`);
            }
          }
        }).catch(() => {
        });
      }
      const ACK_QUEUE_MAX = 5;
      const byPeer = /* @__PURE__ */ new Map();
      for (const [k, v] of map.entries()) {
        const pk = v.peerPublicKey;
        if (!byPeer.has(pk)) byPeer.set(pk, []);
        byPeer.get(pk).push([k, v]);
      }
      const trimmed = /* @__PURE__ */ new Map();
      for (const entries of byPeer.values()) {
        entries.sort(([, a], [, b]) => b.sentAt - a.sentAt);
        entries.slice(0, ACK_QUEUE_MAX).forEach(([k, v]) => trimmed.set(k, v));
      }
      ackWaitingMap.value = trimmed;
    } catch {
    }
  }
  async function handleAck(ackedMsgId) {
    if (!ackWaitingMap.value.has(ackedMsgId)) return;
    const entry = ackWaitingMap.value.get(ackedMsgId);
    ackWaitingMap.value.delete(ackedMsgId);
    await _saveAckWaiting();
    const conv = getOrCreateConversation(entry.peerPublicKey);
    const msgs = messages.value.get(conv.id) ?? [];
    const msg = msgs.find((m) => m.id === ackedMsgId);
    if (msg) {
      msg.status = "delivered";
      await _saveMessages(conv.id, msgs);
      debugLogger.success("APP", `ACK received: msg delivered to ${entry.peerPublicKey.slice(0, 16)}`);
    }
  }
  const RETRY_COOLDOWN_MS = 2 * 60 * 1e3;
  const RETRY_MAX_PER_PEER = 1;
  const retryInFlight = /* @__PURE__ */ new Set();
  async function retryAckWaiting(targetPubkey) {
    const now = Date.now();
    const toRetry = [...ackWaitingMap.value.entries()].filter(([, v]) => {
      if (v.peerPublicKey !== targetPubkey) return false;
      if (v.expiresAt <= now) return false;
      if (now - v.sentAt < RETRY_COOLDOWN_MS) return false;
      return true;
    });
    if (toRetry.length === 0) return;
    if (retryInFlight.has(targetPubkey)) return;
    retryInFlight.add(targetPubkey);
    const limited = toRetry.slice(0, RETRY_MAX_PER_PEER);
    debugLogger.info("APP", `retryAckWaiting: ${limited.length}/${toRetry.length} msgs for ${targetPubkey.slice(0, 16)}`);
    try {
      for (const [msgId, entry] of limited) {
        try {
          ackWaitingMap.value.set(msgId, { ...entry, sentAt: Date.now() });
          await _saveAckWaiting();
          const via = await transportSend(targetPubkey, entry.content, msgId, {
            allowNostr: true,
            preferNostr: true,
            nostrOnlyOnPreferredFailure: entry.content.startsWith("__IMG__") || entry.content.startsWith("__FILE__")
          });
          if (via) {
            debugLogger.success("APP", `ACK-retry sent via ${via}: ${msgId.slice(0, 16)} to ${targetPubkey.slice(0, 16)}`);
          }
          await new Promise((r) => setTimeout(r, 500));
        } catch (e) {
          debugLogger.warn("APP", `ACK-retry failed: ${msgId.slice(0, 16)} ${e}`);
          break;
        }
      }
    } finally {
      retryInFlight.delete(targetPubkey);
      await _saveAckWaiting();
    }
  }
  function exportSocialData() {
    const contactsArr = [];
    contacts.value.forEach((v) => {
      const { avatarUri, ...rest } = v;
      contactsArr.push(rest);
    });
    const followTs = {};
    followTimestamps.value.forEach((ts, k) => {
      followTs[k] = ts;
    });
    const blockTs = {};
    blockTimestamps.value.forEach((ts, k) => {
      blockTs[k] = ts;
    });
    return {
      version: 2,
      followTimestamps: followTs,
      blockTimestamps: blockTs,
      contacts: contactsArr
    };
  }
  async function importSocialData(data) {
    if (!data) return;
    const now = Date.now();
    if (data.followTimestamps && typeof data.followTimestamps === "object") {
      Object.entries(data.followTimestamps).forEach(([k, remoteTs]) => {
        if (!/^[0-9a-f]{64}$/.test(k)) return;
        const localTs = followTimestamps.value.get(k) ?? 0;
        if (Math.abs(remoteTs) > Math.abs(localTs)) {
          followTimestamps.value.set(k, remoteTs);
        }
      });
    } else if (Array.isArray(data.following)) {
      data.following.forEach((k) => {
        if (/^[0-9a-f]{64}$/.test(k) && !followTimestamps.value.has(k)) {
          followTimestamps.value.set(k, now);
        }
      });
    }
    if (data.blockTimestamps && typeof data.blockTimestamps === "object") {
      Object.entries(data.blockTimestamps).forEach(([k, remoteTs]) => {
        if (!/^[0-9a-f]{64}$/.test(k)) return;
        const localTs = blockTimestamps.value.get(k) ?? 0;
        if (Math.abs(remoteTs) > Math.abs(localTs)) {
          blockTimestamps.value.set(k, remoteTs);
        }
      });
    }
    if (Array.isArray(data.contacts)) {
      data.contacts.forEach((p) => {
        if (!p.publicKey) return;
        const existing = contacts.value.get(p.publicKey);
        const remoteTs = p.updatedAt ?? 0;
        const localTs = existing?.updatedAt ?? existing?.lastSeen ?? 0;
        if (remoteTs >= localTs) contacts.value.set(p.publicKey, p);
      });
    }
    await _saveContacts();
    debugLogger.success("APP", `importSocialData: ${followList.value.size} follows, ${contacts.value.size} contacts`);
  }
  function buildSyncPayload(myPubkey) {
    const social = exportSocialData();
    return JSON.stringify({ type: "immunechat_social_sync", from: myPubkey, ...social });
  }
  async function applySyncPayload(payload) {
    try {
      const data = JSON.parse(payload);
      if (data.type !== "immunechat_social_sync") return false;
      await importSocialData(data);
      debugLogger.success("APP", `social sync applied from ${(data.from ?? "").slice(0, 16)}`);
      return true;
    } catch {
      return false;
    }
  }
  function setPendingRetention(ms) {
    _pendingRetentionMs = ms;
  }
  async function markSent(messageId, peerPublicKey) {
    const conv = getOrCreateConversation(peerPublicKey);
    const msgs = messages.value.get(conv.id) ?? [];
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg || msg.status !== "sending" && msg.status !== "pending") return;
    msg.status = "sent";
    await _saveMessages(conv.id, msgs);
    if (pendingQueue.value.some((m) => m.id === messageId)) {
      pendingQueue.value = pendingQueue.value.filter((m) => m.id !== messageId);
      await Preferences.set({ key: PENDING_QUEUE_KEY, value: JSON.stringify(pendingQueue.value) });
    }
  }
  async function markSendFailed(messageId, peerPublicKey) {
    const conv = getOrCreateConversation(peerPublicKey);
    const msgs = messages.value.get(conv.id) ?? [];
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg) return;
    if (_pendingRetentionMs <= 0) {
      msg.status = "failed";
      await _saveMessages(conv.id, msgs);
      debugLogger.warn("APP", `markSendFailed: retention=0, giving up on ${messageId.slice(0, 16)}`);
      return;
    }
    msg.status = "pending";
    await _saveMessages(conv.id, msgs);
    const now = Date.now();
    if (!pendingQueue.value.some((m) => m.id === messageId)) {
      pendingQueue.value = [...pendingQueue.value, {
        id: messageId,
        peerPublicKey,
        content: msg.content,
        attachments: msg.attachments ?? [],
        createdAt: now,
        expiresAt: now + _pendingRetentionMs
      }];
      await Preferences.set({ key: PENDING_QUEUE_KEY, value: JSON.stringify(pendingQueue.value) });
    }
    debugLogger.warn("APP", `markSendFailed: queued ${messageId.slice(0, 16)} for retry`, `retentionMs=${_pendingRetentionMs}`);
  }
  const flushInFlight = /* @__PURE__ */ new Set();
  async function flushPendingQueue(targetPubkey) {
    const now = Date.now();
    const toSend = pendingQueue.value.filter(
      (m) => m.expiresAt > now && (!targetPubkey || m.peerPublicKey === targetPubkey)
    );
    if (toSend.length === 0) return;
    const flightKey = targetPubkey ?? "__all__";
    if (flushInFlight.has(flightKey)) return;
    flushInFlight.add(flightKey);
    try {
      debugLogger.info("APP", `flushPendingQueue: ${toSend.length} msgs`, targetPubkey?.slice(0, 16) ?? "all");
      const sentIds = [];
      for (const item of toSend) {
        const via = await transportSend(item.peerPublicKey, item.content, item.id);
        const ok = via !== null;
        if (ok) debugLogger.success("APP", `pending \u2192 ${via} OK: ${item.id.slice(0, 16)}`);
        if (ok) {
          sentIds.push(item.id);
          const conv = getOrCreateConversation(item.peerPublicKey);
          const msgs = messages.value.get(conv.id) ?? [];
          const m = msgs.find((x) => x.id === item.id);
          if (m) {
            m.status = "sent";
            await _saveMessages(conv.id, msgs);
          }
          debugLogger.success("APP", `pending msg sent to ${item.peerPublicKey.slice(0, 16)}`);
        }
      }
      pendingQueue.value = pendingQueue.value.filter((m) => !sentIds.includes(m.id));
      await Preferences.set({ key: PENDING_QUEUE_KEY, value: JSON.stringify(pendingQueue.value) });
    } finally {
      flushInFlight.delete(flightKey);
    }
  }
  async function unsendMessage(conversationId, messageId) {
    const settingsStore = useSettingsStore();
    const retractHours = settingsStore.settings.messageRetractHours ?? 1;
    const retractMs = retractHours * 60 * 60 * 1e3;
    const msgs = messages.value.get(conversationId);
    if (!msgs) return false;
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg) return false;
    const age = Date.now() - msg.createdAt;
    if (age > retractMs) {
      debugLogger.warn("APP", `unsendMessage: too old (${Math.floor(age / 6e4)}min > ${retractHours * 60}min)`);
      return false;
    }
    const idx = msgs.indexOf(msg);
    const conv2 = conversations.value.get(conversationId);
    const peerPubkey = conv2?.peerPublicKey ?? "";
    msgs.splice(idx, 1, { ...msg, content: "(\u3053\u306E\u30E1\u30C3\u30BB\u30FC\u30B8\u306F\u53D6\u308A\u6D88\u3055\u308C\u307E\u3057\u305F)", status: "retracted" });
    await _saveMessages(conversationId, msgs);
    if (peerPubkey) {
      const retractPayload = JSON.stringify({ type: "immunechat_retract", msgId: messageId });
      const retractMid = `rt_${Math.random().toString(36).slice(2, 10)}`;
      await transportSend(peerPubkey, retractPayload, retractMid).catch(() => null);
    }
    debugLogger.success("APP", `unsendMessage: retracted ${messageId}`);
    return true;
  }
  async function follow(publicKey) {
    followTimestamps.value.set(publicKey, Date.now());
    debugLogger.success("APP", `follow() added: ${publicKey.slice(0, 16)}`, `total=${followList.value.size}`);
    const profile = contacts.value.get(publicKey);
    if (profile) profile.following = true;
    await _saveContacts();
  }
  async function unfollow(publicKey) {
    followTimestamps.value.set(publicKey, -Date.now());
    debugLogger.info("APP", `unfollow() removed: ${publicKey.slice(0, 16)}`, `total=${followList.value.size}`);
    const profile = contacts.value.get(publicKey);
    if (profile) profile.following = false;
    await _saveContacts();
  }
  async function block(publicKey) {
    blockTimestamps.value.set(publicKey, Date.now());
    if (followList.value.has(publicKey)) {
      followTimestamps.value.set(publicKey, -Date.now());
      debugLogger.info("APP", `block() also unfollowed: ${publicKey.slice(0, 16)}`);
    }
    const profile = contacts.value.get(publicKey);
    if (profile) {
      profile.blocked = true;
      profile.following = false;
    }
    await _saveContacts();
  }
  async function unblock(publicKey) {
    blockTimestamps.value.set(publicKey, -Date.now());
    const profile = contacts.value.get(publicKey);
    if (profile) profile.blocked = false;
    await _saveContacts();
  }
  async function saveContact(profile) {
    contacts.value.set(profile.publicKey, profile);
    await _saveContacts();
  }
  async function exportConversation(conversationId, format) {
    const conv = conversations.value.get(conversationId);
    if (!conv) throw new Error("Conversation not found");
    const msgs = getMessages(conversationId);
    const peerName = conv.peerProfile?.displayName ?? (conv.peerPublicKey ?? conv.peerPubkey).slice(0, 8);
    if (format === "markdown") {
      let md = `# Chat with ${peerName}

`;
      md += `*Exported from Immu(ne)Chat on ${(/* @__PURE__ */ new Date()).toLocaleString()}*

---

`;
      for (const msg of msgs) {
        const sender = msg.senderPublicKey === conv.peerPublicKey ? peerName : "Me";
        const time = new Date(msg.createdAt).toLocaleString();
        md += `**${sender}** \xB7 ${time}

${msg.content}

`;
        if ((msg.attachments?.length ?? 0) > 0) {
          msg.attachments?.forEach((a) => {
            md += `\u{1F4CE} ${a.fileName ?? a.name}
`;
          });
          md += "\n";
        }
        md += "---\n\n";
      }
      return md;
    } else {
      let html = `<!DOCTYPE html><html><head>
<meta charset="UTF-8">
<title>Chat with ${peerName}</title>
<style>
  body { font-family: sans-serif; max-width: 700px; margin: 2rem auto; background: #1a1a1a; color: #eee; }
  .message { margin: 1rem 0; padding: 0.75rem; border-radius: 8px; }
  .me { background: #1d3d4a; text-align: right; }
  .peer { background: #2a2a2a; }
  .meta { font-size: 0.75rem; color: #888; margin-bottom: 0.3rem; }
</style></head><body>
<h1>Chat with ${peerName}</h1>
<p><em>Exported from Immu(ne)Chat on ${(/* @__PURE__ */ new Date()).toLocaleString()}</em></p>
`;
      for (const msg of msgs) {
        const isMe = msg.senderPublicKey !== conv.peerPublicKey;
        const sender = isMe ? "Me" : peerName;
        const time = new Date(msg.createdAt).toLocaleString();
        const contentHtml = await marked(msg.content);
        html += `<div class="message ${isMe ? "me" : "peer"}">
  <div class="meta">${sender} \xB7 ${time}</div>
  ${contentHtml}
</div>
`;
      }
      html += "</body></html>";
      return html;
    }
  }
  async function saveExportToFile(conversationId, format) {
    const content = await exportConversation(conversationId, format);
    const ext = format === "markdown" ? "md" : "html";
    const filename = `immunechat_${conversationId}_${Date.now()}.${ext}`;
    await Filesystem.writeFile({
      path: filename,
      data: content,
      directory: Directory.Documents,
      encoding: Encoding.UTF8
    });
    return filename;
  }
  async function deleteConversation(conversationId) {
    conversations.value.delete(conversationId);
    messages.value.delete(conversationId);
    await saveMessages(conversationId, []);
    await Preferences.remove({ key: `msgs_${conversationId}` });
    await _saveConversations();
  }
  async function _saveConversations() {
    await saveConversations(Array.from(conversations.value.values()));
  }
  async function _saveMessages(conversationId, msgs) {
    await saveMessages(conversationId, msgs);
  }
  async function _saveContacts() {
    const followTs = {};
    followTimestamps.value.forEach((ts, k) => {
      followTs[k] = ts;
    });
    const blockTs = {};
    blockTimestamps.value.forEach((ts, k) => {
      blockTs[k] = ts;
    });
    await Preferences.set({
      key: CONTACTS_KEY,
      value: JSON.stringify({
        contacts: Array.from(contacts.value.values()),
        followTimestamps: followTs,
        blockTimestamps: blockTs,
        // 旧APKへのダウングレード用(読み込み時はタイムスタンプを優先)
        following: Array.from(followList.value),
        blocked: Array.from(blockList.value)
      })
    });
  }
  return {
    conversations,
    messages,
    contacts,
    followList,
    blockList,
    followTimestamps,
    blockTimestamps,
    load,
    getOrCreateConversation,
    getConversationByPeer,
    deleteConversation,
    getConversationsSorted,
    addMessage,
    markAsRead,
    getMessages,
    sendMessage,
    markSent,
    markSendFailed,
    flushPendingQueue,
    setPendingRetention,
    handleAck,
    retryAckWaiting,
    ackWaitingMap,
    exportSocialData,
    importSocialData,
    buildSyncPayload,
    applySyncPayload,
    markRetracted,
    pendingQueue,
    unsendMessage,
    follow,
    unfollow,
    block,
    unblock,
    saveContact,
    exportConversation,
    saveExportToFile
  };
});
export {
  Preferences,
  __reset,
  useConversationsStore
};
