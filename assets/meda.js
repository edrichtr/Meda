import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.5.0/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.5.0/firebase-auth.js";
import {
    initializeFirestore,
    getFirestore,
    persistentLocalCache,
    persistentMultipleTabManager,
    collection,
    query,
    where,
    getDocs,
    doc,
    getDoc,
    setDoc,
    updateDoc,
    writeBatch,
    runTransaction,
    serverTimestamp,
    increment
} from "https://www.gstatic.com/firebasejs/10.5.0/firebase-firestore.js";

export const firebaseConfig = {
    apiKey: "AIzaSyAtZN8CGdH0M-OTs9Z2gGCsiA2AWJ0WRXg",
    authDomain: "meda-e0955.firebaseapp.com",
    projectId: "meda-e0955",
    storageBucket: "meda-e0955.firebasestorage.app",
    messagingSenderId: "446317572827",
    appId: "1:446317572827:web:bdad243a1e5ba1ceba12fe",
    measurementId: "G-8FVX96XD07"
};

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

// Khởi tạo Firestore với Persistent Multi-Tab Local Cache (IndexedDB) để đồng bộ 0ms giữa các tab POS/Bếp/Admin
function initFastFirestore(firebaseApp) {
    try {
        return initializeFirestore(firebaseApp, {
            localCache: persistentLocalCache({
                tabManager: persistentMultipleTabManager()
            })
        });
    } catch (_) {
        return getFirestore(firebaseApp);
    }
}

export const db = initFastFirestore(app);
export const auth = getAuth(app);

const DEFAULT_ADMIN_PASS = "meda2026";
const DEFAULT_KITCHEN_PASS = "bep2026";
const ADMIN_SESSION_KEY = "meda_admin_authenticated";
const ADMIN_HASH_KEY = "meda_admin_pass_hash";
const KITCHEN_SESSION_KEY = "meda_kitchen_authenticated";

// Băm SHA-256 cho mật khẩu
export async function sha256Pass(text, prefix = "meda_admin::") {
    const raw = String(prefix || "meda_admin::") + String(text || "").trim();
    try {
        if (window.crypto && crypto.subtle && crypto.subtle.digest) {
            const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
            return "sha256:" + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
        }
    } catch (_) {}
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    for (let i = 0; i < raw.length; i++) {
        h1 = Math.imul(h1 ^ raw.charCodeAt(i), 16777619) >>> 0;
        h2 = Math.imul(h2 + raw.charCodeAt(i) * (i + 7), 2654435761) >>> 0;
    }
    return "fb:" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

// ==================== TIỆN ÍCH NGÀY GIỜ & CHUẨN HÓA TIMESTAMP ĐƠN HÀNG ====================

function getVNDateParts(d = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat("en-GB", {
            timeZone: "Asia/Ho_Chi_Minh",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false
        }).formatToParts(d);
        const map = {};
        parts.forEach(p => { map[p.type] = p.value; });
        return {
            day: (map.day || "01").padStart(2, "0"),
            month: (map.month || "01").padStart(2, "0"),
            year: map.year || String(d.getFullYear()),
            hour: (map.hour === "24" ? "00" : (map.hour || "00")).padStart(2, "0"),
            minute: (map.minute || "00").padStart(2, "0"),
            second: (map.second || "00").padStart(2, "0")
        };
    } catch (_) {
        const vn = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" }));
        return {
            day: String(vn.getDate()).padStart(2, "0"),
            month: String(vn.getMonth() + 1).padStart(2, "0"),
            year: String(vn.getFullYear()),
            hour: String(vn.getHours()).padStart(2, "0"),
            minute: String(vn.getMinutes()).padStart(2, "0"),
            second: String(vn.getSeconds()).padStart(2, "0")
        };
    }
}

export function fmtDateVN(d = new Date()) {
    const p = getVNDateParts(d);
    return `${p.day}/${p.month}/${p.year}`;
}

export function fmtDateTimeVN(d = new Date()) {
    const p = getVNDateParts(d);
    return `${p.hour}:${p.minute}:${p.second} ${p.day}/${p.month}/${p.year}`;
}

function getVNCurrentHour() {
    return Number(getVNDateParts(new Date()).hour) || 0;
}

/**
 * Chuẩn hóa thời gian tạo đơn hàng sang mili-giây (epoch ms).
 */
export function getOrderTimeMs(order) {
    if (!order || typeof order !== "object") return 0;

    if (typeof order.createdAtMs === "number" && Number.isFinite(order.createdAtMs) && order.createdAtMs > 0) {
        return order.createdAtMs;
    }

    const ts = order.timestamp;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
        return ts > 1e11 ? ts : ts * 1000;
    }
    if (ts && typeof ts === "object") {
        if (typeof ts.toMillis === "function") {
            const ms = ts.toMillis();
            if (Number.isFinite(ms) && ms > 0) return ms;
        }
        const sec = typeof ts.seconds === "number" ? ts.seconds : (typeof ts._seconds === "number" ? ts._seconds : null);
        if (sec !== null && Number.isFinite(sec)) {
            const nano = Number(ts.nanoseconds || ts._nanoseconds || 0);
            return sec * 1000 + Math.floor(nano / 1e6);
        }
    }

    if (order.createdAt && typeof order.createdAt === "string") {
        const s = order.createdAt.trim();
        const dateMatch = s.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
        if (dateMatch) {
            const day = parseInt(dateMatch[1], 10);
            const month = parseInt(dateMatch[2], 10);
            const year = parseInt(dateMatch[3], 10);
            const timeMatch = s.match(/(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
            const hr = timeMatch ? parseInt(timeMatch[1], 10) : 0;
            const min = timeMatch ? parseInt(timeMatch[2], 10) : 0;
            const sec = (timeMatch && timeMatch[3]) ? parseInt(timeMatch[3], 10) : 0;
            const parsed = new Date(year, month - 1, day, hr, min, sec).getTime();
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
        const fallback = Date.parse(s);
        if (Number.isFinite(fallback) && fallback > 0) return fallback;
    }

    const rawId = String(order.id || order.orderId || "");
    const idMatch = rawId.match(/ord_(\d{10,15})/);
    if (idMatch) {
        const idNum = parseInt(idMatch[1], 10);
        if (Number.isFinite(idNum) && idNum > 0) return idNum > 1e11 ? idNum : idNum * 1000;
    }

    return 0;
}

/**
 * Trích xuất chuỗi ngày chuẩn "DD/MM/YYYY" (có số 0 ở đầu) cho mọi đơn hàng.
 */
export function getOrderDateKeyVN(order) {
    if (!order || typeof order !== "object") return "";
    if (typeof order.dateKey === "string" && /^\d{2}\/\d{2}\/\d{4}$/.test(order.dateKey)) {
        return order.dateKey;
    }
    if (order.createdAt && typeof order.createdAt === "string") {
        const m = order.createdAt.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
        if (m) {
            const d = m[1].padStart(2, "0");
            const mo = m[2].padStart(2, "0");
            const y = m[3];
            return `${d}/${mo}/${y}`;
        }
    }
    const ms = getOrderTimeMs(order);
    if (ms > 0) {
        return fmtDateVN(new Date(ms));
    }
    return "";
}

// ==================== XÁC THỰC & PHIÊN QUẢN TRỊ (CÓ CACHE PROMISE) ====================

let authReadyPromise = null;

export async function ready() {
    if (auth.currentUser) return auth.currentUser;
    if (!authReadyPromise) {
        authReadyPromise = signInAnonymously(auth)
            .then(cred => cred.user)
            .catch(() => ({ uid: "anon-spark-user" }))
            .finally(() => { authReadyPromise = null; });
    }
    return (await authReadyPromise) || auth.currentUser || { uid: "anon-spark-user" };
}

export function isAdminSession() {
    return sessionStorage.getItem(ADMIN_SESSION_KEY) === "true";
}

export async function readyAdmin() {
    await ready();
    if (!isAdminSession()) {
        throw new Error("Vui lòng đăng nhập quản trị.");
    }
    return { uid: "admin", role: "admin", admin: true };
}

export async function readyKitchen() {
    await ready();
    const isAdmin = isAdminSession();
    const isKitchen = sessionStorage.getItem(KITCHEN_SESSION_KEY) === "true";
    if (!isAdmin && !isKitchen) {
        throw new Error("Vui lòng đăng nhập quầy bếp.");
    }
    return {
        uid: isAdmin ? "admin" : "kitchen",
        role: isAdmin ? "admin" : "kitchen",
        admin: isAdmin,
        kitchen: true
    };
}

export async function loginAdmin(password) {
    const pass = String(password || "").trim();
    if (!pass) throw new Error("Vui lòng nhập mật khẩu!");
    await ready();

    const inputHash = await sha256Pass(pass);
    const adminRef = doc(db, "config", "admin");
    const snap = await getDoc(adminRef).catch(() => null);

    if (snap && snap.exists() && snap.data().passHash) {
        const savedHash = snap.data().passHash;
        const savedPlain = snap.data().password;
        if (inputHash !== savedHash && pass !== savedPlain) {
            throw new Error("Sai mật khẩu! Vui lòng kiểm tra lại.");
        }
    } else {
        if (pass !== DEFAULT_ADMIN_PASS && pass !== "admin123" && pass !== "123456") {
            throw new Error(`Sai mật khẩu! (Mật khẩu mặc định lần đầu là: ${DEFAULT_ADMIN_PASS})`);
        }
        await setDoc(adminRef, {
            passHash: inputHash,
            recoveryCode: "meda2026",
            updatedAt: Date.now()
        }, { merge: true }).catch(() => {});
    }

    sessionStorage.setItem(ADMIN_SESSION_KEY, "true");
    sessionStorage.setItem(ADMIN_HASH_KEY, inputHash);
    return { uid: "admin", role: "admin", admin: true };
}

export async function loginKitchen(password) {
    const pass = String(password || "").trim();
    if (!pass) throw new Error("Vui lòng nhập mật khẩu quầy bếp!");
    await ready();

    const inputHash = await sha256Pass(pass, "meda_kitchen::");
    const kitchenRef = doc(db, "config", "kitchen");
    const snap = await getDoc(kitchenRef).catch(() => null);

    if (snap && snap.exists() && snap.data().passHash) {
        const savedHash = snap.data().passHash;
        const savedPlain = snap.data().password;
        if (inputHash !== savedHash && pass !== savedPlain) {
            throw new Error("Sai mật khẩu quầy bếp! Vui lòng kiểm tra lại.");
        }
    } else {
        if (pass !== DEFAULT_KITCHEN_PASS) {
            throw new Error(`Sai mật khẩu quầy bếp! (Mật khẩu mặc định là: ${DEFAULT_KITCHEN_PASS})`);
        }
        await setDoc(kitchenRef, {
            passHash: inputHash,
            updatedAt: Date.now()
        }, { merge: true }).catch(() => {});
    }

    // Luồng Quầy Bếp tuyệt đối không cấp quyền Admin
    sessionStorage.removeItem(ADMIN_SESSION_KEY);
    sessionStorage.removeItem(ADMIN_HASH_KEY);
    sessionStorage.removeItem("meda_zalo_unlocked");
    sessionStorage.setItem(KITCHEN_SESSION_KEY, "true");
    return { uid: "kitchen", role: "kitchen", admin: false, kitchen: true };
}

export function logoutAdmin() {
    sessionStorage.removeItem(ADMIN_SESSION_KEY);
    sessionStorage.removeItem(ADMIN_HASH_KEY);
    sessionStorage.removeItem(KITCHEN_SESSION_KEY);
    sessionStorage.removeItem("meda_zalo_unlocked");
    window.location.reload();
}

export function logoutKitchen() {
    sessionStorage.removeItem(KITCHEN_SESSION_KEY);
    sessionStorage.removeItem(ADMIN_SESSION_KEY);
    sessionStorage.removeItem(ADMIN_HASH_KEY);
    sessionStorage.removeItem("meda_zalo_unlocked");
    window.location.reload();
}

export async function changeAdminPassword(oldPass, newPass) {
    await loginAdmin(oldPass);
    const newHash = await sha256Pass(newPass);
    await setDoc(doc(db, "config", "admin"), {
        passHash: newHash,
        updatedAt: Date.now()
    }, { merge: true });
    sessionStorage.setItem(ADMIN_HASH_KEY, newHash);
    return { ok: true };
}

export async function changeKitchenPassword(newPass) {
    await readyAdmin();
    const clean = String(newPass || "").trim();
    if (clean.length < 6) {
        throw new Error("Mật khẩu quầy bếp mới phải có ít nhất 6 ký tự!");
    }
    const newHash = await sha256Pass(clean, "meda_kitchen::");
    await setDoc(doc(db, "config", "kitchen"), {
        passHash: newHash,
        updatedAt: Date.now()
    }, { merge: true });
    return { ok: true };
}

// ==================== HỆ THỐNG ZALO TRỰC TIẾP & ĐỒNG BỘ 24/7 ====================

let cachedZaloSettings = null;
let cachedZaloSettingsAt = 0;
const ZALO_CACHE_TTL_MS = 20000;

async function loadFullZaloSettings(forceRefresh = false) {
    if (!forceRefresh && cachedZaloSettings && (Date.now() - cachedZaloSettingsAt < ZALO_CACHE_TTL_MS)) {
        return cachedZaloSettings;
    }
    const [zaloSnap, tokenSnap] = await Promise.all([
        getDoc(doc(db, "config", "zalo")).catch(() => null),
        getDoc(doc(db, "config", "zaloToken")).catch(() => null)
    ]);
    const cfg = (zaloSnap && zaloSnap.exists()) ? zaloSnap.data() : {};
    const tokData = (tokenSnap && tokenSnap.exists()) ? tokenSnap.data() : {};
    const botToken = tokData.botToken || tokData.token || cfg.botToken || "";
    cachedZaloSettings = {
        mode: cfg.mode || "zalo_bot",
        botToken,
        botTokenSet: Boolean(botToken),
        botChatId: cfg.botChatId || "",
        webhookUrl: cfg.webhookUrl || "",
        oaAccessToken: cfg.oaAccessToken || "",
        oaTokenSet: Boolean(cfg.oaAccessToken),
        oaRecipientId: cfg.oaRecipientId || "",
        corsProxy: cfg.corsProxy || "",
        phone: cfg.phone || "",
        enableAuto: cfg.enableAuto !== false,
        notifyLowStock: cfg.notifyLowStock !== false,
        notifyOutProduct: cfg.notifyOutProduct !== false,
        notifyOrderDaily: cfg.notifyOrderDaily !== false,
        autoDailySummary: cfg.autoDailySummary !== false,
        summaryHour: cfg.summaryHour ?? 21,
        lastDailySummaryDate: cfg.lastDailySummaryDate || "",
        lastDailySummaryAt: cfg.lastDailySummaryAt || 0,
        lastOrderMessage: cfg.lastOrderMessage || "",
        lastOrderSentAt: cfg.lastOrderSentAt || 0,
        zaloCodeHash: cfg.zaloCodeHash || ""
    };
    cachedZaloSettingsAt = Date.now();
    return cachedZaloSettings;
}

/**
 * Gửi tin nhắn tới Zalo với cờ `keepalive: true` để trình duyệt cam kết hoàn tất gói tin
 * ngay cả khi trang Checkout chuyển hướng về trang chủ tức thì.
 */
export async function sendMessageToZalo(text, type = "notification", extraData = {}) {
    const cfg = await loadFullZaloSettings();
    const mode = cfg.mode || "zalo_bot";
    const safeText = String(text || "").slice(0, 3900);

    if (mode === "zalo_bot") {
        if (!cfg.botToken || !cfg.botChatId) {
            return { ok: false, reason: "Chưa cấu hình Zalo Bot Token hoặc Chat ID!", message: safeText };
        }
        const targetUrl = `https://bot-api.zapps.me/bot${cfg.botToken}/sendMessage`;
        const formBody = new URLSearchParams();
        formBody.append("chat_id", cfg.botChatId);
        formBody.append("text", safeText);

        const requests = [];

        // 1. Gửi qua Proxy / Google Apps Script nếu có cấu hình
        if (cfg.corsProxy) {
            requests.push(
                fetch(cfg.corsProxy, {
                    method: "POST",
                    mode: "no-cors",
                    keepalive: true,
                    headers: { "Content-Type": "text/plain;charset=utf-8" },
                    body: JSON.stringify({
                        action: "sendZalo",
                        botToken: cfg.botToken,
                        chatId: cfg.botChatId,
                        text: safeText,
                        type,
                        data: extraData
                    })
                }).catch(() => null)
            );
        }

        // 2. Gửi trực tiếp tới Zalo Bot API với keepalive: true
        requests.push(
            fetch(targetUrl, {
                method: "POST",
                mode: "no-cors",
                keepalive: true,
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: formBody.toString()
            }).catch(() => null)
        );

        await Promise.allSettled(requests);
        return { ok: true, message: safeText, text: safeText };
    }

    if (mode === "webhook") {
        if (!cfg.webhookUrl) {
            return { ok: false, reason: "Chưa nhập Webhook URL!", message: safeText };
        }
        await fetch(cfg.webhookUrl, {
            method: "POST",
            mode: "no-cors",
            keepalive: true,
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                shop: "Mê Đá",
                type,
                timestamp: fmtDateTimeVN(),
                message: safeText,
                text: safeText,
                content: safeText,
                data: extraData
            })
        }).catch(() => null);
        return { ok: true, message: safeText, text: safeText };
    }

    if (mode === "zalo_oa") {
        if (!cfg.oaAccessToken || !cfg.oaRecipientId) {
            return { ok: false, reason: "Chưa nhập Zalo OA Access Token hoặc User ID!", message: safeText };
        }
        const oaEndpoint = cfg.corsProxy || "https://openapi.zalo.me/v3.0/oa/message/cs";
        await fetch(oaEndpoint, {
            method: "POST",
            keepalive: true,
            headers: {
                "Content-Type": "application/json",
                "access_token": cfg.oaAccessToken
            },
            body: JSON.stringify({
                recipient: { user_id: cfg.oaRecipientId },
                message: { text: safeText }
            })
        }).catch(() => null);
        return { ok: true, message: safeText, text: safeText };
    }

    return { ok: false, reason: "Phương thức Zalo không hợp lệ.", message: safeText };
}

export function escapeHtml(value) {
    if (value == null) return "";
    return String(value).replace(/[&<>"']/g, function(ch) {
        switch (ch) {
            case "&": return "&amp;";
            case "<": return "&lt;";
            case ">": return "&gt;";
            case '"': return "&quot;";
            case "'": return "&#39;";
            default: return ch;
        }
    });
}

export function normalizePhoneVN(phone) {
    let cleaned = String(phone || "").replace(/[\s.\-()]/g, "");
    if (cleaned.startsWith("+84")) cleaned = "0" + cleaned.slice(3);
    else if (cleaned.startsWith("84") && cleaned.length >= 10) cleaned = "0" + cleaned.slice(2);
    return cleaned;
}

export function isValidPhoneVN(phone) {
    const p = normalizePhoneVN(phone);
    return /^0[0-9]{8,10}$/.test(p);
}

export function formatPaymentMethodLabel(paymentMethod, orderMode) {
    if (paymentMethod === "cod") return "Thanh toán khi nhận hàng (COD)";
    if (paymentMethod === "prepaid") return "Thanh toán trước (Chuyển khoản / QR)";
    if (orderMode === "ship") return "Thanh toán trước (Chuyển khoản / QR)";
    return "Chuyển khoản / QR tại quán";
}

export function calcMaxCups(product, inventory) {
    if (!product || !Array.isArray(product.recipe) || product.recipe.length === 0) return 999;
    const validRecipe = product.recipe.filter(ri => ri && ri.ingId && Number(ri.amount) > 0);
    if (validRecipe.length === 0) return 999;
    let maxCups = Infinity;
    for (const ri of validRecipe) {
        const inv = Array.isArray(inventory) ? inventory.find(i => i.id === ri.ingId) : null;
        const have = inv ? Number(inv.quantity) : 0;
        const need = Number(ri.amount);
        if (!inv || !Number.isFinite(have) || have < need) return 0;
        maxCups = Math.min(maxCups, Math.floor(have / need));
    }
    return maxCups === Infinity ? 0 : maxCups;
}

export function buildRemainingInventory(inventory, cart = [], excludeProductId = null) {
    const cloned = (Array.isArray(inventory) ? inventory : []).map(i => ({
        ...i,
        quantity: Number(i.quantity) || 0
    }));
    const invMap = new Map(cloned.map(i => [i.id, i]));
    (Array.isArray(cart) ? cart : []).forEach(item => {
        if (!item || (excludeProductId && item.id === excludeProductId)) return;
        const qty = Math.max(0, Number(item.quantity) || 0);
        if (!qty || !Array.isArray(item.recipe)) return;
        item.recipe.forEach(ri => {
            if (!ri || !ri.ingId || Number(ri.amount) <= 0) return;
            const inv = invMap.get(ri.ingId);
            if (inv) {
                inv.quantity = Math.max(0, inv.quantity - Number(ri.amount) * qty);
            }
        });
    });
    return cloned;
}

export function getAvailableToAdd(product, inventory, cart = []) {
    if (!product) return 0;
    const cartQty = (Array.isArray(cart) ? cart : [])
        .filter(i => i && i.id === product.id)
        .reduce((sum, i) => sum + Math.max(0, Number(i.quantity) || 0), 0);
    const validRecipe = Array.isArray(product.recipe)
        ? product.recipe.filter(ri => ri && ri.ingId && Number(ri.amount) > 0)
        : [];
    if (validRecipe.length === 0) {
        return Math.max(0, 99 - cartQty);
    }
    const remainingInv = buildRemainingInventory(inventory, cart);
    const morePossible = calcMaxCups(product, remainingInv);
    return Math.max(0, Math.min(99 - cartQty, morePossible));
}

export function getMaxAllowedInCart(product, inventory, cart = []) {
    if (!product) return 0;
    const validRecipe = Array.isArray(product.recipe)
        ? product.recipe.filter(ri => ri && ri.ingId && Number(ri.amount) > 0)
        : [];
    if (validRecipe.length === 0) return 99;
    const invWithoutThis = buildRemainingInventory(inventory, cart, product.id);
    return Math.max(0, Math.min(99, calcMaxCups(product, invWithoutThis)));
}

export function validateCartStock(cart = [], inventory = []) {
    const items = Array.isArray(cart) ? cart : [];
    const invList = Array.isArray(inventory) ? inventory : [];
    const invMap = new Map(invList.map(i => [i.id, i]));
    const neededMap = new Map();

    items.forEach(item => {
        if (!item) return;
        const qty = Math.max(0, Number(item.quantity) || 0);
        if (!qty || !Array.isArray(item.recipe)) return;
        item.recipe.forEach(ri => {
            if (!ri || !ri.ingId || Number(ri.amount) <= 0) return;
            neededMap.set(ri.ingId, (neededMap.get(ri.ingId) || 0) + Number(ri.amount) * qty);
        });
    });

    const shortages = [];
    neededMap.forEach((needed, ingId) => {
        const inv = invMap.get(ingId);
        const available = inv ? (Number(inv.quantity) || 0) : 0;
        if (!inv || available < needed) {
            shortages.push({
                ingId,
                ingName: (inv && inv.name) ? inv.name : ingId,
                unit: (inv && inv.unit) ? inv.unit : "",
                needed,
                available
            });
        }
    });

    const qtyByProd = new Map();
    items.forEach(item => {
        if (!item || !item.id) return;
        qtyByProd.set(item.id, (qtyByProd.get(item.id) || 0) + Math.max(0, Number(item.quantity) || 0));
    });
    const overLimitProductIds = [];
    const seenOver = new Set();
    items.forEach(item => {
        if (!item || !item.id || seenOver.has(item.id)) return;
        const totalQty = qtyByProd.get(item.id) || 0;
        const maxAllowed = getMaxAllowedInCart(item, invList, items);
        if (totalQty > maxAllowed) {
            overLimitProductIds.push(item.id);
            seenOver.add(item.id);
        }
    });

    return {
        ok: shortages.length === 0 && overLimitProductIds.length === 0,
        shortages,
        overLimitProductIds
    };
}

export function parseEventFallbackVoucher(eventCfg, code) {
    if (!eventCfg || !code) return null;
    const isEventEnabled = Boolean(eventCfg.isActive || eventCfg.sectionActive || eventCfg.popupActive);
    const evCode = String(eventCfg.promoCode || "").trim().toUpperCase();
    if (!isEventEnabled || !evCode || evCode !== code) return null;

    let type = eventCfg.promoDiscountType === "fixed" ? "fixed" : (eventCfg.promoDiscountType === "percent" ? "percent" : "");
    let value = Number(eventCfg.promoDiscountValue) || 0;

    if (!type || value <= 0) {
        const hint = `${eventCfg.offerHighlight || ""} ${eventCfg.desc || ""} ${evCode}`;
        const pctMatch = hint.match(/(\d{1,2})\s*%/);
        const kMatch = hint.match(/(\d+)\s*[kK]\b/);
        if (pctMatch) {
            type = "percent";
            value = Number(pctMatch[1]);
        } else if (kMatch) {
            type = "fixed";
            value = Number(kMatch[1]) * 1000;
        } else {
            type = "fixed";
            value = 0;
        }
    }

    return {
        code: evCode,
        type,
        value,
        maxDiscount: Number(eventCfg.promoMaxDiscount) || 0,
        minOrder: Number(eventCfg.promoMinOrder) || 0,
        usageLimit: 0,
        usedCount: 0,
        expiresAt: eventCfg.countdownEnd || "",
        active: true,
        description: eventCfg.offerHighlight || eventCfg.title || `Ưu đãi sự kiện ${evCode}`,
        isEventTag: value <= 0
    };
}

export function evaluateVoucher(voucher, subtotal, nowMs = Date.now()) {
    const cleanSub = Math.max(0, Number(subtotal) || 0);
    if (!voucher || !voucher.code) {
        return { valid: false, code: "", discount: 0, finalTotal: cleanSub, reason: "Mã voucher không tồn tại." };
    }
    const code = String(voucher.code).trim().toUpperCase();
    if (voucher.active === false) {
        return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: "Mã voucher này đã tạm ngưng áp dụng." };
    }
    if (voucher.expiresAt) {
        const expStr = String(voucher.expiresAt).trim();
        let expMs = NaN;
        if (/^\d{4}-\d{2}-\d{2}$/.test(expStr)) {
            expMs = new Date(`${expStr}T23:59:59+07:00`).getTime();
        } else {
            expMs = new Date(expStr).getTime();
        }
        if (Number.isFinite(expMs) && nowMs > expMs) {
            return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: "Mã voucher đã hết hạn sử dụng." };
        }
    }
    const usageLimit = Number(voucher.usageLimit) || 0;
    const usedCount = Number(voucher.usedCount) || 0;
    if (usageLimit > 0 && usedCount >= usageLimit) {
        return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: "Mã voucher đã hết lượt sử dụng." };
    }
    const minOrder = Number(voucher.minOrder) || 0;
    if (minOrder > 0 && cleanSub < minOrder) {
        return {
            valid: false,
            code,
            discount: 0,
            finalTotal: cleanSub,
            reason: `Đơn tối thiểu ${minOrder.toLocaleString("vi-VN")}đ mới dùng được mã này.`
        };
    }

    const type = voucher.type === "percent" ? "percent" : "fixed";
    const value = Math.max(0, Number(voucher.value) || 0);
    let discount = 0;
    if (type === "percent") {
        discount = Math.floor(cleanSub * Math.min(100, value) / 100);
        const maxDiscount = Number(voucher.maxDiscount) || 0;
        if (maxDiscount > 0) discount = Math.min(discount, maxDiscount);
    } else {
        discount = Math.floor(value);
    }
    discount = Math.min(cleanSub, Math.max(0, discount));

    return {
        valid: true,
        code,
        type,
        value,
        discount,
        finalTotal: Math.max(0, cleanSub - discount),
        description: voucher.description || "",
        isEventTag: Boolean(voucher.isEventTag) || discount === 0,
        reason: ""
    };
}

export async function lookupAndEvaluateVoucher(rawCode, subtotal) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!code) {
        return { valid: false, code: "", discount: 0, finalTotal: Math.max(0, Number(subtotal) || 0), reason: "Vui lòng nhập mã voucher.", voucherDocExists: false };
    }
    const vSnap = await getDoc(doc(db, "vouchers", code)).catch(() => null);
    if (vSnap && vSnap.exists()) {
        const res = evaluateVoucher({ ...vSnap.data(), code: vSnap.id }, subtotal);
        return { ...res, voucherDocExists: true };
    }
    const evSnap = await getDoc(doc(db, "config", "event")).catch(() => null);
    if (evSnap && evSnap.exists()) {
        const fallback = parseEventFallbackVoucher(evSnap.data(), code);
        if (fallback) {
            const res = evaluateVoucher(fallback, subtotal);
            return { ...res, voucherDocExists: false };
        }
    }
    return {
        valid: false,
        code,
        discount: 0,
        finalTotal: Math.max(0, Number(subtotal) || 0),
        reason: `Mã "${code}" không tồn tại hoặc chưa được kích hoạt.`,
        voucherDocExists: false
    };
}

async function generateStockAlertMessage() {
    const [invSnap, prodSnap] = await Promise.all([
        getDocs(collection(db, "inventory")),
        getDocs(collection(db, "products"))
    ]);
    const inventory = invSnap.docs.map(d => ({ ...d.data(), id: d.data().id || d.id }));
    const products = prodSnap.docs.map(d => ({ ...d.data(), id: d.id }));

    const outIngs = inventory.filter(i => Number(i.quantity) <= 0).map(i => `• ❌ ${i.name}: HẾT SẠCH (0 ${i.unit})`);
    const lowIngs = inventory.filter(i => Number(i.quantity) > 0 && Number(i.quantity) <= 50).map(i => `• ⚠️ ${i.name}: Sắp hết (còn ${i.quantity} ${i.unit})`);
    const outProds = products.filter(p => calcMaxCups(p, inventory) === 0).map(p => `• 🚫 ${p.name}: HẾT MÓN (không đủ nguyên liệu)`);

    const hasAlert = outIngs.length > 0 || lowIngs.length > 0 || outProds.length > 0;
    const msg = [
        `⚠️ [MÊ ĐÁ] CẢNH BÁO KHO NGUYÊN LIỆU & MÓN (${fmtDateVN()})`,
        `🕒 Lúc: ${new Date().toLocaleTimeString("vi-VN")}`,
        `========================`,
        ...(hasAlert
            ? [
                ...(outIngs.length ? ["🔴 NGUYÊN LIỆU ĐÃ HẾT:", ...outIngs] : []),
                ...(lowIngs.length ? ["🟡 NGUYÊN LIỆU SẮP HẾT:", ...lowIngs] : []),
                ...(outProds.length ? ["🚫 MÓN TẠM HẾT TRÊN MENU:", ...outProds] : [])
              ]
            : ["✅ Toàn bộ nguyên liệu và các món trong thực đơn đều còn đầy đủ!"])
    ].join("\n");

    return { msg, hasAlert, outIngs, lowIngs, outProds };
}

/**
 * Truy vấn nhanh đơn hàng trong ngày bằng chỉ mục `dateKey == targetDateStr`,
 * chỉ quét toàn bộ nếu có dữ liệu lịch sử cũ trước khi gắn `dateKey`.
 */
async function fetchOrdersForDateVN(targetDateStr) {
    try {
        const indexedQ = query(collection(db, "orders"), where("dateKey", "==", targetDateStr));
        const indexedSnap = await getDocs(indexedQ);
        if (!indexedSnap.empty) {
            return indexedSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        }
    } catch (_) {}

    const ordersSnap = await getDocs(collection(db, "orders"));
    return ordersSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(o => getOrderDateKeyVN(o) === targetDateStr || (o.createdAt && String(o.createdAt).includes(targetDateStr)));
}

async function generateDailyReportMessage(targetDateStr = fmtDateVN()) {
    const [finSnap, invSnap, prodSnap, dayOrders] = await Promise.all([
        getDoc(doc(db, "config", "finance")),
        getDocs(collection(db, "inventory")),
        getDocs(collection(db, "products")),
        fetchOrdersForDateVN(targetDateStr)
    ]);

    const fin = finSnap.exists() ? finSnap.data() : { fixedCosts: 0, ingredientCosts: 0, totalRevenue: 0 };
    const inventory = invSnap.docs.map(d => ({ ...d.data(), id: d.data().id || d.id }));
    const products = prodSnap.docs.map(d => ({ ...d.data(), id: d.id }));

    let dailyRevenue = 0;
    let dailyCups = 0;
    const soldMap = {};

    dayOrders.forEach(o => {
        dailyRevenue += Number(o.total || 0);
        if (Array.isArray(o.items)) {
            o.items.forEach(it => {
                const key = it.id || it.name;
                if (!soldMap[key]) soldMap[key] = { name: it.name, qty: 0, rev: 0 };
                soldMap[key].qty += Number(it.quantity || 0);
                soldMap[key].rev += Number(it.price || 0) * Number(it.quantity || 0);
                dailyCups += Number(it.quantity || 0);
            });
        }
    });

    const soldArr = Object.values(soldMap).sort((a, b) => b.qty - a.qty);
    const soldLines = soldArr.length
        ? soldArr.map((s, idx) => `${idx + 1}. ${s.name}: ${s.qty} ly (${s.rev.toLocaleString("vi-VN")}đ)`).join("\n")
        : "• Chưa có món nào bán ra trong ngày.";

    const totalCosts = Number(fin.fixedCosts || 0) + Number(fin.ingredientCosts || 0);
    const totalProfit = Number(fin.totalRevenue || 0) - totalCosts;

    const outIngs = inventory.filter(i => Number(i.quantity) <= 0).map(i => `• ❌ ${i.name} (0 ${i.unit})`);
    const lowIngs = inventory.filter(i => Number(i.quantity) > 0 && Number(i.quantity) <= 50).map(i => `• ⚠️ ${i.name} (còn ${i.quantity} ${i.unit})`);
    const outProds = products.filter(p => calcMaxCups(p, inventory) === 0).map(p => `• 🚫 ${p.name} (Hết món)`);

    const msg = [
        `📊 [MÊ ĐÁ] BÁO CÁO TỔNG KẾT NGÀY ${targetDateStr}`,
        `🕒 Xuất lúc: ${new Date().toLocaleTimeString("vi-VN")}`,
        `========================`,
        `💰 1. DOANH THU HÔM NAY (${targetDateStr}):`,
        `• Tổng số đơn: ${dayOrders.length} đơn (${dailyCups} ly)`,
        `• Doanh thu trong ngày: ${dailyRevenue.toLocaleString("vi-VN")} VNĐ`,
        `------------------------`,
        `📈 LŨY KẾ THÁNG HIỆN TẠI:`,
        `• Tổng thu lũy kế: ${Number(fin.totalRevenue || 0).toLocaleString("vi-VN")} VNĐ`,
        `• Tổng chi phí: ${totalCosts.toLocaleString("vi-VN")} VNĐ`,
        `• Lãi ròng ước tính: ${totalProfit.toLocaleString("vi-VN")} VNĐ`,
        `========================`,
        `🧋 2. CHI TIẾT CÁC MÓN BÁN TRONG NGÀY:`,
        soldLines,
        `========================`,
        `📦 3. TÌNH TRẠNG KHO & THỰC ĐƠN:`,
        ...(outIngs.length || lowIngs.length || outProds.length
            ? [...outIngs, ...lowIngs, ...outProds]
            : ["✅ Nguyên liệu và các món đều còn đủ."])
    ].join("\n");

    return { msg, dailyRevenue, dailyCups, orderCount: dayOrders.length };
}

/**
 * Tạo nội dung tin nhắn Zalo chuẩn cho đơn hàng mới đến (0ms, không cần đọc lại toàn bộ database).
 */
export function formatIncomingOrderZaloMessage(orderData, dailyStats = null, stockAlerts = []) {
    const items = Array.isArray(orderData.items) ? orderData.items : [];
    const totalOrderCups = items.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
    const itemLines = items.length
        ? items.map((i, idx) => `  ${idx + 1}. ${i.name} x${i.quantity} — ${(Number(i.price || 0) * Number(i.quantity || 0)).toLocaleString("vi-VN")}đ`).join("\n")
        : "  • (Không rõ món)";

    const todayStr = orderData.dateKey || getOrderDateKeyVN(orderData) || fmtDateVN();
    const isShip = orderData.orderMode === "ship" || orderData.orderType === "Giao hàng (Ship)";
    const titlePrefix = isShip ? "🛵 [MÊ ĐÁ] ĐƠN SHIP MỚI" : "🛎️ [MÊ ĐÁ] ĐƠN HÀNG MỚI";
    const lines = [
        `${titlePrefix} #${String(orderData.queueNumber || 1).padStart(2, "0")}`,
        `🧾 Mã đơn: #${orderData.orderId || orderData.id}`,
        `🕒 Thời gian: ${orderData.createdAt || fmtDateTimeVN()}`,
        `👤 Khách hàng: ${orderData.customerName || "Khách hàng"}`,
        `🏷️ Hình thức: ${orderData.orderType || (isShip ? "Giao hàng (Ship)" : "Tại chỗ")}`
    ];

    if (isShip) {
        lines.push(`📞 SĐT: ${orderData.customerPhone || "Chưa có"}`);
        lines.push(`📍 Địa chỉ: ${orderData.customerAddress || "Chưa có"}`);
        if (orderData.customerNote) {
            lines.push(`📝 Ghi chú: ${orderData.customerNote}`);
        }
        lines.push(`💳 Thanh toán: ${formatPaymentMethodLabel(orderData.paymentMethod, orderData.orderMode)}`);
    }

    lines.push(
        `------------------------`,
        `🧋 CHI TIẾT MÓN ĐẶT (${totalOrderCups} ly):`,
        itemLines
    );

    if (orderData.voucherCode) {
        const sub = Number(orderData.subtotal != null ? orderData.subtotal : orderData.total) || 0;
        const disc = Number(orderData.discountAmount) || 0;
        lines.push(`💵 Tạm tính: ${sub.toLocaleString("vi-VN")} VNĐ`);
        lines.push(`🎟️ Voucher (${orderData.voucherCode}): -${disc.toLocaleString("vi-VN")} VNĐ`);
    }

    const totalLabel = orderData.paymentMethod === "cod" ? "💰 THU HỘ (COD)" : "💰 TỔNG THANH TOÁN";
    lines.push(
        `${totalLabel}: ${Number(orderData.total || 0).toLocaleString("vi-VN")} VNĐ`,
        `📌 Trạng thái: ${orderData.status || "Chờ pha chế"}`
    );

    if (dailyStats && Number.isFinite(dailyStats.dailyRevenue)) {
        lines.push(
            `========================`,
            `📈 LŨY KẾ HÔM NAY (${todayStr}):`,
            `• Tổng số đơn: ${dailyStats.dailyOrders || 1} đơn (${dailyStats.dailyCups || totalOrderCups} ly)`,
            `• Doanh thu ngày: ${Number(dailyStats.dailyRevenue || 0).toLocaleString("vi-VN")} VNĐ`
        );
    }

    if (Array.isArray(stockAlerts) && stockAlerts.length > 0) {
        lines.push(
            `========================`,
            `⚠️ CẢNH BÁO KHO NGUYÊN LIỆU / MÓN:`,
            ...stockAlerts
        );
    }

    return lines.join("\n");
}

/**
 * Kịch bản đẩy thông báo Zalo tự động cho đơn hàng mới đến:
 * - Khởi chạy tức thì với dữ liệu đã có sẵn trong bộ nhớ từ giao dịch đặt đơn (0 lượt đọc dư thừa).
 * - Đánh dấu `zaloNotified: true` lên đơn hàng và cập nhật bản xem trước trên trang Admin.
 */
async function dispatchIncomingOrderZalo(orderDocId, orderData, dailyStats, stockAlerts) {
    try {
        const cfg = await loadFullZaloSettings();
        if (!cfg.enableAuto || !cfg.notifyOrderDaily) return { ok: false, skipped: true };

        const filteredAlerts = (cfg.notifyLowStock || cfg.notifyOutProduct) ? stockAlerts : [];
        const orderMsg = formatIncomingOrderZaloMessage(orderData, dailyStats, filteredAlerts);

        const res = await sendMessageToZalo(orderMsg, "new_order", {
            ...orderData,
            dailyStats,
            stockAlerts: filteredAlerts
        });

        if (res && res.ok) {
            updateDoc(doc(db, "orders", orderDocId), {
                zaloNotified: true,
                zaloNotifiedAt: Date.now()
            }).catch(() => {});

            setDoc(doc(db, "config", "zalo"), {
                lastOrderMessage: orderMsg,
                lastOrderSentAt: Date.now()
            }, { merge: true }).catch(() => {});
        }
        return res;
    } catch (err) {
        console.warn("Không gửi được thông báo Zalo cho đơn mới:", err);
        return { ok: false, reason: err.message || String(err) };
    }
}

// Tập hợp các đơn đã được tiếp nhận xử lý Zalo trên phiên hiện tại (chống gửi trùng)
const processedOrderZaloIds = new Set();

/**
 * Cơ chế dự phòng tự động tại POS / Quầy Bếp / Admin:
 * Nếu khách hàng đóng trình duyệt quá nhanh khiến đơn mới có `zaloNotified === false`,
 * màn hình Bếp hoặc Admin đang mở sẽ tự động tiếp quản và bắn thông báo Zalo ngay lập tức.
 */
export async function ensureOrderZaloNotified(order, liveAllOrders = [], liveInventory = [], liveProducts = []) {
    if (!order || !order.id) return;
    if (order.zaloNotified === true) {
        processedOrderZaloIds.add(order.id);
        return;
    }
    if (processedOrderZaloIds.has(order.id)) return;

    // Chỉ tự động đẩy bù cho các đơn mới vừa phát sinh trong vòng 10 phút gần nhất
    const orderMs = getOrderTimeMs(order);
    if (!orderMs || (Date.now() - orderMs > 10 * 60 * 1000)) {
        processedOrderZaloIds.add(order.id);
        return;
    }

    processedOrderZaloIds.add(order.id);

    try {
        const cfg = await loadFullZaloSettings();
        if (!cfg.enableAuto || !cfg.notifyOrderDaily) return;

        const todayStr = getOrderDateKeyVN(order) || fmtDateVN();
        let dailyOrders = 0, dailyRevenue = 0, dailyCups = 0;
        if (Array.isArray(liveAllOrders) && liveAllOrders.length > 0) {
            liveAllOrders.forEach(o => {
                if (getOrderDateKeyVN(o) === todayStr) {
                    dailyOrders++;
                    dailyRevenue += Number(o.total || 0);
                    if (Array.isArray(o.items)) {
                        o.items.forEach(it => { dailyCups += Number(it.quantity || 0); });
                    }
                }
            });
        }

        const stockAlerts = [];
        if (cfg.notifyLowStock && Array.isArray(liveInventory)) {
            liveInventory.filter(i => Number(i.quantity) <= 0).forEach(i => stockAlerts.push(`• ❌ Hết NL: ${i.name} (0 ${i.unit || ""})`));
            liveInventory.filter(i => Number(i.quantity) > 0 && Number(i.quantity) <= 50).forEach(i => stockAlerts.push(`• ⚠️ Sắp hết NL: ${i.name} (còn ${i.quantity} ${i.unit || ""})`));
        }
        if (cfg.notifyOutProduct && Array.isArray(liveProducts) && Array.isArray(liveInventory) && liveInventory.length) {
            liveProducts.filter(p => calcMaxCups(p, liveInventory) === 0).forEach(p => stockAlerts.push(`• 🚫 Hết món: ${p.name}`));
        }

        await dispatchIncomingOrderZalo(
            order.id,
            order,
            dailyOrders > 0 ? { dailyOrders, dailyRevenue, dailyCups } : null,
            stockAlerts
        );
    } catch (_) {}
}

// 6. Bộ định tuyến toàn bộ tác vụ thay thế hoàn toàn Cloud Functions
export async function callFn(name, payload = {}) {
    await ready();

    switch (name) {
        case "getZaloConfig": {
            const cfg = await loadFullZaloSettings(Boolean(payload && payload.force));
            return cfg;
        }

        case "saveZaloConfig": {
            const clean = {
                mode: payload.mode || "zalo_bot",
                botChatId: String(payload.botChatId || "").trim(),
                webhookUrl: String(payload.webhookUrl || "").trim(),
                oaAccessToken: String(payload.oaAccessToken || "").trim(),
                oaRecipientId: String(payload.oaRecipientId || "").trim(),
                corsProxy: String(payload.corsProxy || "").trim(),
                phone: String(payload.phone || "").trim(),
                enableAuto: payload.enableAuto !== false,
                notifyLowStock: payload.notifyLowStock !== false,
                notifyOutProduct: payload.notifyOutProduct !== false,
                notifyOrderDaily: payload.notifyOrderDaily !== false,
                autoDailySummary: payload.autoDailySummary !== false,
                summaryHour: Number(payload.summaryHour ?? 21),
                updatedAt: Date.now()
            };
            await setDoc(doc(db, "config", "zalo"), clean, { merge: true });
            const full = await loadFullZaloSettings(true);
            return { ok: true, config: full };
        }

        case "setZaloToken": {
            const token = String(payload.token || "").trim();
            if (token) {
                await Promise.all([
                    setDoc(doc(db, "config", "zaloToken"), { botToken: token, token, updatedAt: Date.now() }, { merge: true }),
                    setDoc(doc(db, "config", "zalo"), { botToken: token, botTokenSet: true, updatedAt: Date.now() }, { merge: true })
                ]);
                cachedZaloSettings = null;
            }
            return { ok: true };
        }

        case "zaloFetchUpdates": {
            const cfg = await loadFullZaloSettings(true);
            const token = String(payload.token || cfg.botToken || "").trim();
            if (!token) {
                throw new Error("Bạn chưa lưu Zalo Bot Token! Hãy dán Token rồi bấm '💾 Lưu Cấu Hình Zalo' trước.");
            }
            const getUpdatesUrl = `https://bot-api.zapps.me/bot${token}/getUpdates`;
            const candidates = [
                getUpdatesUrl,
                `https://api.allorigins.win/raw?url=${encodeURIComponent(getUpdatesUrl)}`,
                `https://corsproxy.io/?${encodeURIComponent(getUpdatesUrl)}`
            ];

            let data = null;
            for (const url of candidates) {
                try {
                    const resp = await fetch(url, { method: "GET" });
                    if (resp.ok) {
                        const json = await resp.json();
                        if (json && (json.ok || json.result)) {
                            data = json;
                            break;
                        }
                    }
                } catch (_) {}
            }

            if (data && data.result) {
                const results = Array.isArray(data.result) ? data.result : [data.result];
                for (let i = results.length - 1; i >= 0; i--) {
                    const item = results[i];
                    const msg = item.message || item;
                    const chatId = (msg.chat && msg.chat.id) || (msg.from && msg.from.id) || item.chat_id;
                    const senderName = (msg.from && (msg.from.display_name || msg.from.name)) || "";
                    if (chatId) {
                        await setDoc(doc(db, "config", "zalo"), { botChatId: String(chatId) }, { merge: true });
                        cachedZaloSettings = null;
                        return { ok: true, found: { id: String(chatId), name: senderName } };
                    }
                }
            }
            return { ok: false, found: null };
        }

        case "zaloTest": {
            const msg = [
                `🔔 [MÊ ĐÁ] KIỂM TRA KẾT NỐI ZALO THÀNH CÔNG!`,
                `🕒 Thời gian: ${fmtDateTimeVN()}`,
                `✅ Hệ thống thông báo tự động của quán Mê Đá đã sẵn sàng hoạt động.`
            ].join("\n");
            return await sendMessageToZalo(msg, "test_connection");
        }

        case "zaloPushStock": {
            if (payload && (payload.message || payload.text)) {
                return await sendMessageToZalo(payload.message || payload.text, "stock_alert");
            }
            const { msg } = await generateStockAlertMessage();
            return await sendMessageToZalo(msg, "stock_alert");
        }

        case "zaloPushReport": {
            if (payload && (payload.message || payload.text)) {
                return await sendMessageToZalo(payload.message || payload.text, "daily_report", payload.data || {});
            }
            const todayStr = fmtDateVN();
            const { msg } = await generateDailyReportMessage(todayStr);
            const res = await sendMessageToZalo(msg, "daily_report");
            if (res.ok) {
                await setDoc(doc(db, "config", "zalo"), {
                    lastDailySummaryDate: todayStr,
                    lastDailySummaryAt: Date.now()
                }, { merge: true });
                cachedZaloSettings = null;
            }
            return res;
        }

        case "runAutomationNow": {
            const cfg = await loadFullZaloSettings(true);
            const nowHour = getVNCurrentHour();
            const todayStr = fmtDateVN();
            const sent = [];
            const errors = [];

            if (!cfg.enableAuto) {
                errors.push("Chế độ tự động đang TẮT.");
                return { summaryHour: cfg.summaryHour, nowHour, sent, errors };
            }

            if (cfg.notifyLowStock || cfg.notifyOutProduct) {
                const stockInfo = await generateStockAlertMessage();
                if (stockInfo.hasAlert) {
                    const r1 = await sendMessageToZalo(stockInfo.msg, "stock_alert");
                    if (r1.ok) sent.push("Đã gửi cảnh báo nguyên liệu / món sắp hết.");
                    else errors.push(r1.reason || "Không gửi được cảnh báo kho.");
                } else {
                    sent.push("Kho nguyên liệu & thực đơn đều đầy đủ (không có món hết).");
                }
            }

            if (cfg.autoDailySummary) {
                const rep = await generateDailyReportMessage(todayStr);
                const r2 = await sendMessageToZalo(rep.msg, "daily_report");
                if (r2.ok) {
                    await setDoc(doc(db, "config", "zalo"), {
                        lastDailySummaryDate: todayStr,
                        lastDailySummaryAt: Date.now()
                    }, { merge: true });
                    cachedZaloSettings = null;
                    sent.push(`Đã gửi báo cáo doanh thu ngày ${todayStr}.`);
                } else {
                    errors.push(r2.reason || "Không gửi được báo cáo doanh thu ngày.");
                }
            }

            return { summaryHour: cfg.summaryHour, nowHour, sent, errors };
        }

        case "validateVoucher": {
            return await lookupAndEvaluateVoucher(payload.code, Number(payload.subtotal || 0));
        }

        case "placeOrder": {
            const rawItems = Array.isArray(payload.items) ? payload.items : [];
            if (!rawItems.length) throw new Error("Giỏ hàng trống!");

            const orderMode = payload.orderMode === "ship" ? "ship" : "tai_cho";
            const customerName = String(payload.customerName || "").trim();
            if (!customerName) throw new Error("Vui lòng nhập họ tên khách hàng!");

            let customerPhone = "";
            let customerAddress = "";
            let customerNote = String(payload.customerNote || "").trim().slice(0, 250);
            let orderType = payload.orderType === "Mang về" ? "Mang về" : "Tại chỗ";
            let paymentMethod = "qr";

            if (orderMode === "ship") {
                customerPhone = normalizePhoneVN(payload.customerPhone || "");
                customerAddress = String(payload.customerAddress || "").trim().slice(0, 300);
                if (!isValidPhoneVN(customerPhone)) {
                    throw new Error("Số điện thoại giao hàng không hợp lệ (VD: 0912345678).");
                }
                if (customerAddress.length < 5) {
                    throw new Error("Vui lòng nhập đầy đủ địa chỉ giao hàng.");
                }
                paymentMethod = payload.paymentMethod === "cod" ? "cod" : "prepaid";
                orderType = "Giao hàng (Ship)";
            }

            // 1. Đọc sản phẩm từ Firestore để tính giá & công thức chính xác
            const uniqueProdIds = [...new Set(rawItems.map(i => String(i.id || "").trim()).filter(Boolean))];
            const prodDocSnaps = await Promise.all(
                uniqueProdIds.map(id => getDoc(doc(db, "products", id)).catch(() => null))
            );

            const productsMap = {};
            prodDocSnaps.forEach((snap, idx) => {
                if (snap && snap.exists()) {
                    const d = snap.data();
                    productsMap[uniqueProdIds[idx]] = { ...d, id: snap.id };
                    if (d.id) productsMap[d.id] = { ...d, id: snap.id };
                }
            });

            let subtotal = 0;
            let totalOrderCups = 0;
            const verifiedItems = [];
            const usedIngredients = {};

            for (const item of rawItems) {
                const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                if (qty > 99) throw new Error("Số lượng mỗi món không được vượt quá 99 ly.");
                const dbProd = productsMap[item.id];
                if (!dbProd) {
                    throw new Error(`Món "${item.name || item.id}" hiện không còn được bán.`);
                }
                const price = Number(dbProd.price || 0);
                const baseName = dbProd.name || item.name || "Món nước";
                const rawOpt = String(item.optionsText || "").trim().slice(0, 80);
                const name = rawOpt ? `${baseName} (${rawOpt})` : baseName;

                subtotal += price * qty;
                totalOrderCups += qty;
                verifiedItems.push({ id: item.id, name, price, quantity: qty });

                const recipe = Array.isArray(dbProd.recipe)
                    ? dbProd.recipe
                    : (Array.isArray(item.recipe) ? item.recipe : []);
                recipe.forEach(ri => {
                    if (ri && ri.ingId && Number(ri.amount) > 0) {
                        usedIngredients[ri.ingId] = (usedIngredients[ri.ingId] || 0) + Number(ri.amount) * qty;
                    }
                });
            }

            if (totalOrderCups > 99) throw new Error("Đơn quá lớn (tối đa 99 ly), vui lòng chia nhỏ.");

            // 2. Kiểm tra tồn kho TRƯỚC khi cấp số thứ tự & tạo đơn
            const usedIngIds = Object.keys(usedIngredients);
            const ingSnaps = await Promise.all(
                usedIngIds.map(ingId => getDoc(doc(db, "inventory", ingId)).catch(() => null))
            );

            for (let idx = 0; idx < usedIngIds.length; idx++) {
                const ingId = usedIngIds[idx];
                const snap = ingSnaps[idx];
                const needed = usedIngredients[ingId];
                const ingData = (snap && snap.exists()) ? snap.data() : null;
                const curQty = ingData ? (Number(ingData.quantity) || 0) : 0;
                const ingName = (ingData && ingData.name) ? ingData.name : ingId;
                const unit = (ingData && ingData.unit) ? ingData.unit : "";
                if (!ingData || curQty < needed) {
                    throw new Error(
                        `Món bạn chọn không đủ nguyên liệu "${ingName}" (còn ${curQty} ${unit}, cần ${needed} ${unit}). Vui lòng điều chỉnh lại giỏ hàng!`
                    );
                }
            }

            // 3. Kiểm tra & áp dụng Voucher (nếu có)
            const rawVoucherCode = String(payload.voucherCode || "").trim().toUpperCase();
            let voucherCode = "";
            let discountAmount = 0;
            let voucherDocExists = false;
            if (rawVoucherCode) {
                const vRes = await lookupAndEvaluateVoucher(rawVoucherCode, subtotal);
                if (!vRes.valid) {
                    throw new Error("Voucher không hợp lệ: " + (vRes.reason || "Không thể áp dụng."));
                }
                voucherCode = vRes.code;
                discountAmount = vRes.discount;
                voucherDocExists = Boolean(vRes.voucherDocExists);
            }
            const calculatedTotal = Math.max(0, subtotal - discountAmount);

            // 4. Transaction cấp số thứ tự & cộng dồn lũy kế ngày
            const todayStr = fmtDateVN();
            const queueRef = doc(db, "config", "queue");
            const queueStats = await runTransaction(db, async (tx) => {
                const qDoc = await tx.get(queueRef);
                let nextNum = 1;
                let dailyOrders = 1;
                let dailyRevenue = calculatedTotal;
                let dailyCups = totalOrderCups;

                if (qDoc.exists()) {
                    const qData = qDoc.data();
                    if (qData.date === todayStr) {
                        nextNum = (Number(qData.current) || 0) + 1;
                        dailyOrders = (Number(qData.dailyOrders) || Number(qData.current) || 0) + 1;
                        dailyRevenue = (Number(qData.dailyRevenue) || 0) + calculatedTotal;
                        dailyCups = (Number(qData.dailyCups) || 0) + totalOrderCups;
                    }
                }

                const nextState = {
                    date: todayStr,
                    current: nextNum,
                    dailyOrders,
                    dailyRevenue,
                    dailyCups,
                    updatedAt: Date.now()
                };
                tx.set(queueRef, nextState, { merge: true });
                return nextState;
            }).catch(() => ({
                current: Math.floor(100 + Math.random() * 900),
                dailyOrders: 1,
                dailyRevenue: calculatedTotal,
                dailyCups: totalOrderCups
            }));

            const queueNumber = queueStats.current;
            const nowMs = Date.now();
            const createdAt = fmtDateTimeVN(new Date(nowMs));
            const orderDocId = "ord_" + nowMs;
            const paymentStatus = paymentMethod === "cod"
                ? "Chưa thanh toán (COD)"
                : (calculatedTotal === 0 ? "Miễn phí (Voucher)" : "Đã chuyển khoản / Chờ đối soát");

            const orderData = {
                orderId: payload.orderId || orderDocId,
                customerName,
                customerPhone,
                customerAddress,
                customerNote,
                orderMode,
                orderType,
                paymentMethod,
                paymentStatus,
                items: verifiedItems,
                subtotal,
                voucherCode,
                discountAmount,
                total: calculatedTotal,
                queueNumber,
                status: "Chờ pha chế",
                createdAt,
                dateKey: todayStr,
                createdAtMs: nowMs,
                timestamp: serverTimestamp(),
                zaloNotified: false
            };

            // 5. Ghi đơn hàng + trừ kho + cộng doanh thu + tăng lượt dùng voucher vào 1 Batch
            const batch = writeBatch(db);
            batch.set(doc(db, "orders", orderDocId), orderData);

            const stockAlerts = [];
            ingSnaps.forEach((snap, idx) => {
                if (snap && snap.exists()) {
                    const ingId = usedIngIds[idx];
                    const ingData = snap.data();
                    const curQty = Number(ingData.quantity || 0);
                    const newQty = Math.max(0, curQty - usedIngredients[ingId]);
                    batch.update(doc(db, "inventory", ingId), { quantity: newQty });

                    if (newQty <= 0) {
                        stockAlerts.push(`• ❌ Hết NL: ${ingData.name || ingId} (0 ${ingData.unit || ""})`);
                    } else if (newQty <= 50) {
                        stockAlerts.push(`• ⚠️ Sắp hết NL: ${ingData.name || ingId} (còn ${newQty} ${ingData.unit || ""})`);
                    }
                }
            });

            batch.set(doc(db, "config", "finance"), {
                totalRevenue: increment(calculatedTotal)
            }, { merge: true });

            if (voucherCode && voucherDocExists) {
                batch.set(doc(db, "vouchers", voucherCode), {
                    usedCount: increment(1)
                }, { merge: true });
            }

            // Đánh dấu đã xử lý trên máy hiện tại để tránh gửi trùng
            processedOrderZaloIds.add(orderDocId);

            // Chạy song song commit Batch + bắn thông báo Zalo keepalive
            const [, zaloRes] = await Promise.all([
                batch.commit(),
                dispatchIncomingOrderZalo(orderDocId, { ...orderData, id: orderDocId }, queueStats, stockAlerts)
            ]);

            return {
                ok: true,
                subtotal,
                discountAmount,
                voucherCode,
                total: calculatedTotal,
                queueNumber,
                orderId: orderData.orderId,
                orderMode,
                orderType,
                paymentMethod,
                paymentStatus,
                zaloOk: Boolean(zaloRes && zaloRes.ok)
            };
        }

        default:
            throw new Error("Tác vụ không xác định: " + name);
    }
}

// Gắn dự phòng vào window để tương thích mọi nơi
if (typeof window !== "undefined") {
    window.medaIsAdminSession = isAdminSession;
    window.medaReadyAdmin = readyAdmin;
    window.medaReadyKitchen = readyKitchen;
    window.medaLogin = loginAdmin;
    window.medaLoginKitchen = loginKitchen;
    window.medaLogout = logoutAdmin;
    window.medaLogoutKitchen = logoutKitchen;
    window.medaChangePassword = changeAdminPassword;
    window.medaChangeKitchenPassword = changeKitchenPassword;
    window.medaCallFn = callFn;
    window.medaGetOrderTimeMs = getOrderTimeMs;
    window.medaGetOrderDateKeyVN = getOrderDateKeyVN;
    window.medaEnsureOrderZaloNotified = ensureOrderZaloNotified;
}
