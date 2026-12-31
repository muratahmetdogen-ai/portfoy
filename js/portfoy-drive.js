/* Portföyüm — İsteğe Bağlı Google Drive (appDataFolder) Yedekleme Modülü (v95)
 * - Varsayılan KAPALI: Kullanıcı "Google Drive ile Bağlan" demeden hiçbir OAuth/Drive ağ çağrısı yapmaz.
 * - OAuth kapsamı: yalnızca https://www.googleapis.com/auth/drive.appdata (uygulamanın gizli klasörü).
 * - Token cihazda PortfoyGuard.secrets (AES-GCM) ile şifreli saklanır.
 * - Yedek, PIN kasası açıksa PortfoyGuard.backup.encode (AES-GCM-256) ile uçtan uca şifreli yüklenir.
 */
(function (global) {
  "use strict";

  const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  const BACKUP_FILENAME = "portfoy-yedek.json";
  const TOKEN_KEY = "portfoy_drive_token_enc";
  const META_KEY = "portfoy_drive_meta";

  const DEFAULT_GOOGLE_DRIVE_CLIENT_ID =
    "129294410434-u519c07fjr8o028glakdo8o5oeoqf8q0.apps.googleusercontent.com";
  let GOOGLE_DRIVE_CLIENT_ID =
    (typeof global.GOOGLE_DRIVE_CLIENT_ID === "string" && global.GOOGLE_DRIVE_CLIENT_ID) ||
    DEFAULT_GOOGLE_DRIVE_CLIENT_ID;

  let memToken = null;
  let socialInitedFor = "";

  function safeLSGet(k) {
    try {
      const raw = global.localStorage && global.localStorage.getItem(k);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function safeLSSet(k, v) {
    try {
      if (!global.localStorage) return;
      if (v == null) global.localStorage.removeItem(k);
      else global.localStorage.setItem(k, JSON.stringify(v));
    } catch (e) {}
  }

  function getClientId() {
    return GOOGLE_DRIVE_CLIENT_ID || "";
  }

  function setClientId(id) {
    GOOGLE_DRIVE_CLIENT_ID = String(id || "").trim();
  }

  function getMeta() {
    return safeLSGet(META_KEY) || { connected: false, email: "", lastBackupAt: null };
  }

  function isConnected() {
    return !!(memToken && memToken.accessToken) || !!getMeta().connected;
  }

  function createPreRestoreSnapshot(rawJsonStr) {
    try {
      if (!global.localStorage) return null;
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const key = "portfoy_backup_pre_drive_" + ts;
      const payload = typeof rawJsonStr === "string" && rawJsonStr.trim() ? rawJsonStr : "{}";
      global.localStorage.setItem(key, payload);
      return key;
    } catch (e) {
      return null;
    }
  }

  async function saveToken(tokObj) {
    memToken = tokObj || null;
    if (!tokObj) {
      safeLSSet(TOKEN_KEY, null);
      return;
    }
    try {
      if (global.PortfoyGuard && global.PortfoyGuard.secrets && typeof global.PortfoyGuard.secrets.encryptObj === "function") {
        const enc = await global.PortfoyGuard.secrets.encryptObj(tokObj);
        if (enc && global.localStorage) {
          global.localStorage.setItem(TOKEN_KEY, enc);
          return;
        }
      }
    } catch (e) {}
  }

  async function loadToken() {
    if (memToken && memToken.accessToken) return memToken;
    try {
      const raw = global.localStorage && global.localStorage.getItem(TOKEN_KEY);
      if (raw && global.PortfoyGuard && global.PortfoyGuard.secrets && typeof global.PortfoyGuard.secrets.decryptObj === "function") {
        const dec = await global.PortfoyGuard.secrets.decryptObj(raw);
        if (dec && dec.accessToken) {
          memToken = dec;
          return memToken;
        }
      }
    } catch (e) {}
    return null;
  }

  function resolveProvider(opts) {
    return (
      (opts && opts.authProvider) ||
      (global.Capacitor && global.Capacitor.Plugins && (global.Capacitor.Plugins.SocialLogin || global.Capacitor.Plugins.GoogleAuth)) ||
      null
    );
  }

  async function connect(opts) {
    const provider = resolveProvider(opts);
    const cid = (opts && opts.clientId) || getClientId();
    if (!provider && !cid) {
      throw new Error("Google Drive Client ID henüz yapılandırılmadı. Önce Google Cloud Console'dan Android OAuth Client ID oluşturup ekleyin.");
    }
    if (!provider) {
      throw new Error("Google oturum açma eklentisi bu ortamda bulunamadı (Android APK gerektirir).");
    }
    // @capgo/capacitor-social-login: yalnızca kullanıcı Bağlan dediğinde lazy initialize
    if (typeof provider.initialize === "function" && socialInitedFor !== cid) {
      await provider.initialize({
        google: {
          webClientId: cid,
          mode: "online"
        }
      });
      socialInitedFor = cid;
    }
    const res =
      typeof provider.login === "function"
        ? await provider.login({ provider: "google", options: { scopes: [DRIVE_SCOPE] } })
        : typeof provider.signIn === "function"
          ? await provider.signIn({ scopes: [DRIVE_SCOPE], clientId: cid })
          : null;
    const accessToken =
      (res && res.result && res.result.accessToken && res.result.accessToken.token) ||
      (res && res.authentication && res.authentication.accessToken) ||
      (res && res.accessToken && (typeof res.accessToken === "string" ? res.accessToken : res.accessToken.token)) ||
      "";
    if (!accessToken) throw new Error("Google Drive yetkilendirmesi tamamlanamadı.");
    const email = (res && res.result && res.result.profile && res.result.profile.email) || (res && res.email) || "";
    await saveToken({ accessToken, savedAt: Date.now() });
    const meta = { ...getMeta(), connected: true, email };
    safeLSSet(META_KEY, meta);
    return meta;
  }

  async function disconnect(opts) {
    const provider = resolveProvider(opts);
    try {
      if (provider && typeof provider.logout === "function") await provider.logout({ provider: "google" });
      else if (provider && typeof provider.signOut === "function") await provider.signOut();
    } catch (e) {}
    await saveToken(null);
    safeLSSet(META_KEY, { connected: false, email: "", lastBackupAt: null });
    return { connected: false };
  }

  async function findBackupFileId(accessToken, fetchFn) {
    const q = encodeURIComponent(`name='${BACKUP_FILENAME}' and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)&pageSize=1`;
    const res = await fetchFn(url, {
      headers: { Authorization: "Bearer " + accessToken }
    });
    if (!res.ok) throw new Error("Drive dosya sorgusu başarısız (HTTP " + res.status + ").");
    const j = await res.json();
    return (j && Array.isArray(j.files) && j.files[0] && j.files[0].id) || null;
  }

  async function backupToDrive(rawJsonStr, opts) {
    const tok = (opts && opts.accessToken) || ((await loadToken()) || {}).accessToken;
    if (!tok) throw new Error("Önce Google Drive ile bağlanın.");
    const fetchFn = (opts && opts.fetchFn) || global.fetch;
    if (typeof fetchFn !== "function") throw new Error("Ağ istemcisi bulunamadı.");

    let payload = rawJsonStr;
    if (opts && opts.encrypt && global.PortfoyGuard && global.PortfoyGuard.backup) {
      payload = await global.PortfoyGuard.backup.encode(rawJsonStr, {
        encrypt: true,
        encryptText: opts.encryptText
      });
    }

    const existingId = await findBackupFileId(tok, fetchFn);
    const boundary = "portfoy_drv_" + Date.now();
    const metadata = existingId
      ? { name: BACKUP_FILENAME }
      : { name: BACKUP_FILENAME, parents: ["appDataFolder"] };
    const multipartBody = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify(metadata),
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      payload,
      `--${boundary}--`
    ].join("\r\n");

    const uploadUrl = existingId
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=multipart`
      : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart";

    const upRes = await fetchFn(uploadUrl, {
      method: existingId ? "PATCH" : "POST",
      headers: {
        Authorization: "Bearer " + tok,
        "Content-Type": `multipart/related; boundary=${boundary}`
      },
      body: multipartBody
    });
    if (!upRes.ok) throw new Error("Drive yedekleme başarısız (HTTP " + upRes.status + ").");
    const out = await upRes.json();
    const nowIso = new Date().toISOString();
    safeLSSet(META_KEY, { ...getMeta(), connected: true, lastBackupAt: nowIso });
    return { ok: true, fileId: (out && out.id) || existingId, lastBackupAt: nowIso, encrypted: !!(opts && opts.encrypt) };
  }

  async function restoreFromDrive(opts) {
    const tok = (opts && opts.accessToken) || ((await loadToken()) || {}).accessToken;
    if (!tok) throw new Error("Önce Google Drive ile bağlanın.");
    const fetchFn = (opts && opts.fetchFn) || global.fetch;
    if (typeof fetchFn !== "function") throw new Error("Ağ istemcisi bulunamadı.");

    const fileId = await findBackupFileId(tok, fetchFn);
    if (!fileId) throw new Error("Google Drive'da kayıtlı yedek bulunamadı.");

    const dlUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
    const res = await fetchFn(dlUrl, {
      headers: { Authorization: "Bearer " + tok }
    });
    if (!res.ok) throw new Error("Drive yedeği indirilemedi (HTTP " + res.status + ").");
    const raw = await res.text();
    if (global.PortfoyGuard && global.PortfoyGuard.backup) {
      return await global.PortfoyGuard.backup.decode(raw, {
        decryptText: opts && opts.decryptText
      });
    }
    return raw;
  }

  function mountSettingsCard(hooks) {
    if (typeof document === "undefined") return;
    const anchor = document.getElementById("pfDriveMount");
    if (!anchor || anchor.dataset.pfMounted === "1") return;
    anchor.dataset.pfMounted = "1";

    const render = () => {
      const m = getMeta();
      const statusTxt = m.connected
        ? `Bağlı${m.email ? " (" + m.email + ")" : ""}${m.lastBackupAt ? " · Son yedek: " + new Date(m.lastBackupAt).toLocaleString("tr-TR") : ""}`
        : "Kapalı · Hiçbir bulut çağrısı yapılmaz";
      anchor.innerHTML = [
        `<div class="sl"><span>Google Drive (appDataFolder)</span><span class="ai-badge ${m.connected ? "on" : "off"}">${m.connected ? "Bağlı" : "Kapalı"}</span></div>`,
        `<div class="mut sm" id="pfDriveSt" style="margin-top:6px">${statusTxt}</div>`,
        `<div class="btns" style="margin-top:8px">`,
        !m.connected
          ? `<button type="button" class="s" id="pfDriveConnBtn">Google Drive ile Bağlan</button>`
          : `<button type="button" id="pfDriveBakBtn">Şimdi Yedekle</button><button type="button" class="s" id="pfDriveResBtn">Drive'dan Geri Yükle</button><button type="button" class="s" id="pfDriveDiscBtn">Bağlantıyı Kes</button>`,
        `</div>`
      ].join("");

      const notify = (t, bad) => {
        if (hooks && typeof hooks.msg === "function") hooks.msg(t, bad);
      };

      const connBtn = anchor.querySelector("#pfDriveConnBtn");
      if (connBtn) {
        connBtn.onclick = async () => {
          connBtn.disabled = true;
          try {
            await connect();
            render();
            notify("Google Drive bağlandı ✓");
          } catch (e) {
            notify((e && e.message) || "Google Drive bağlantısı başarısız.", 1);
          } finally {
            connBtn.disabled = false;
          }
        };
      }
      const bakBtn = anchor.querySelector("#pfDriveBakBtn");
      if (bakBtn) {
        bakBtn.onclick = async () => {
          bakBtn.disabled = true;
          try {
            const raw = hooks && typeof hooks.exportJson === "function" ? hooks.exportJson() : "{}";
            const encFn = hooks && typeof hooks.getEncryptFn === "function" ? hooks.getEncryptFn() : null;
            await backupToDrive(raw, { encrypt: !!encFn, encryptText: encFn });
            render();
            notify("Google Drive yedeği tamamlandı ✓");
          } catch (e) {
            notify((e && e.message) || "Drive yedekleme başarısız.", 1);
          } finally {
            bakBtn.disabled = false;
          }
        };
      }
      const resBtn = anchor.querySelector("#pfDriveResBtn");
      if (resBtn) {
        resBtn.onclick = async () => {
          resBtn.disabled = true;
          try {
            const decFn = hooks && typeof hooks.getDecryptFn === "function" ? hooks.getDecryptFn() : null;
            const txt = await restoreFromDrive({ decryptText: decFn });
            const confirmMsg =
              "Google Drive yedeği mevcut verilerin üzerine yazılacak. Devam etmeden önce yerel güvenlik yedeği alınacak. Onaylıyor musunuz?";
            const ask =
              (hooks && typeof hooks.confirm === "function" && hooks.confirm) ||
              (global.PortfoyGuard && global.PortfoyGuard.dialog && typeof global.PortfoyGuard.dialog.confirm === "function" && global.PortfoyGuard.dialog.confirm) ||
              (typeof global.confirm === "function" ? (m) => global.confirm(m) : () => true);
            const ok = await ask(confirmMsg);
            if (!ok) {
              notify("Geri yükleme iptal edildi.");
              return;
            }
            const currentRaw = hooks && typeof hooks.exportJson === "function" ? hooks.exportJson() : "{}";
            createPreRestoreSnapshot(currentRaw);
            if (hooks && typeof hooks.importJson === "function") await hooks.importJson(txt);
            notify("Google Drive yedeği geri yüklendi ✓");
          } catch (e) {
            notify((e && e.message) || "Drive geri yükleme başarısız.", 1);
          } finally {
            resBtn.disabled = false;
          }
        };
      }
      const discBtn = anchor.querySelector("#pfDriveDiscBtn");
      if (discBtn) {
        discBtn.onclick = async () => {
          await disconnect();
          render();
          notify("Google Drive bağlantısı kesildi.");
        };
      }
    };

    render();
  }

  global.PortfoyDrive = {
    DRIVE_SCOPE,
    BACKUP_FILENAME,
    TOKEN_KEY,
    META_KEY,
    getClientId,
    setClientId,
    getMeta,
    isConnected,
    createPreRestoreSnapshot,
    connect,
    disconnect,
    backupToDrive,
    restoreFromDrive,
    mountSettingsCard
  };
})(typeof window !== "undefined" ? window : globalThis);
