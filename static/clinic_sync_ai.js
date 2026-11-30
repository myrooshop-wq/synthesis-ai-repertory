/* ============================================================================
   Synthesis Homeopathy v1.1.0 — Cloud Sync, Personal Login, Patients & AI Chat
   Ported from DocEMR-Web (4d5bf700-1b8d-406e-aebe-41ed84aaa893)
   ============================================================================ */

(function () {
  "use strict";

  // 1. Firebase Configuration (Same proven project, isolated sync doc: synthesisAppData)
  const SYNTHESIS_FIREBASE_CONFIG = {
    projectId: "docemr-clinic-sync",
    appId: "1:326924892304:web:4a8d48e4fa383247128015",
    storageBucket: "docemr-clinic-sync.firebasestorage.app",
    apiKey: "AIzaSyB5jRjR7yrmlNlgNu8_NoBVeOkBJa-zNF8",
    authDomain: "docemr-clinic-sync.firebaseapp.com",
    messagingSenderId: "326924892304"
  };

  let _fbApp = null;
  let _fbAuth = null;
  let _fbDb = null;
  let _fbUser = null;
  let _fbUnsubscribe = null;
  let _fbApplyingRemote = false;
  let _fbLastPushedPayload = "";
  let _fbAutoSyncTimer = null;
  let _fbSyncInFlight = null;

  let showingArchivedPatients = false;
  let activePatientId = null;

  function createFreshClinicData(docName = "Doctor") {
    return {
      patients: [],
      encounters: [],
      deletedPatientIds: [],
      deletedEncounterIds: [],
      bookmarkedRubrics: [],
      bookmarkedRemedies: [],
      clinic: {
        name: "Synthesis Homeopathy Clinic",
        doctor: docName,
        updatedAt: new Date().toISOString()
      },
      settings: {},
      aiChats: {}
    };
  }

  let appData = createFreshClinicData();

  function getActiveUid() {
    if (_fbUser && _fbUser.uid) return _fbUser.uid;
    try { return localStorage.getItem("synthesis_last_uid") || ""; } catch (e) { return ""; }
  }

  function getActiveStorageKey() {
    const uid = getActiveUid();
    if (uid) return `SYNTHESIS_DATA_${uid}`;
    return "SYNTHESIS_DATA_LOCAL";
  }

  function setPendingSyncFlag(pending) {
    const uid = getActiveUid();
    if (!uid) return;
    try {
      if (pending) localStorage.setItem(`SYNTHESIS_PENDING_SYNC_${uid}`, "1");
      else localStorage.removeItem(`SYNTHESIS_PENDING_SYNC_${uid}`);
    } catch (e) {}
  }

  function hasPendingSyncFlag() {
    const uid = getActiveUid();
    if (!uid) return false;
    try { return localStorage.getItem(`SYNTHESIS_PENDING_SYNC_${uid}`) === "1"; } catch (e) { return false; }
  }

  function loadLocalAppData() {
    try {
      const raw = localStorage.getItem(getActiveStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          appData = {
            ...createFreshClinicData(),
            ...parsed,
            patients: Array.isArray(parsed.patients) ? parsed.patients : [],
            encounters: Array.isArray(parsed.encounters) ? parsed.encounters : [],
            deletedPatientIds: Array.isArray(parsed.deletedPatientIds) ? parsed.deletedPatientIds : [],
            deletedEncounterIds: Array.isArray(parsed.deletedEncounterIds) ? parsed.deletedEncounterIds : [],
            aiChats: parsed.aiChats && typeof parsed.aiChats === "object" ? parsed.aiChats : {}
          };
          return;
        }
      }
    } catch (e) {}
    appData = createFreshClinicData();
  }

  function saveData(skipCloud = false) {
    try {
      localStorage.setItem(getActiveStorageKey(), JSON.stringify(appData));
    } catch (e) {}
    if (!skipCloud && !_fbApplyingRemote) {
      if (_fbUser && (typeof navigator === "undefined" || navigator.onLine)) {
        setPendingSyncFlag(true);
        clearTimeout(_fbAutoSyncTimer);
        _fbAutoSyncTimer = setTimeout(() => {
          syncPushToFirebaseCloud();
        }, 900);
      } else if (getActiveUid()) {
        setPendingSyncFlag(true);
        setHeaderSyncLight("pending");
      }
    }
  }

  // Utilities
  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDate(iso) {
    if (!iso) return "N/A";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function showToast(msg, type = "info") {
    let container = document.getElementById("syn-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "syn-toast-container";
      container.style.cssText = "position:fixed;bottom:20px;right:20px;z-index:2000200;display:flex;flex-direction:column;gap:8px;max-width:340px;";
      document.body.appendChild(container);
    }
    const colors = {
      success: { bg: "#ecfdf5", border: "#6ee7b7", text: "#065f46" },
      error: { bg: "#fef2f2", border: "#fca5a5", text: "#991b1b" },
      warning: { bg: "#fffbeb", border: "#fcd34d", text: "#92400e" },
      info: { bg: "#eff6ff", border: "#93c5fd", text: "#1e40af" }
    };
    const c = colors[type] || colors.info;
    const t = document.createElement("div");
    t.style.cssText = `background:${c.bg};border:1px solid ${c.border};color:${c.text};padding:10px 14px;border-radius:10px;font-size:13px;font-weight:600;box-shadow:0 8px 24px rgba(15,23,42,0.12);transition:opacity 0.25s ease;`;
    t.textContent = msg;
    container.appendChild(t);
    setTimeout(() => {
      t.style.opacity = "0";
      setTimeout(() => t.remove(), 260);
    }, 3400);
  }

  // ============================================================================
  // 2. HARNESS EXPORT & MERGE (Conflict-free union + timestamp merge)
  // ============================================================================
  window.exportHarnessData = function () {
    const rawChats = loadAiChatStore();
    const aiChats = {};
    Object.values(rawChats)
      .filter(t => t && t.key && Array.isArray(t.messages) && t.messages.length > 0)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 25)
      .forEach(t => {
        aiChats[t.key] = { ...t, messages: t.messages.slice(-20) };
      });

    return {
      patients: Array.isArray(appData.patients) ? appData.patients : [],
      encounters: Array.isArray(appData.encounters) ? appData.encounters : [],
      deletedPatientIds: Array.isArray(appData.deletedPatientIds) ? appData.deletedPatientIds : [],
      deletedEncounterIds: Array.isArray(appData.deletedEncounterIds) ? appData.deletedEncounterIds : [],
      bookmarkedRubrics: Array.isArray(appData.bookmarkedRubrics) ? appData.bookmarkedRubrics : [],
      bookmarkedRemedies: Array.isArray(appData.bookmarkedRemedies) ? appData.bookmarkedRemedies : [],
      clinic: appData.clinic || {},
      settings: appData.settings || {},
      aiChats
    };
  };

  window.mergeHarnessData = function (incoming) {
    if (typeof incoming === "string") {
      try { incoming = JSON.parse(incoming); } catch (e) { incoming = null; }
    }
    if (!incoming || typeof incoming !== "object") return window.exportHarnessData();

    const unionSet = (a, b) => new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter(Boolean));
    const delPtSet = unionSet(appData.deletedPatientIds, incoming.deletedPatientIds);
    const delEncSet = unionSet(appData.deletedEncounterIds, incoming.deletedEncounterIds);
    appData.deletedPatientIds = Array.from(delPtSet);
    appData.deletedEncounterIds = Array.from(delEncSet);

    const mergeById = (localArr, remoteArr, deletedSet) => {
      const map = new Map();
      const isDel = (item) => deletedSet && item && item.id && deletedSet.has(item.id);
      (Array.isArray(localArr) ? localArr : []).forEach(item => {
        const key = item && (item.id || item.mrn);
        if (key && !isDel(item)) map.set(key, item);
      });
      (Array.isArray(remoteArr) ? remoteArr : []).forEach(item => {
        if (!item) return;
        const key = item.id || item.mrn;
        if (!key || isDel(item)) return;
        const existing = map.get(key);
        if (!existing) {
          map.set(key, item);
        } else {
          const remoteTs = item.updatedAt ? Date.parse(item.updatedAt) || 0 : 0;
          const localTs = existing.updatedAt ? Date.parse(existing.updatedAt) || 0 : 0;
          if (remoteTs > localTs) map.set(key, item);
        }
      });
      return Array.from(map.values());
    };

    appData.patients = mergeById(appData.patients, incoming.patients, delPtSet);
    appData.encounters = mergeById(appData.encounters, incoming.encounters, delEncSet).filter(e => !delPtSet.has(e.patientId));

    const mergeBookmarkList = (a, b, keyFn) => {
      const m = new Map();
      [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].forEach(x => {
        const k = x && keyFn(x);
        if (k) m.set(k, x);
      });
      return Array.from(m.values());
    };
    appData.bookmarkedRubrics = mergeBookmarkList(appData.bookmarkedRubrics, incoming.bookmarkedRubrics, x => String(x.id));
    appData.bookmarkedRemedies = mergeBookmarkList(appData.bookmarkedRemedies, incoming.bookmarkedRemedies, x => String(x.abbr || "").toLowerCase());

    if (incoming.clinic && typeof incoming.clinic === "object") {
      appData.clinic = { ...(appData.clinic || {}), ...incoming.clinic };
    }
    if (incoming.settings && typeof incoming.settings === "object") {
      appData.settings = { ...(appData.settings || {}), ...incoming.settings };
    }

    if (incoming.aiChats && typeof incoming.aiChats === "object") {
      const localChats = loadAiChatStore();
      const mergedChats = { ...localChats };
      Object.entries(incoming.aiChats).forEach(([k, rThread]) => {
        if (!rThread || !Array.isArray(rThread.messages) || delPtSet.has(k)) return;
        const lThread = mergedChats[k];
        if (!lThread) {
          mergedChats[k] = rThread;
          return;
        }
        const clearedAt = Math.max(lThread.clearedAt || 0, rThread.clearedAt || 0);
        const msgMap = new Map();
        [...(lThread.messages || []), ...(rThread.messages || [])].forEach(m => {
          if (!m || (m.ts || 0) <= clearedAt) return;
          const sig = `${m.ts || 0}|${m.role || ""}|${String(m.text || "").slice(0, 80)}`;
          if (!msgMap.has(sig)) msgMap.set(sig, m);
        });
        const mergedMsgs = Array.from(msgMap.values()).sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-25);
        mergedChats[k] = {
          ...lThread,
          ...rThread,
          clearedAt,
          messages: mergedMsgs,
          updatedAt: Math.max(lThread.updatedAt || 0, rThread.updatedAt || 0)
        };
      });
      saveAiChatStore(mergedChats);
      syncActiveThreadFromStore();
      renderDashboardAiThread(false);
      renderAiFsSidebar();
    }

    saveData(true);
    refreshAllClinicUI();
    return window.exportHarnessData();
  };

  // ============================================================================
  // 3. FIREBASE AUTH & REAL-TIME FIRESTORE REST SYNC (DocEMR Proven Flow)
  // ============================================================================
  function setHeaderSyncLight(state) {
    const dot = document.getElementById("header-sync-light");
    const label = document.getElementById("header-auth-label");
    if (dot) {
      if (state === "synced") {
        dot.style.background = "#22c55e";
        dot.style.boxShadow = "0 0 8px rgba(34,197,94,0.85)";
        dot.title = "Cloud Synced (" + new Date().toLocaleTimeString() + ")";
      } else if (state === "syncing" || state === "pending") {
        dot.style.background = "#f59e0b";
        dot.style.boxShadow = "0 0 8px rgba(245,158,11,0.85)";
        dot.title = state === "pending" ? "Saved Offline — Will sync automatically when online" : "Syncing with Cloud...";
      } else {
        dot.style.background = "#94a3b8";
        dot.style.boxShadow = "none";
        dot.title = "Offline Mode (Click to Sign In)";
      }
    }
    if (label) {
      label.textContent = _fbUser ? (_fbUser.displayName || _fbUser.email || "Account").split(" ")[0] : "Login / Sync";
    }
  }

  function updateFirebaseAuthUI() {
    setHeaderSyncLight(_fbUser ? "synced" : "offline");
    const inPanel = document.getElementById("auth-signed-in-panel");
    const outPanel = document.getElementById("auth-signed-out-panel");
    if (_fbUser) {
      const label = _fbUser.displayName || _fbUser.email || "Signed In";
      if (inPanel) inPanel.style.display = "block";
      if (outPanel) outPanel.style.display = "none";
      const uDisp = document.getElementById("auth-user-display");
      const uEmail = document.getElementById("auth-user-email");
      const uPhoto = document.getElementById("auth-user-photo-wrap");
      if (uDisp) uDisp.textContent = _fbUser.displayName || "Homeopathy Doctor";
      if (uEmail) uEmail.textContent = _fbUser.email || "";
      if (uPhoto) {
        uPhoto.innerHTML = _fbUser.photoURL
          ? `<img src="${esc(_fbUser.photoURL)}" alt="" style="width:56px;height:56px;border-radius:50%;border:2px solid #0f766e;">`
          : `<div style="width:56px;height:56px;border-radius:50%;background:#0f766e;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:1.3rem;font-weight:800;">${esc(label.slice(0, 2).toUpperCase())}</div>`;
      }
    } else {
      if (inPanel) inPanel.style.display = "none";
      if (outPanel) outPanel.style.display = "block";
    }
  }

  function getFirestoreRestSyncUrl(uid) {
    return `https://firestore.googleapis.com/v1/projects/docemr-clinic-sync/databases/(default)/documents/users/${encodeURIComponent(uid)}/sync/synthesisAppData`;
  }

  async function _fetchWithAuthRetry(url, buildOpts) {
    let idToken = await Promise.race([
      _fbUser.getIdToken(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("Auth token timeout")), 6000))
    ]);
    let resp = await fetch(url, buildOpts(idToken));
    if (resp.status === 401 && _fbUser) {
      idToken = await _fbUser.getIdToken(true);
      resp = await fetch(url, buildOpts(idToken));
    }
    return resp;
  }

  async function saveUserProfileToFirestore(user) {
    if (!user || !user.uid) return;
    try {
      const idToken = await user.getIdToken();
      const url = `https://firestore.googleapis.com/v1/projects/docemr-clinic-sync/databases/(default)/documents/users/${encodeURIComponent(user.uid)}?updateMask.fieldPaths=uid&updateMask.fieldPaths=email&updateMask.fieldPaths=displayName&updateMask.fieldPaths=photoURL&updateMask.fieldPaths=updatedAt`;
      await fetch(url, {
        method: "PATCH",
        headers: { "Authorization": "Bearer " + idToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          fields: {
            uid: { stringValue: user.uid },
            email: { stringValue: user.email || "" },
            displayName: { stringValue: user.displayName || "" },
            photoURL: { stringValue: user.photoURL || "" },
            updatedAt: { stringValue: new Date().toISOString() }
          }
        })
      });
    } catch (e) {}
  }

  async function syncPushToFirebaseCloud() {
    if (!_fbUser || _fbApplyingRemote) return;
    if (_fbSyncInFlight) {
      try { await _fbSyncInFlight; } catch (e) {}
    }
    const run = (async () => {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 10000) : null;
      try {
        const rawPayload = window.exportHarnessData();
        const serialized = JSON.stringify(rawPayload);
        if (serialized === _fbLastPushedPayload) return;
        setHeaderSyncLight("syncing");
        const url = getFirestoreRestSyncUrl(_fbUser.uid) + "?updateMask.fieldPaths=payload&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=version&updateMask.fieldPaths=source";
        const resp = await _fetchWithAuthRetry(url, (idToken) => ({
          method: "PATCH",
          headers: { "Authorization": "Bearer " + idToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            fields: {
              payload: { stringValue: serialized },
              updatedAt: { stringValue: new Date().toISOString() },
              version: { stringValue: "1.1.0" },
              source: { stringValue: "synthesis-webapp" }
            }
          }),
          ...(ctrl ? { signal: ctrl.signal } : {})
        }));
        if (!resp.ok) {
          const errTxt = await resp.text();
          throw new Error(`HTTP ${resp.status}: ${errTxt.slice(0, 120)}`);
        }
        _fbLastPushedPayload = serialized;
        setPendingSyncFlag(false);
        setHeaderSyncLight("synced");
      } catch (err) {
        setPendingSyncFlag(true);
        setHeaderSyncLight(getActiveUid() ? "pending" : "offline");
        console.warn("Background cloud push error:", err);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    _fbSyncInFlight = run;
    try { await run; } finally { if (_fbSyncInFlight === run) _fbSyncInFlight = null; }
  }

  async function syncWithFirebaseCloud(manual = false) {
    if (!_fbUser) {
      if (manual) showToast("Sign in first to sync with Cloud.", "warning");
      return;
    }
    if (_fbSyncInFlight) {
      await _fbSyncInFlight;
      if (!manual) return;
    }
    if (manual) showToast("🔄 Syncing with Cloud...", "info");
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 10000) : null;
    const run = (async () => {
      try {
        const url = getFirestoreRestSyncUrl(_fbUser.uid);
        const getResp = await _fetchWithAuthRetry(url, (idToken) => ({
          method: "GET",
          headers: { "Authorization": "Bearer " + idToken },
          cache: "no-store",
          ...(ctrl ? { signal: ctrl.signal } : {})
        }));

        let remotePayloadStr = "";
        if (getResp.status === 200) {
          const docJson = await getResp.json();
          remotePayloadStr = (docJson && docJson.fields && docJson.fields.payload && docJson.fields.payload.stringValue) || "";
          if (remotePayloadStr) {
            _fbApplyingRemote = true;
            try { window.mergeHarnessData(remotePayloadStr); } finally { _fbApplyingRemote = false; }
          }
        } else if (getResp.status !== 404) {
          const errTxt = await getResp.text();
          throw new Error(`GET HTTP ${getResp.status}: ${errTxt.slice(0, 120)}`);
        }

        const rawPayload = window.exportHarnessData();
        const serialized = JSON.stringify(rawPayload);
        if (serialized !== remotePayloadStr) {
          const patchResp = await _fetchWithAuthRetry(url + "?updateMask.fieldPaths=payload&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=version&updateMask.fieldPaths=source", (idToken) => ({
            method: "PATCH",
            headers: { "Authorization": "Bearer " + idToken, "Content-Type": "application/json" },
            body: JSON.stringify({
              fields: {
                payload: { stringValue: serialized },
                updatedAt: { stringValue: new Date().toISOString() },
                version: { stringValue: "1.1.0" },
                source: { stringValue: "synthesis-webapp" }
              }
            }),
            ...(ctrl ? { signal: ctrl.signal } : {})
          }));
          if (!patchResp.ok) {
            const errTxt = await patchResp.text();
            throw new Error(`PATCH HTTP ${patchResp.status}: ${errTxt.slice(0, 120)}`);
          }
        }
        _fbLastPushedPayload = serialized;
        setPendingSyncFlag(false);
        setHeaderSyncLight("synced");
        const activeCount = (appData.patients || []).filter(p => !p.isArchived).length;
        if (manual) showToast(`☁️ Cloud Synced! (${activeCount} active patients, ${(appData.encounters || []).length} cases)`, "success");
      } catch (err) {
        setHeaderSyncLight(hasPendingSyncFlag() ? "pending" : "offline");
        if (manual) showToast("Cloud sync error: " + (err.message || "Offline"), "error");
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    _fbSyncInFlight = run;
    try { await run; } finally { if (_fbSyncInFlight === run) _fbSyncInFlight = null; }
  }

  function attachFirebaseRealtimeSync(uid) {
    if (!_fbDb || !uid) return;
    clearTimeout(_fbAutoSyncTimer);
    _fbAutoSyncTimer = null;
    if (_fbUser) saveUserProfileToFirestore(_fbUser);
    _fbLastPushedPayload = "";

    try { localStorage.setItem("synthesis_last_uid", uid); } catch (e) {}
    loadLocalAppData();

    // If user created patients/cases offline before signing in, merge them into this account
    try {
      const localGuestRaw = localStorage.getItem("SYNTHESIS_DATA_LOCAL");
      if (localGuestRaw) {
        const guest = JSON.parse(localGuestRaw);
        if (guest && ((guest.patients && guest.patients.length) || (guest.encounters && guest.encounters.length))) {
          window.mergeHarnessData(guest);
          setPendingSyncFlag(true);
        }
        localStorage.removeItem("SYNTHESIS_DATA_LOCAL");
      }
    } catch (e) {}

    activePatientId = null;
    refreshAllClinicUI();

    if (_fbUnsubscribe) _fbUnsubscribe();
    const docRef = _fbDb.collection("users").doc(uid).collection("sync").doc("synthesisAppData");

    syncWithFirebaseCloud(false);

    _fbUnsubscribe = docRef.onSnapshot((snap) => {
      if (!snap.exists || _fbApplyingRemote || (snap.metadata && snap.metadata.hasPendingWrites)) return;
      const remote = snap.data();
      if (!remote || !remote.payload) return;
      if (typeof remote.payload === "string" && remote.payload === _fbLastPushedPayload) return;
      try {
        _fbApplyingRemote = true;
        window.mergeHarnessData(remote.payload);
        if (typeof remote.payload === "string") _fbLastPushedPayload = remote.payload;
        setHeaderSyncLight("synced");
      } finally {
        _fbApplyingRemote = false;
      }
    }, (err) => {
      console.warn("Firestore listener warning:", err);
    });

    if (!window._synOnlineSyncBound) {
      window._synOnlineSyncBound = true;
      let _lastFocusSyncTs = 0;
      window.addEventListener("online", () => {
        if (_fbUser) {
          if (hasPendingSyncFlag()) showToast("🌐 Back online! Syncing offline changes to cloud...", "info");
          syncWithFirebaseCloud(false);
        }
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && _fbUser && (Date.now() - _lastFocusSyncTs > 10000)) {
          _lastFocusSyncTs = Date.now();
          syncWithFirebaseCloud(false);
        }
      });
    }
  }

  function initFirebaseHarness() {
    if (typeof firebase === "undefined" || !firebase.initializeApp) {
      if (typeof navigator !== "undefined" && navigator.onLine) {
        setTimeout(() => { if (typeof firebase !== "undefined" && !_fbApp) initFirebaseHarness(); }, 2500);
      }
      return;
    }

    try {
      _fbApp = firebase.apps.length ? firebase.app() : firebase.initializeApp(SYNTHESIS_FIREBASE_CONFIG);
      _fbAuth = firebase.auth();
      _fbDb = firebase.firestore();
      _fbDb.enablePersistence({ synchronizeTabs: true }).catch(() => {});
      _fbAuth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});
      _fbAuth.getRedirectResult().then((res) => {
        if (res && res.user) showToast("✅ Signed in with Google! Cloud Sync enabled.", "success");
      }).catch(() => {});

      _fbAuth.onAuthStateChanged((user) => {
        _fbUser = user || null;
        updateFirebaseAuthUI();
        if (user) {
          attachFirebaseRealtimeSync(user.uid);
        } else {
          if (_fbUnsubscribe) { _fbUnsubscribe(); _fbUnsubscribe = null; }
          loadLocalAppData();
          refreshAllClinicUI();
        }
      });
    } catch (err) {
      console.warn("Firebase init skipped (offline-safe):", err);
    }
  }

  window.openFirebaseAuthModal = function () {
    updateFirebaseAuthUI();
    const m = document.getElementById("firebase-auth-modal");
    if (m) m.style.display = "flex";
  };

  window.closeFirebaseAuthModal = function () {
    const m = document.getElementById("firebase-auth-modal");
    if (m) m.style.display = "none";
  };

  window.signInWithGoogleFirebase = async function () {
    if (!_fbAuth && typeof firebase !== "undefined") initFirebaseHarness();
    if (!_fbAuth) {
      showToast("Cloud service unavailable offline. Continue using Synthesis offline!", "warning");
      return;
    }
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      await _fbAuth.signInWithPopup(provider);
      showToast("✅ Signed in with Google! Cloud Sync enabled.", "success");
      window.closeFirebaseAuthModal();
    } catch (err) {
      const code = (err && err.code) || "";
      if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment" || code === "auth/cancelled-popup-request") {
        try {
          showToast("Redirecting to Google Sign-In...", "info");
          await _fbAuth.signInWithRedirect(provider);
          return;
        } catch (redirErr) {
          showToast("Google Sign-In failed: " + (redirErr.message || "Error"), "error");
          return;
        }
      }
      if (code === "auth/popup-closed-by-user") {
        showToast("Google Sign-In cancelled.", "info");
        return;
      }
      if (code === "auth/unauthorized-domain") {
        showToast("Add this domain to Firebase Console -> Auth -> Authorized Domains, or use Email/Password below.", "warning");
        return;
      }
      showToast("Google Sign-In: " + (err.message || "Failed"), "error");
    }
  };

  window.signInWithEmailFirebase = async function (isCreate = false) {
    if (!_fbAuth && typeof firebase !== "undefined") initFirebaseHarness();
    if (!_fbAuth) {
      showToast("Cloud service unavailable offline.", "warning");
      return;
    }
    const email = (document.getElementById("auth-email-input")?.value || "").trim();
    const pass = document.getElementById("auth-password-input")?.value || "";
    if (!email || pass.length < 6) {
      showToast("Enter valid email and password (min 6 characters).", "warning");
      return;
    }
    try {
      if (isCreate) {
        await _fbAuth.createUserWithEmailAndPassword(email, pass);
        showToast("✅ Account created & Cloud Sync enabled!", "success");
      } else {
        await _fbAuth.signInWithEmailAndPassword(email, pass);
        showToast("✅ Signed in! Syncing clinic data...", "success");
      }
      window.closeFirebaseAuthModal();
    } catch (err) {
      showToast(err.message || "Authentication failed", "error");
    }
  };

  window.switchGoogleAccountFirebase = async function () {
    await window.signOutFirebase(true);
    await window.signInWithGoogleFirebase();
  };

  window.signOutFirebase = async function (keepModalOpen = false) {
    clearTimeout(_fbAutoSyncTimer);
    _fbAutoSyncTimer = null;
    if (_fbUser && _fbUser.uid) {
      localStorage.setItem(`SYNTHESIS_DATA_${_fbUser.uid}`, JSON.stringify(appData));
      if (typeof navigator !== "undefined" && navigator.onLine) {
        try { await Promise.race([syncPushToFirebaseCloud(), new Promise(r => setTimeout(r, 2500))]); } catch (e) {}
      }
    }
    if (_fbUnsubscribe) { try { _fbUnsubscribe(); } catch (e) {} _fbUnsubscribe = null; }
    _fbUser = null;
    _fbLastPushedPayload = "";
    activePatientId = null;
    try { localStorage.removeItem("synthesis_last_uid"); } catch (e) {}
    if (_fbAuth) await _fbAuth.signOut();
    loadLocalAppData();
    refreshAllClinicUI();
    updateFirebaseAuthUI();
    if (!keepModalOpen) {
      showToast("Signed out. Switched to Local Mode.", "info");
      window.closeFirebaseAuthModal();
    }
  };

  window.syncWithFirebaseCloud = syncWithFirebaseCloud;

  // ============================================================================
  // 4. PATIENT REGISTRY & HOMEOPATHIC CASE HISTORY
  // ============================================================================
  function generateMrn() {
    const n = (appData.patients || []).length + 1;
    const rand = Math.floor(100 + Math.random() * 900);
    return `HOM-${String(n).padStart(3, "0")}${rand}`;
  }

  function getPatientSortTs(p) {
    const t = p.updatedAt || p.lastVisit || p.registeredDate || 0;
    return t ? (Date.parse(t) || 0) : 0;
  }

  window.openPatientsModal = function () {
    renderPatientsModalList();
    const m = document.getElementById("patientsModalBackdrop");
    if (m) m.style.display = "flex";
  };

  window.closePatientsModal = function () {
    const m = document.getElementById("patientsModalBackdrop");
    if (m) m.style.display = "none";
  };

  window.switchPatientsTab = function (archived) {
    showingArchivedPatients = !!archived;
    const tAct = document.getElementById("tab-active-patients");
    const tArc = document.getElementById("tab-archived-patients");
    if (tAct) tAct.style.borderBottom = !showingArchivedPatients ? "2px solid #2563eb" : "2px solid transparent";
    if (tArc) tArc.style.borderBottom = showingArchivedPatients ? "2px solid #2563eb" : "2px solid transparent";
    renderPatientsModalList();
  };

  window.renderPatientsModalList = function () {
    const container = document.getElementById("patients-cards-container");
    if (!container) return;
    const q = (document.getElementById("patient-modal-filter")?.value || "").trim().toLowerCase();

    const allPts = (appData.patients || []).slice().sort((a, b) => getPatientSortTs(b) - getPatientSortTs(a));
    const activeCount = allPts.filter(p => !p.isArchived).length;
    const archivedCount = allPts.filter(p => !!p.isArchived).length;

    const cAct = document.getElementById("count-active-patients");
    const cArc = document.getElementById("count-archived-patients");
    if (cAct) cAct.textContent = activeCount;
    if (cArc) cArc.textContent = archivedCount;

    const list = allPts.filter(p => {
      if ((showingArchivedPatients ? !p.isArchived : !!p.isArchived)) return false;
      return !q ||
        (p.name || "").toLowerCase().includes(q) ||
        (p.phone || "").includes(q) ||
        (p.mrn || "").toLowerCase().includes(q) ||
        (p.allergies || "").toLowerCase().includes(q);
    });

    if (list.length === 0) {
      container.innerHTML = `<div style="text-align:center;color:#64748b;padding:28px;font-size:13px;">
        ${showingArchivedPatients ? "No temporarily deleted patients." : "No active patients found. Click '+ Register New Patient' to add one."}
      </div>`;
      return;
    }

    container.innerHTML = list.map(pt => {
      const encCount = (appData.encounters || []).filter(e => e.patientId === pt.id).length;
      const allergyClean = (pt.allergies || "").trim().toLowerCase();
      const hasAllergy = allergyClean && !["none", "na", "n/a", "nil", "no", "-"].includes(allergyClean);
      const isSelected = activePatientId === pt.id;
      return `
        <div style="border:1.5px solid ${isSelected ? "#2563eb" : "#e2e8f0"};background:${isSelected ? "#eff6ff" : "#ffffff"};border-radius:10px;padding:12px;margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
            <div>
              <div style="font-weight:800;font-size:15px;color:#0f172a;">${esc(pt.name)} ${isSelected ? '<span style="font-size:11px;background:#2563eb;color:#fff;padding:1px 6px;border-radius:4px;margin-left:4px;">ACTIVE</span>' : ''}</div>
              <div style="font-size:12px;color:#64748b;margin-top:2px;">${esc(pt.age)} yrs &bull; ${esc(pt.gender)} &bull; Blood: ${esc(pt.bloodGroup || "Unknown")} &bull; Cases: <strong>${encCount}</strong></div>
            </div>
            <span style="font-size:11px;font-weight:700;background:#f1f5f9;color:#334155;padding:3px 8px;border-radius:6px;">${esc(pt.mrn)}</span>
          </div>
          <div style="font-size:12px;color:#475569;margin-top:6px;display:flex;gap:14px;flex-wrap:wrap;">
            <span><strong>Phone:</strong> ${esc(pt.phone || "N/A")}</span>
            <span><strong>Last Visit:</strong> ${pt.lastVisit ? esc(formatDate(pt.lastVisit)) : "First Visit"}</span>
          </div>
          ${hasAllergy ? `<div style="margin-top:6px;font-size:11.5px;background:#fef2f2;color:#b91c1c;padding:3px 8px;border-radius:5px;display:inline-block;font-weight:700;">⚠️ Allergy: ${esc(pt.allergies)}</div>` : ""}
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
            ${!pt.isArchived ? `
              <button type="button" class="btn btn-primary" style="padding:5px 10px;font-size:12px;" onclick="selectPatientForCase('${esc(pt.id)}')">🩺 Select for Case</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;" onclick="openPatientHistoryModal('${esc(pt.id)}')">📜 History (${encCount})</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;color:#0f766e;border-color:#99f6e4;" onclick="openPatientAiChat('${esc(pt.id)}')">💬 AI Chat</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;" onclick="openPatientFormModal('${esc(pt.id)}')">✏️ Edit</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;color:#64748b;" onclick="archivePatient('${esc(pt.id)}')">🗑️ Temp. Delete</button>
            ` : `
              <button type="button" class="btn btn-primary" style="padding:5px 10px;font-size:12px;" onclick="restorePatient('${esc(pt.id)}')">✅ Restore</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;" onclick="openPatientHistoryModal('${esc(pt.id)}')">📜 History (${encCount})</button>
              <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;color:#dc2626;border-color:#fca5a5;" onclick="permanentlyDeletePatient('${esc(pt.id)}')">🗑️ Delete Permanently</button>
            `}
          </div>
        </div>
      `;
    }).join("");
  };

  window.openPatientFormModal = function (patientId = "") {
    const m = document.getElementById("patientFormModalBackdrop");
    if (!m) return;
    const pt = patientId ? (appData.patients || []).find(p => p.id === patientId) : null;
    document.getElementById("pt-form-title").textContent = pt ? `Edit Patient: ${pt.name}` : "Register New Patient";
    document.getElementById("pt-form-id").value = pt ? pt.id : "";
    document.getElementById("pt-form-name").value = pt ? pt.name : "";
    document.getElementById("pt-form-age").value = pt ? pt.age : "";
    document.getElementById("pt-form-gender").value = pt ? (pt.gender || "Male") : "Male";
    document.getElementById("pt-form-phone").value = pt ? (pt.phone || "") : "";
    document.getElementById("pt-form-blood").value = pt ? (pt.bloodGroup || "Unknown") : "Unknown";
    document.getElementById("pt-form-allergies").value = pt ? (pt.allergies === "None" ? "" : (pt.allergies || "")) : "";
    document.getElementById("pt-form-history").value = pt ? (pt.history || "") : "";
    m.style.display = "flex";
    setTimeout(() => document.getElementById("pt-form-name")?.focus(), 120);
  };

  window.closePatientFormModal = function () {
    const m = document.getElementById("patientFormModalBackdrop");
    if (m) m.style.display = "none";
  };

  window.savePatientForm = function () {
    const id = document.getElementById("pt-form-id").value.trim();
    const name = document.getElementById("pt-form-name").value.trim();
    const age = parseInt(document.getElementById("pt-form-age").value.trim(), 10);
    const gender = document.getElementById("pt-form-gender").value || "Male";
    const phone = document.getElementById("pt-form-phone").value.trim();
    const bloodGroup = document.getElementById("pt-form-blood").value || "Unknown";
    const allergies = document.getElementById("pt-form-allergies").value.trim() || "None";
    const history = document.getElementById("pt-form-history").value.trim();

    if (!name) { showToast("Please enter Patient Name.", "error"); return; }
    if (isNaN(age) || age < 0 || age > 130) { showToast("Please enter a valid Age.", "error"); return; }

    const nowIso = new Date().toISOString();
    let savedPt = null;
    if (id) {
      const pt = (appData.patients || []).find(p => p.id === id);
      if (pt) {
        pt.name = name;
        pt.age = age;
        pt.gender = gender;
        pt.phone = phone;
        pt.bloodGroup = bloodGroup;
        pt.allergies = allergies;
        pt.history = history;
        pt.updatedAt = nowIso;
        savedPt = pt;
      }
    } else {
      savedPt = {
        id: "pt_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        mrn: generateMrn(),
        name,
        age,
        gender,
        phone,
        bloodGroup,
        allergies,
        history,
        registeredDate: nowIso.split("T")[0],
        lastVisit: "",
        isArchived: false,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      appData.patients.unshift(savedPt);
    }

    saveData();
    window.closePatientFormModal();
    if (savedPt) activePatientId = savedPt.id;
    refreshAllClinicUI();
    showToast(`✅ Patient "${name}" saved!`, "success");
  };

  window.archivePatient = function (id) {
    const pt = (appData.patients || []).find(p => p.id === id);
    if (!pt) return;
    pt.isArchived = true;
    pt.updatedAt = new Date().toISOString();
    if (activePatientId === id) activePatientId = null;
    saveData();
    refreshAllClinicUI();
    showToast(`Moved "${pt.name}" to Temp. Deleted.`, "info");
  };

  window.restorePatient = function (id) {
    const pt = (appData.patients || []).find(p => p.id === id);
    if (!pt) return;
    pt.isArchived = false;
    pt.updatedAt = new Date().toISOString();
    saveData();
    refreshAllClinicUI();
    showToast(`✅ Restored "${pt.name}" to Active list.`, "success");
  };

  window.permanentlyDeletePatient = function (id) {
    const pt = (appData.patients || []).find(p => p.id === id);
    if (!pt) return;
    if (!confirm(`Permanently delete "${pt.name}" and all their saved homeopathic cases?`)) return;
    appData.deletedPatientIds = Array.from(new Set([...(appData.deletedPatientIds || []), id]));
    const encIds = (appData.encounters || []).filter(e => e.patientId === id).map(e => e.id);
    appData.deletedEncounterIds = Array.from(new Set([...(appData.deletedEncounterIds || []), ...encIds]));
    appData.patients = (appData.patients || []).filter(p => p.id !== id);
    appData.encounters = (appData.encounters || []).filter(e => e.patientId !== id);
    if (activePatientId === id) activePatientId = null;
    saveData();
    refreshAllClinicUI();
    showToast(`Permanently deleted "${pt.name}".`, "info");
  };

  window.selectPatientForCase = function (id) {
    activePatientId = id;
    window.closePatientsModal();
    renderActivePatientBanner();
    const pt = (appData.patients || []).find(p => p.id === id);
    if (pt) showToast(`Selected patient: ${pt.name} (${pt.mrn})`, "success");
  };

  window.clearActivePatientSelection = function () {
    activePatientId = null;
    renderActivePatientBanner();
  };

  function renderActivePatientBanner() {
    const banner = document.getElementById("activePatientBanner");
    if (!banner) return;
    const pt = activePatientId ? (appData.patients || []).find(p => p.id === activePatientId && !p.isArchived) : null;
    if (!pt) {
      banner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span style="font-size:12.5px;color:#475569;"><i class="fa-solid fa-user-doctor" style="color:#2563eb;margin-right:6px;"></i>No patient selected — Repertorise freely or attach a patient to save case history.</span>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-outline" style="padding:4px 10px;font-size:12px;" onclick="openPatientsModal()"><i class="fa-solid fa-users"></i> Select Patient</button>
            <button type="button" class="btn btn-primary" style="padding:4px 10px;font-size:12px;" onclick="openPatientFormModal()"><i class="fa-solid fa-user-plus"></i> New Patient</button>
          </div>
        </div>
      `;
      return;
    }

    const encCount = (appData.encounters || []).filter(e => e.patientId === pt.id).length;
    const allergyClean = (pt.allergies || "").trim().toLowerCase();
    const hasAllergy = allergyClean && !["none", "na", "n/a", "nil", "no", "-"].includes(allergyClean);
    banner.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div>
          <span style="font-weight:800;font-size:14px;color:#0f172a;">🩺 ${esc(pt.name)}</span>
          <span style="font-size:12px;color:#475569;margin-left:6px;">(${esc(pt.age)}y / ${esc(pt.gender)} • ${esc(pt.mrn)})</span>
          ${hasAllergy ? `<span style="margin-left:8px;background:#fee2e2;color:#b91c1c;padding:2px 7px;border-radius:4px;font-size:11px;font-weight:700;">⚠️ Allergy: ${esc(pt.allergies)}</span>` : ""}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-outline" style="padding:4px 9px;font-size:12px;" onclick="openPatientHistoryModal('${esc(pt.id)}')"><i class="fa-solid fa-clock-rotate-left"></i> History (${encCount})</button>
          <button type="button" class="btn btn-outline" style="padding:4px 9px;font-size:12px;color:#0f766e;border-color:#99f6e4;" onclick="openPatientAiChat('${esc(pt.id)}')"><i class="fa-solid fa-comments"></i> AI Chat</button>
          <button type="button" class="btn btn-outline" style="padding:4px 9px;font-size:12px;" onclick="openPatientsModal()">Switch</button>
          <button type="button" class="btn btn-outline" style="padding:4px 8px;font-size:12px;color:#64748b;" onclick="clearActivePatientSelection()" title="Unlink patient">✕</button>
        </div>
      </div>
    `;
  }

  window.saveCurrentCaseToPatient = function () {
    if (!activePatientId) {
      showToast("Please select or register a patient first to save this case.", "warning");
      openPatientsModal();
      return;
    }
    const pt = (appData.patients || []).find(p => p.id === activePatientId);
    if (!pt) {
      showToast("Selected patient not found.", "error");
      return;
    }

    const consultationText = (document.getElementById("consultationText")?.value || "").trim();
    const finalRemedy = (document.getElementById("finalRemedy")?.value || "").trim();
    const potency = (document.getElementById("finalPotency")?.value || "200C").trim();
    const dosage = (document.getElementById("finalDosage")?.value || "").trim();
    const clinicalStrategy = document.getElementById("clinicalStrategySelect")?.value || "chronic";
    const minDegree = parseInt(document.getElementById("minDegreeSelect")?.value || "1", 10);

    const syms = (typeof currentSymptoms !== "undefined" && Array.isArray(currentSymptoms))
      ? currentSymptoms.map(s => ({
          id: s.id,
          path: s.path,
          weight: s.weight || 1,
          is_eliminating: !!s.is_eliminating,
          category: s.category || "Particulars",
          originalSymptom: s.originalSymptom || s.clinical_symptom || ""
        }))
      : [];

    const topRemedies = (typeof currentMatrixData !== "undefined" && currentMatrixData && Array.isArray(currentMatrixData.remedies))
      ? currentMatrixData.remedies.slice(0, 6).map(r => ({
          abbr: r.remedy_abbreviation || r.remedy || r.abbr || "",
          full: r.remedy_full || r.full_name || r.name || "",
          sym: r.rubrics_covered || 0,
          deg: r.total_score || 0
        }))
      : [];

    if (!consultationText && syms.length === 0 && !finalRemedy) {
      showToast("Add symptoms or select a remedy before saving case.", "warning");
      return;
    }

    const nowIso = new Date().toISOString();
    const enc = {
      id: "case_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      patientId: pt.id,
      date: nowIso,
      consultationText,
      symptoms: syms,
      clinicalStrategy,
      minDegree,
      topRemedies,
      finalRemedy,
      potency,
      dosage,
      updatedAt: nowIso
    };

    appData.encounters.unshift(enc);
    pt.lastVisit = nowIso;
    pt.updatedAt = nowIso;
    saveData();
    refreshAllClinicUI();
    showToast(`💾 Case saved to ${pt.name}'s history!`, "success");
  };

  window.openPatientHistoryModal = function (patientId) {
    const pt = (appData.patients || []).find(p => p.id === patientId);
    if (!pt) return;
    const modal = document.getElementById("patientHistoryModalBackdrop");
    const title = document.getElementById("pt-history-title");
    const body = document.getElementById("pt-history-body");
    if (!modal || !body) return;

    title.innerHTML = `<i class="fa-solid fa-clock-rotate-left" style="color:#2563eb;margin-right:6px;"></i> ${esc(pt.name)} <span style="font-size:12px;color:#64748b;font-weight:normal;">(${esc(pt.mrn)} • ${esc(pt.age)}y ${esc(pt.gender)})</span>`;

    const encs = (appData.encounters || [])
      .filter(e => e.patientId === pt.id)
      .slice()
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

    let html = `
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;margin-bottom:14px;font-size:12.5px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div>
          <div><strong>Phone:</strong> ${esc(pt.phone || "N/A")} &bull; <strong>Blood:</strong> ${esc(pt.bloodGroup || "Unknown")} &bull; <strong>Allergies:</strong> ${esc(pt.allergies || "None")}</div>
          ${pt.history ? `<div style="margin-top:4px;color:#475569;"><strong>Constitutional History:</strong> ${esc(pt.history)}</div>` : ""}
        </div>
        <button type="button" class="btn btn-outline" style="padding:5px 10px;font-size:12px;color:#0f766e;border-color:#99f6e4;" onclick="closePatientHistoryModal(); openPatientAiChat('${esc(pt.id)}')">💬 Ask AI About This Patient</button>
      </div>
    `;

    if (encs.length === 0) {
      html += `<div style="text-align:center;color:#64748b;padding:28px;font-size:13px;">No saved homeopathic cases for this patient yet.</div>`;
    } else {
      html += encs.map((e, idx) => {
        const rubricsList = (e.symptoms || []).map((s, i) => `<div>${i + 1}. <strong>${esc(s.path)}</strong> (${s.weight || 1}x)</div>`).join("");
        const topList = (e.topRemedies || []).map(r => `<span style="background:#eff6ff;color:#1d4ed8;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:700;">${esc(r.abbr)} (${r.sym}/${r.deg})</span>`).join(" ");
        return `
          <div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin-bottom:12px;background:#ffffff;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;border-bottom:1px solid #f1f5f9;padding-bottom:8px;margin-bottom:8px;">
              <div>
                <span style="font-weight:800;color:#0f172a;font-size:13.5px;">Visit #${encs.length - idx}</span>
                <span style="font-size:12px;color:#64748b;margin-left:8px;">${esc(formatDate(e.date))} ${esc(formatTime(e.date))}</span>
              </div>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn btn-primary" style="padding:4px 10px;font-size:12px;" onclick="loadCaseIntoRepertory('${esc(e.id)}')">🔁 Load into Repertory</button>
                <button type="button" class="btn btn-outline" style="padding:4px 8px;font-size:12px;color:#dc2626;" onclick="deletePatientCase('${esc(e.id)}', '${esc(pt.id)}')">🗑️</button>
              </div>
            </div>
            ${e.finalRemedy ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:7px 10px;margin-bottom:8px;font-size:12.5px;color:#166534;"><strong>Rx:</strong> ${esc(e.finalRemedy)} &bull; <strong>Potency:</strong> ${esc(e.potency || "")} &bull; <strong>Dosage:</strong> ${esc(e.dosage || "")}</div>` : ""}
            ${e.consultationText ? `<div style="font-size:12.5px;color:#334155;margin-bottom:8px;"><strong>Notes:</strong> ${esc(e.consultationText)}</div>` : ""}
            ${rubricsList ? `<div style="font-size:12px;color:#475569;margin-bottom:8px;"><strong>Rubrics (${(e.symptoms || []).length}):</strong><div style="margin-top:3px;padding-left:6px;">${rubricsList}</div></div>` : ""}
            ${topList ? `<div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;"><strong style="font-size:11.5px;color:#64748b;">Top Repertory:</strong> ${topList}</div>` : ""}
          </div>
        `;
      }).join("");
    }

    body.innerHTML = html;
    modal.style.display = "flex";
  };

  window.closePatientHistoryModal = function () {
    const m = document.getElementById("patientHistoryModalBackdrop");
    if (m) m.style.display = "none";
  };

  window.deletePatientCase = function (caseId, patientId) {
    if (!confirm("Delete this saved case from patient history?")) return;
    appData.deletedEncounterIds = Array.from(new Set([...(appData.deletedEncounterIds || []), caseId]));
    appData.encounters = (appData.encounters || []).filter(e => e.id !== caseId);
    saveData();
    refreshAllClinicUI();
    window.openPatientHistoryModal(patientId);
    showToast("Case deleted from history.", "info");
  };

  window.loadCaseIntoRepertory = function (caseId) {
    const enc = (appData.encounters || []).find(e => e.id === caseId);
    if (!enc) return;

    activePatientId = enc.patientId;
    renderActivePatientBanner();

    const consultEl = document.getElementById("consultationText");
    if (consultEl) consultEl.value = enc.consultationText || "";

    const stratEl = document.getElementById("clinicalStrategySelect");
    if (stratEl && enc.clinicalStrategy) stratEl.value = enc.clinicalStrategy;

    const minDegEl = document.getElementById("minDegreeSelect");
    if (minDegEl && enc.minDegree) minDegEl.value = String(enc.minDegree);

    if (typeof currentSymptoms !== "undefined" && Array.isArray(enc.symptoms)) {
      currentSymptoms.length = 0;
      enc.symptoms.forEach(s => currentSymptoms.push({ ...s }));
    }

    // Re-render buckets if helper exists or simple chips
    const buckets = ["bucket-mind", "bucket-generals", "bucket-modalities", "bucket-particulars"];
    buckets.forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ""; });

    (enc.symptoms || []).forEach(sym => {
      let targetId = "bucket-particulars";
      const cat = (sym.category || "").toLowerCase();
      if (cat.includes("mind")) targetId = "bucket-mind";
      else if (cat.includes("general")) targetId = "bucket-generals";
      else if (cat.includes("modalit")) targetId = "bucket-modalities";
      const targetBucket = document.getElementById(targetId);
      if (targetBucket) {
        const chip = document.createElement("div");
        chip.className = "symptom-chip";
        chip.id = `symptom-chip-${sym.id}`;
        chip.innerHTML = `
          <div class="chip-top-row">
            <span class="chip-symptom-title">${esc(sym.originalSymptom || sym.path)}</span>
            <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
              <span class="chip-weight w${sym.weight || 1}" onclick="cycleWeight(this, ${sym.id})">${sym.weight || 1}x</span>
              <span class="chip-del" onclick="this.closest('.symptom-chip').remove(); removeSymptom(${sym.id})"><i class="fa-solid fa-xmark"></i></span>
            </div>
          </div>
          <div class="chip-rubric-matched" onclick="openSynthesisBookView(${sym.id}, '', ${sym.id})">
            <span class="chip-rubric-path"><i class="fa-solid fa-book-bookmark" style="margin-right:4px;color:var(--accent);"></i>${esc(sym.path)}</span>
            <span class="chip-rubric-open-btn"><i class="fa-solid fa-arrow-up-right-from-square"></i></span>
          </div>
        `;
        targetBucket.appendChild(chip);
      }
    });

    if (typeof recalculateMatrix === "function") recalculateMatrix();

    setTimeout(() => {
      const remEl = document.getElementById("finalRemedy");
      const potEl = document.getElementById("finalPotency");
      const dosEl = document.getElementById("finalDosage");
      if (remEl && enc.finalRemedy) remEl.value = enc.finalRemedy;
      if (potEl && enc.potency) potEl.value = enc.potency;
      if (dosEl && enc.dosage) dosEl.value = enc.dosage;
    }, 250);

    window.closePatientHistoryModal();
    window.closePatientsModal();
    showToast("🔁 Past case loaded into Synthesis Repertory!", "success");
  };

  function refreshAllClinicUI() {
    renderActivePatientBanner();
    renderPatientsModalList();
    renderAiFsSidebar();
  }

  // ============================================================================
  // 5. CHATGPT-STYLE FULL-SCREEN CLINICAL AI CHAT (Ported from DocEMR-Web)
  // ============================================================================
  const _aiChatState = {
    patientIds: [],
    files: [],
    messages: [],
    activeThreadKey: "general"
  };

  function getAiChatStoreKey() {
    return (_fbUser && _fbUser.uid) ? `SYNTHESIS_AI_CHATS_${_fbUser.uid}` : "SYNTHESIS_AI_CHATS_LOCAL";
  }

  function loadAiChatStore() {
    if (appData && appData.aiChats && typeof appData.aiChats === "object" && Object.keys(appData.aiChats).length > 0) {
      return appData.aiChats;
    }
    try {
      const raw = localStorage.getItem(getAiChatStoreKey());
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  function saveAiChatStore(store) {
    if (appData) appData.aiChats = store;
    try { localStorage.setItem(getAiChatStoreKey(), JSON.stringify(store)); } catch (e) {}
  }

  function getActiveAiThreadKey() {
    if (_aiChatState.patientIds.length > 0) return _aiChatState.patientIds[0];
    return _aiChatState.activeThreadKey || "general";
  }

  function syncActiveThreadFromStore() {
    const store = loadAiChatStore();
    const key = getActiveAiThreadKey();
    const thread = store[key];
    _aiChatState.messages = (thread && Array.isArray(thread.messages)) ? thread.messages.slice() : [];
  }

  function persistActiveAiThread() {
    const store = loadAiChatStore();
    const key = getActiveAiThreadKey();
    const pt = key !== "general" ? (appData.patients || []).find(p => p.id === key) : null;
    store[key] = {
      key,
      title: pt ? pt.name : "General Homeopathy Chat",
      mrn: pt ? pt.mrn : "",
      patientIds: _aiChatState.patientIds.slice(),
      messages: _aiChatState.messages.slice(-25),
      updatedAt: Date.now()
    };
    saveAiChatStore(store);
    saveData();
  }

  window.openFullAiChat = function () {
    const modal = document.getElementById("ai-chat-fullscreen-modal");
    if (!modal) return;
    if (activePatientId && _aiChatState.patientIds.length === 0) {
      _aiChatState.patientIds = [activePatientId];
    }
    syncActiveThreadFromStore();
    renderAiChatChips();
    renderDashboardAiThread(false);
    renderAiFsSidebar();
    modal.style.display = "flex";
    if (_fbUser) syncWithFirebaseCloud(false);
    document.getElementById("ai-fs-input")?.focus();
  };

  window.openPatientAiChat = function (patientId) {
    _aiChatState.patientIds = patientId ? [patientId] : [];
    _aiChatState.activeThreadKey = patientId || "general";
    window.closePatientsModal();
    window.openFullAiChat();
  };

  window.closeFullAiChat = function () {
    const modal = document.getElementById("ai-chat-fullscreen-modal");
    if (modal) modal.style.display = "none";
  };

  window.toggleAiFsSidebar = function (forceState) {
    const sb = document.getElementById("ai-fs-sidebar");
    if (!sb) return;
    if (typeof forceState === "boolean") sb.classList.toggle("open", forceState);
    else sb.classList.toggle("open");
  };

  window.startNewGeneralAiChat = function () {
    _aiChatState.patientIds = [];
    _aiChatState.messages = [];
    _aiChatState.activeThreadKey = "general";
    renderAiChatChips();
    renderDashboardAiThread(false);
    renderAiFsSidebar();
    window.toggleAiFsSidebar(false);
    document.getElementById("ai-fs-input")?.focus();
  };

  window.switchAiChatThread = function (key) {
    const store = loadAiChatStore();
    const thread = store[key];
    _aiChatState.activeThreadKey = key;
    if (key === "general") {
      _aiChatState.patientIds = [];
    } else {
      _aiChatState.patientIds = (thread && Array.isArray(thread.patientIds) && thread.patientIds.length) ? thread.patientIds.slice() : [key];
    }
    syncActiveThreadFromStore();
    renderAiChatChips();
    renderDashboardAiThread(false);
    renderAiFsSidebar();
    window.toggleAiFsSidebar(false);
  };

  function renderAiFsSidebar() {
    const listEl = document.getElementById("ai-fs-thread-list");
    const titleEl = document.getElementById("ai-fs-title");
    const subEl = document.getElementById("ai-fs-subtitle");
    const activeKey = getActiveAiThreadKey();
    const activePt = activeKey !== "general" ? (appData.patients || []).find(p => p.id === activeKey) : null;
    if (titleEl) titleEl.textContent = activePt ? `${activePt.name} (${activePt.mrn})` : "General Homeopathy AI";
    if (subEl) {
      subEl.textContent = _aiChatState.patientIds.length > 1
        ? `Context: ${_aiChatState.patientIds.length} patients attached`
        : (activePt ? `${activePt.age}y ${activePt.gender} • Allergies: ${activePt.allergies || "None"}` : "Ask Materia Medica, Repertory, or attach patient(s)");
    }
    if (!listEl) return;

    const store = loadAiChatStore();
    const threads = Object.values(store).filter(t => t && Array.isArray(t.messages) && t.messages.length > 0);
    threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    if (threads.length === 0) {
      listEl.innerHTML = `<div style="padding:14px;font-size:0.78rem;color:#64748b;text-align:center;">No saved patient chats yet. Attach a patient &amp; ask AI to start!</div>`;
      return;
    }
    listEl.innerHTML = threads.map(t => {
      const pt = t.key !== "general" ? (appData.patients || []).find(p => p.id === t.key) : null;
      const name = pt ? pt.name : (t.title || "General Homeopathy Chat");
      const mrn = pt ? pt.mrn : (t.mrn || "");
      const lastMsg = t.messages[t.messages.length - 1];
      const preview = lastMsg ? String(lastMsg.text || "").slice(0, 44) : "";
      const timeStr = t.updatedAt ? new Date(t.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const isActive = t.key === activeKey;
      return `<div class="ai-fs-thread-item ${isActive ? "active" : ""}" onclick="switchAiChatThread('${esc(t.key)}')">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
          <strong style="font-size:0.82rem;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(name)}</strong>
          <span style="font-size:0.68rem;color:#64748b;flex-shrink:0;">${esc(timeStr)}</span>
        </div>
        <div style="font-size:0.72rem;color:#475569;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">${mrn ? `<span style="color:#0f766e;font-weight:700;">${esc(mrn)}</span> • ` : ""}${esc(preview)}</div>
      </div>`;
    }).join("");
  }

  window.toggleAiFsPatientPicker = function (forceState) {
    const picker = document.getElementById("ai-fs-patient-picker");
    if (!picker) return;
    const open = typeof forceState === "boolean" ? forceState : (picker.style.display === "none");
    picker.style.display = open ? "block" : "none";
    if (open) window.renderAiFsPatientPickerList();
  };

  window.renderAiFsPatientPickerList = function () {
    const listEl = document.getElementById("ai-fs-patient-picker-list");
    if (!listEl) return;
    const q = (document.getElementById("ai-fs-patient-search")?.value || "").trim().toLowerCase();
    const pts = (appData.patients || []).filter(p => !p.isArchived && (!q || (p.name || "").toLowerCase().includes(q) || (p.mrn || "").toLowerCase().includes(q)));
    if (pts.length === 0) {
      listEl.innerHTML = `<div style="font-size:0.78rem;color:#64748b;">No active patients found.</div>`;
      return;
    }
    listEl.innerHTML = pts.slice(0, 30).map(pt => {
      const checked = _aiChatState.patientIds.includes(pt.id);
      return `<label style="display:flex;align-items:center;gap:6px;background:#fff;border:1px solid ${checked ? "#0d9488" : "#cbd5e1"};border-radius:8px;padding:6px 8px;font-size:0.78rem;cursor:pointer;">
        <input type="checkbox" ${checked ? "checked" : ""} onchange="toggleAiChatPatientId('${esc(pt.id)}', this.checked)">
        <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"><strong>${esc(pt.name)}</strong> (${esc(pt.mrn)})</span>
      </label>`;
    }).join("");
  };

  window.toggleAiChatPatientId = function (id, attach) {
    if (attach) {
      if (!_aiChatState.patientIds.includes(id)) _aiChatState.patientIds.push(id);
    } else {
      _aiChatState.patientIds = _aiChatState.patientIds.filter(x => x !== id);
    }
    syncActiveThreadFromStore();
    renderAiChatChips();
    renderDashboardAiThread(false);
    renderAiFsSidebar();
    window.renderAiFsPatientPickerList();
  };

  window.handleAiChatFilesSelected = function (input) {
    const files = Array.from((input && input.files) || []);
    files.slice(0, 4).forEach(file => {
      if (file.size > 6 * 1024 * 1024) {
        showToast(`File ${file.name} exceeds 6MB limit.`, "warning");
        return;
      }
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = String(e.target.result || "");
        const commaIdx = dataUrl.indexOf(",");
        if (commaIdx < 0) return;
        _aiChatState.files.push({
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          base64: dataUrl.slice(commaIdx + 1)
        });
        renderAiChatChips();
      };
      reader.readAsDataURL(file);
    });
    if (input) input.value = "";
  };

  function renderAiChatChips() {
    const fsChips = document.getElementById("ai-fs-context-chips");
    if (!fsChips) return;
    const ptHtml = _aiChatState.patientIds.map(id => {
      const pt = (appData.patients || []).find(p => p.id === id);
      if (!pt) return "";
      return `<span style="background:#ccfbf1;color:#0f766e;padding:3px 8px;border-radius:12px;font-size:0.74rem;font-weight:700;display:inline-flex;align-items:center;gap:4px;">🩺 ${esc(pt.name)} <button type="button" onclick="toggleAiChatPatientId('${esc(id)}', false)" style="border:none;background:none;cursor:pointer;font-weight:800;color:#0f766e;padding:0;">&times;</button></span>`;
    }).join("");
    const fileHtml = _aiChatState.files.map((f, idx) =>
      `<span style="background:#e0f2fe;color:#0369a1;padding:3px 8px;border-radius:12px;font-size:0.74rem;font-weight:700;display:inline-flex;align-items:center;gap:4px;">📎 ${esc(f.name)} <button type="button" onclick="_removeAiChatFile(${idx})" style="border:none;background:none;cursor:pointer;font-weight:800;color:#0369a1;padding:0;">&times;</button></span>`
    ).join("");
    fsChips.innerHTML = ptHtml + fileHtml;
  }

  window._removeAiChatFile = function (idx) {
    _aiChatState.files.splice(idx, 1);
    renderAiChatChips();
  };

  function buildAiPatientContext(patientIds) {
    const now = new Date();
    let ctx = `CURRENT DATE/TIME: ${now.toLocaleString()} (${now.toISOString()})\n`;

    if (patientIds && patientIds.length > 0) {
      ctx += "\n" + patientIds.map(id => {
        const pt = (appData.patients || []).find(p => p.id === id);
        if (!pt) return "";
        const encs = (appData.encounters || [])
          .filter(e => e && e.patientId === pt.id)
          .slice()
          .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
          .slice(0, 15);
        const encText = encs.map((e, idx) => {
          const rubrics = (e.symptoms || []).map(s => `${s.path} (${s.weight || 1}x)`).join("; ");
          const topRems = (e.topRemedies || []).map(r => `${r.abbr} [Sym:${r.sym}, Deg:${r.deg}]`).join(", ");
          return [
            `  Visit #${idx + 1} — ${formatDate(e.date)} at ${formatTime(e.date)}`,
            `    Rx: ${e.finalRemedy || "None"} | Potency: ${e.potency || "N/A"} | Dosage: ${e.dosage || "N/A"}`,
            `    Rubrics: ${rubrics || "None"}`,
            `    Top Repertory Contenders: ${topRems || "N/A"}`,
            `    Consultation Notes: ${e.consultationText || "None"}`
          ].join("\n");
        }).join("\n");

        return `PATIENT: ${pt.name} | Age/Sex: ${pt.age}y ${pt.gender} | MRN: ${pt.mrn} | Phone: ${pt.phone || "N/A"} | Blood: ${pt.bloodGroup || "Unknown"}\nAllergies: ${pt.allergies || "None"}\nConstitutional/Medical History: ${pt.history || "None"}\nTotal Saved Visits: ${encs.length}\n${encText || "  - No prior saved cases"}`;
      }).filter(Boolean).join("\n\n");
    }

    // Also include active repertorisation workspace if populated
    if (typeof currentSymptoms !== "undefined" && currentSymptoms.length > 0) {
      const activeRubrics = currentSymptoms.map((s, i) => `${i + 1}. ${s.path} (${s.weight || 1}x)`).join("; ");
      const activeTop = (typeof currentMatrixData !== "undefined" && currentMatrixData && Array.isArray(currentMatrixData.remedies))
        ? currentMatrixData.remedies.slice(0, 6).map(r => `${r.remedy_abbreviation || r.remedy} (${r.rubrics_covered}/${r.total_score})`).join(", ")
        : "";
      ctx += `\n\nCURRENT ACTIVE REPERTORISATION WORKSPACE:\nActive Rubrics: ${activeRubrics}\nTop Contenders: ${activeTop || "Not calculated"}`;
    }

    return ctx;
  }

  function formatAiMarkdown(text) {
    let safe = esc(String(text || ""));
    safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/`([^`]+)`/g, '<code style="background:#e2e8f0;padding:1px 4px;border-radius:4px;font-size:0.8em;">$1</code>');
    safe = safe.replace(/^\s*[\*\-]\s+(.+)$/gm, '<div style="padding-left:12px;text-indent:-10px;">• $1</div>');
    return safe;
  }

  window.copyAiReply = function (idx) {
    const msg = _aiChatState.messages[idx];
    if (!msg || !msg.text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(msg.text).then(() => showToast("Copied AI response!", "success")).catch(() => {});
    }
  };

  function renderDashboardAiThread(isThinking = false) {
    const fsMessages = document.getElementById("ai-fs-messages");
    const fsScroll = document.getElementById("ai-fs-messages-scroll");
    if (!fsMessages) return;

    const bubbles = _aiChatState.messages.map((m, idx) => {
      if (m.role === "user") {
        return `<div style="align-self:flex-end;max-width:85%;background:#0f766e;color:#fff;padding:10px 14px;border-radius:16px 16px 4px 16px;font-size:0.9rem;line-height:1.45;white-space:pre-wrap;">${esc(m.text)}</div>`;
      }
      return `<div style="align-self:flex-start;max-width:92%;background:#f8fafc;color:#0f172a;border:1px solid #e2e8f0;padding:12px 15px;border-radius:16px 16px 16px 4px;font-size:0.9rem;line-height:1.55;white-space:pre-wrap;">${formatAiMarkdown(m.text)}<div style="margin-top:6px;text-align:right;"><button type="button" onclick="copyAiReply(${idx})" style="border:none;background:#e2e8f0;color:#334155;font-size:0.7rem;font-weight:700;padding:2px 8px;border-radius:6px;cursor:pointer;">📋 Copy</button></div></div>`;
    });

    if (isThinking) {
      bubbles.push(`<div style="align-self:flex-start;background:#f0fdfa;color:#0f766e;border:1px solid #99f6e4;padding:9px 14px;border-radius:14px;font-size:0.84rem;font-weight:600;">✨ Thinking...</div>`);
    }

    if (bubbles.length === 0) {
      fsMessages.innerHTML = `<div style="text-align:center;color:#64748b;padding:48px 16px;">
        <div style="font-size:2rem;margin-bottom:8px;">🩺✨</div>
        <div style="font-weight:800;font-size:1.05rem;color:#0f172a;margin-bottom:4px;">Synthesis Homeopathy Clinical AI</div>
        <div style="font-size:0.86rem;">Ask Materia Medica differentials, potency guidance, attach patient(s) for full visit &amp; repertorisation memory, or upload a lab report/PDF.</div>
      </div>`;
    } else {
      fsMessages.innerHTML = bubbles.join("");
      if (fsScroll) fsScroll.scrollTop = fsScroll.scrollHeight;
    }
  }

  window.clearDashboardAiChat = function () {
    _aiChatState.messages = [];
    const store = loadAiChatStore();
    const key = getActiveAiThreadKey();
    store[key] = { key, title: (store[key] && store[key].title) || "Chat", mrn: (store[key] && store[key].mrn) || "", patientIds: _aiChatState.patientIds.slice(), messages: [], clearedAt: Date.now(), updatedAt: Date.now() };
    saveAiChatStore(store);
    saveData();
    renderDashboardAiThread(false);
    renderAiFsSidebar();
  };

  function rankDiscoveredGeminiModels(modelsArray) {
    if (!Array.isArray(modelsArray)) return [];
    const valid = modelsArray
      .filter(m => {
        if (!m || !m.name) return false;
        const methods = m.supportedGenerationMethods || [];
        if (!methods.includes("generateContent")) return false;
        const n = m.name.toLowerCase();
        if (!n.includes("gemini")) return false;
        if (/(embedding|aqa|imagen|veo|tts|audio|robotics|computer-use|vision-only)/.test(n)) return false;
        if (n === "gemini-pro" || n === "models/gemini-pro" || n.includes("gemini-1.0")) return false;
        return true;
      })
      .map(m => m.name.replace(/^models\//, ""));

    const score = (name) => {
      const n = name.toLowerCase();
      if (n.includes("3.5-flash")) return 130;
      if (n.includes("3.1-flash")) return 125;
      if (n.includes("2.5-flash-lite")) return 120;
      if (n.includes("2.0-flash-lite")) return 115;
      if (n.includes("2.5-flash")) return 110;
      if (n.includes("2.0-flash")) return 105;
      if (n.includes("1.5-flash")) return 90;
      return 50;
    };
    return valid.sort((a, b) => score(b) - score(a));
  }

  async function discoverGeminiModels(apiKey) {
    const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey }
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return rankDiscoveredGeminiModels(data.models || []);
  }

  window.sendFullAiChat = async function () {
    const fsIn = document.getElementById("ai-fs-input");
    if (!fsIn) return;
    const question = fsIn.value.trim();
    if (!question && _aiChatState.files.length === 0) {
      showToast("Type a question or attach a report first.", "info");
      return;
    }

    const apiKey = (localStorage.getItem("GEMINI_API_KEY") || "").trim();
    if (!apiKey) {
      showToast("Please add your Gemini API Key in Settings first.", "warning");
      if (typeof openSettingsModal === "function") openSettingsModal();
      return;
    }

    fsIn.value = "";
    // Yield to browser paint to keep INP fast (<16ms) before updating DOM/storage
    await new Promise(r => setTimeout(r, 0));

    window.toggleAiFsPatientPicker(false);

    const fsSendBtn = document.getElementById("ai-fs-send-btn");
    _aiChatState.messages.push({ role: "user", text: question || "(Attached report for analysis)", ts: Date.now() });
    renderDashboardAiThread(true);
    if (fsSendBtn) { fsSendBtn.disabled = true; fsSendBtn.textContent = "Thinking..."; }
    setTimeout(() => { persistActiveAiThread(); renderAiFsSidebar(); }, 0);

    try {
      let cachedModel = localStorage.getItem("synthesis_gemini_working_model") || "";
      let candidateModels = cachedModel ? [cachedModel] : [];
      const fallbackList = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash", "gemini-2.0-flash"];
      fallbackList.forEach(m => { if (!candidateModels.includes(m)) candidateModels.push(m); });

      const ptContext = buildAiPatientContext(_aiChatState.patientIds);
      const historyText = _aiChatState.messages.slice(-13, -1).map(m => `${m.role === "user" ? "Doctor" : "AI"}: ${m.text}`).join("\n");
      const sysPrompt = `You are an expert Classical Homeopathic Physician & Repertory AI assistant inside Synthesis Homeopathy v1.1.0. Strictly use ONLY the provided patient records and never invent visits, dates, rubrics, or prescriptions. Give concise, clinically actionable homeopathic differential analysis (Kentian / Boericke / Clarke / Nash principles), potency/repetition insights, or lab report interpretation.`;
      const fullText = `${sysPrompt}\n\n${ptContext ? "CLINICAL CONTEXT:\n" + ptContext + "\n\n" : ""}${historyText ? "RECENT CONVERSATION:\n" + historyText + "\n\n" : ""}DOCTOR'S QUESTION: ${question || "Please analyze the attached report/image and summarize key clinical findings."}`;
      const parts = [{ text: fullText }, ..._aiChatState.files.map(f => ({ inlineData: { mimeType: f.mimeType, data: f.base64 } }))];

      async function tryModels(modelsToTry) {
        let lastErr = null;
        for (const model of modelsToTry) {
          try {
            const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
            const resp = await fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
              body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.2, maxOutputTokens: 1400 } })
            });
            if (resp.ok) {
              const data = await resp.json();
              const txt = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts.map(p => p.text || "").join("")) || "";
              if (txt) {
                localStorage.setItem("synthesis_gemini_working_model", model);
                return { reply: txt, err: null };
              }
            } else {
              const errData = await resp.json().catch(() => ({}));
              lastErr = new Error((errData.error && errData.error.message) || `Gemini HTTP ${resp.status}`);
            }
          } catch (e) {
            lastErr = e;
          }
        }
        return { reply: "", err: lastErr };
      }

      let res = await tryModels(candidateModels);
      if (!res.reply) {
        // Dynamically discover live models for this API key (same as DocEMR)
        localStorage.removeItem("synthesis_gemini_working_model");
        const discovered = await discoverGeminiModels(apiKey);
        if (discovered.length > 0) {
          res = await tryModels(discovered.slice(0, 4));
        }
      }

      if (!res.reply) throw (res.err || new Error("No response returned from Gemini"));

      _aiChatState.messages.push({ role: "assistant", text: res.reply.trim(), ts: Date.now() });
      _aiChatState.files = [];
      renderAiChatChips();
      persistActiveAiThread();
      renderDashboardAiThread(false);
      renderAiFsSidebar();
    } catch (err) {
      _aiChatState.messages.push({ role: "assistant", text: "⚠️ AI Error: " + (err.message || "Failed to reach Gemini"), ts: Date.now() });
      persistActiveAiThread();
      renderDashboardAiThread(false);
      renderAiFsSidebar();
    } finally {
      if (fsSendBtn) { fsSendBtn.disabled = false; fsSendBtn.textContent = "➤ Send"; }
    }
  };

  // ============================================================================
  // 6. BOOKMARKS (RUBRICS & REMEDIES) + REMEDY RELATIONSHIPS (v1.1.5)
  // ============================================================================
  let _relationshipsCache = null;

  async function loadRelationships() {
    if (_relationshipsCache) return _relationshipsCache;
    try {
      const res = await fetch("/static/mm/relationships.json");
      if (res.ok) _relationshipsCache = await res.json();
    } catch (e) {}
    return _relationshipsCache || {};
  }

  window.getRemedyRelations = function (abbr) {
    if (!_relationshipsCache || !abbr) return null;
    const key = String(abbr).replace(/\.$/, "").trim().toLowerCase();
    return _relationshipsCache[key] || null;
  };

  window.renderRemedyRelationsHtml = function (abbr, compact = false) {
    const rel = window.getRemedyRelations(abbr);
    if (!rel) return "";
    const parts = [];
    if (rel.complementary) parts.push(`<span style="color:#0f766e;"><strong>Complementary:</strong> ${esc(rel.complementary)}</span>`);
    if (rel.follows_well) parts.push(`<span style="color:#1d4ed8;"><strong>Follows well:</strong> ${esc(rel.follows_well)}</span>`);
    if (rel.antidotes) parts.push(`<span style="color:#b45309;"><strong>Antidotes:</strong> ${esc(rel.antidotes)}</span>`);
    if (rel.inimical) parts.push(`<span style="color:#b91c1c;"><strong>⚠️ Inimical:</strong> ${esc(rel.inimical)}</span>`);
    if (!compact && rel.compare) parts.push(`<span style="color:#475569;"><strong>Compare:</strong> ${esc(rel.compare)}</span>`);
    if (parts.length === 0) return "";
    if (compact) {
      return `<div style="margin-top:6px;padding:6px 8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.45;display:flex;flex-direction:column;gap:2px;">${parts.slice(0, 3).join("")}</div>`;
    }
    return `<div style="margin-bottom:12px;padding:10px 12px;background:#f0fdfa;border:1px solid #99f6e4;border-radius:8px;font-size:12.5px;line-height:1.5;display:flex;flex-direction:column;gap:4px;">
      <div style="font-weight:800;color:#0f766e;font-size:12px;text-transform:uppercase;letter-spacing:0.4px;"><i class="fa-solid fa-link"></i> Classical Remedy Relationships</div>
      ${parts.join("")}
    </div>`;
  };

  window.isRubricBookmarked = function (id) {
    return (appData.bookmarkedRubrics || []).some(r => String(r.id) === String(id));
  };

  window.toggleRubricBookmark = function (id, path, btnEl) {
    if (!Array.isArray(appData.bookmarkedRubrics)) appData.bookmarkedRubrics = [];
    const idx = appData.bookmarkedRubrics.findIndex(r => String(r.id) === String(id));
    let active = false;
    if (idx >= 0) {
      appData.bookmarkedRubrics.splice(idx, 1);
      showToast("Removed rubric from Bookmarks.", "info");
    } else {
      appData.bookmarkedRubrics.unshift({ id: Number(id), path: String(path || ""), addedAt: Date.now() });
      active = true;
      showToast("★ Rubric bookmarked!", "success");
    }
    saveData();
    if (btnEl) btnEl.innerHTML = active ? "★ Bookmarked" : "☆ Bookmark";
    if (document.getElementById("bookmarksModalBackdrop")?.style.display === "flex") renderBookmarksModal();
  };

  window.isRemedyBookmarked = function (abbr) {
    const clean = String(abbr || "").replace(/\.$/, "").trim().toLowerCase();
    return (appData.bookmarkedRemedies || []).some(r => String(r.abbr || "").toLowerCase() === clean);
  };

  window.toggleRemedyBookmark = function (abbr, fullName, btnEl) {
    const clean = String(abbr || "").replace(/\.$/, "").trim().toLowerCase();
    if (!clean) return;
    if (!Array.isArray(appData.bookmarkedRemedies)) appData.bookmarkedRemedies = [];
    const idx = appData.bookmarkedRemedies.findIndex(r => String(r.abbr || "").toLowerCase() === clean);
    let active = false;
    if (idx >= 0) {
      appData.bookmarkedRemedies.splice(idx, 1);
      showToast("Removed remedy from Bookmarks.", "info");
    } else {
      appData.bookmarkedRemedies.unshift({ abbr: clean, fullName: String(fullName || clean), addedAt: Date.now() });
      active = true;
      showToast(`★ ${clean.toUpperCase()} bookmarked!`, "success");
    }
    saveData();
    if (btnEl) btnEl.innerHTML = active ? "★" : "☆";
    if (document.getElementById("bookmarksModalBackdrop")?.style.display === "flex") renderBookmarksModal();
  };

  window.openBookmarksModal = function () {
    renderBookmarksModal();
    const m = document.getElementById("bookmarksModalBackdrop");
    if (m) m.style.display = "flex";
  };

  window.closeBookmarksModal = function () {
    const m = document.getElementById("bookmarksModalBackdrop");
    if (m) m.style.display = "none";
  };

  function renderBookmarksModal() {
    const body = document.getElementById("bookmarks-modal-body");
    if (!body) return;
    const rubs = appData.bookmarkedRubrics || [];
    const rems = appData.bookmarkedRemedies || [];

    const rubHtml = rubs.length === 0
      ? `<div style="color:#64748b;font-size:12.5px;padding:10px 0;">No bookmarked rubrics yet. Tap <strong>☆ Bookmark</strong> inside any Synthesis Book Page to save one!</div>`
      : rubs.map(r => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:6px;background:#fff;">
          <span style="font-size:12.5px;font-weight:700;color:#1e293b;cursor:pointer;flex:1;" onclick="closeBookmarksModal(); openSynthesisBookView(${Number(r.id)}, '', ${Number(r.id)})">${esc(r.path)}</span>
          <div style="display:flex;gap:5px;flex-shrink:0;">
            <button type="button" class="btn btn-primary" style="padding:4px 8px;font-size:11.5px;" onclick="if(typeof executeAddRubric==='function'){executeAddRubric(${Number(r.id)}, '${esc(r.path).replace(/'/g, "\\'")}'); closeBookmarksModal();}">+ Add</button>
            <button type="button" class="btn btn-outline" style="padding:4px 7px;font-size:11.5px;color:#b91c1c;" onclick="toggleRubricBookmark(${Number(r.id)}, '')">✕</button>
          </div>
        </div>
      `).join("");

    const remHtml = rems.length === 0
      ? `<div style="color:#64748b;font-size:12.5px;padding:10px 0;">No bookmarked remedies yet. Tap <strong>☆</strong> in any Materia Medica window to save one!</div>`
      : rems.map(r => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:6px;background:#fff;">
          <span style="font-size:13px;font-weight:700;color:#0f766e;cursor:pointer;flex:1;" onclick="closeBookmarksModal(); openMateriaMedicaModal('${esc(r.abbr)}', '${esc(r.fullName).replace(/'/g, "\\'")}')">${esc(r.abbr.toUpperCase())} — <span style="color:#334155;font-weight:500;">${esc(r.fullName)}</span></span>
          <button type="button" class="btn btn-outline" style="padding:4px 7px;font-size:11.5px;color:#b91c1c;" onclick="toggleRemedyBookmark('${esc(r.abbr)}', '')">✕</button>
        </div>
      `).join("");

    body.innerHTML = `
      <div style="margin-bottom:16px;">
        <div style="font-weight:800;font-size:13px;color:#1d4ed8;margin-bottom:8px;">★ Bookmarked Rubrics (${rubs.length})</div>
        ${rubHtml}
      </div>
      <div>
        <div style="font-weight:800;font-size:13px;color:#0f766e;margin-bottom:8px;">★ Bookmarked Remedies (${rems.length})</div>
        ${remHtml}
      </div>
    `;
  }

  // ============================================================================
  // 7. ORGANON OF MEDICINE (294 APHORISMS) & PHATAK / COWPERTHWAITE HELPERS (v1.2.0)
  // ============================================================================
  let _organonCache = null;

  window.openOrganonModal = async function () {
    const m = document.getElementById("organonModalBackdrop");
    if (!m) return;
    m.style.display = "flex";
    const body = document.getElementById("organon-modal-body");
    if (!body) return;
    if (!_organonCache) {
      body.innerHTML = `<div style="text-align:center;padding:30px;color:#64748b;">Loading Organon of Medicine (294 Aphorisms)...</div>`;
      try {
        const res = await fetch("/static/mm/organon.json");
        if (res.ok) _organonCache = await res.json();
      } catch (e) {}
    }
    window.renderOrganonList();
  };

  window.closeOrganonModal = function () {
    const m = document.getElementById("organonModalBackdrop");
    if (m) m.style.display = "none";
  };

  window.renderOrganonList = function () {
    const body = document.getElementById("organon-modal-body");
    if (!body) return;
    if (!_organonCache || !Array.isArray(_organonCache)) {
      body.innerHTML = `<div style="text-align:center;padding:24px;color:#b91c1c;">Organon data unavailable offline until loaded once.</div>`;
      return;
    }
    const q = (document.getElementById("organon-search-input")?.value || "").trim().toLowerCase();
    const filtered = _organonCache.filter(item => {
      if (!q) return true;
      return String(item.aphorism || "").toLowerCase().includes(q) || String(item.text || "").toLowerCase().includes(q);
    });
    const slice = filtered.slice(0, 60);
    if (slice.length === 0) {
      body.innerHTML = `<div style="text-align:center;padding:24px;color:#64748b;">No aphorisms match "${esc(q)}".</div>`;
      return;
    }
    body.innerHTML = slice.map(item => `
      <div style="border:1px solid #e2e8f0;border-radius:8px;padding:12px;margin-bottom:10px;background:#fff;">
        <div style="font-weight:800;font-size:13px;color:#1d4ed8;margin-bottom:6px;">§ Aphorism ${esc(item.aphorism)}</div>
        <div style="font-size:13px;line-height:1.65;color:#1e293b;white-space:pre-wrap;">${esc(item.text)}</div>
      </div>
    `).join("") + (filtered.length > 60 ? `<div style="text-align:center;font-size:12px;color:#64748b;padding:8px;">Showing first 60 of ${filtered.length} matching aphorisms. Type an aphorism number or keyword to narrow down.</div>` : "");
  };

  window.renderStructuredMMEntry = function (container, entry, sourceLabel) {
    if (!container || !entry) return;
    const raw = String(entry.text || "");
    const formatted = esc(raw)
      .replace(/\[([^\]]+)\]/g, '<div style="margin-top:12px;margin-bottom:4px;font-weight:800;color:#0f766e;font-size:13.5px;border-bottom:1px solid #e2e8f0;padding-bottom:2px;">$1</div>')
      .replace(/=== ([^=]+) ===/g, '<div style="font-size:15px;font-weight:800;color:#0f172a;margin-bottom:6px;">$1</div>');
    container.innerHTML = `
      <div style="padding:4px 2px;">
        <div style="font-size:11.5px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:8px;">${esc(sourceLabel)}</div>
        <div style="font-size:13.5px;line-height:1.7;color:#1e293b;white-space:pre-wrap;">${formatted}</div>
      </div>
    `;
  };

  // Boot on DOM ready
  function bootClinicSyncModule() {
    // Register PWA Service Worker for full offline app shell + DB/MM caching
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator && /^https?:$/i.test(window.location.protocol)) {
      let refreshing = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (refreshing) return;
        refreshing = true;
        window.location.reload();
      });
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }

    loadRelationships();
    loadLocalAppData();
    refreshAllClinicUI();
    if (hasPendingSyncFlag()) setHeaderSyncLight("pending");
    initFirebaseHarness();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootClinicSyncModule);
  } else {
    bootClinicSyncModule();
  }
})();
