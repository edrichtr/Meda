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
const ADMIN_SESSION_KEY = "meda_admin_authenticated";
const ADMIN_HASH_KEY = "meda_admin_pass_hash";

// Băm SHA-256 cho mật khẩu
export async function sha256Pass(text) {
    const raw = "meda_admin::" + String(text || "").trim();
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

export async function readyAdmin() {
    await ready();
    const isLogged = sessionStorage.getItem(ADMIN_SESSION_KEY) === "true";
    if (!isLogged) {
        throw new Error("Vui lòng đăng nhập quản trị.");
    }
    return { uid: "admin", admin: true };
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
    return { uid: "admin", admin: true };
}

export function logoutAdmin() {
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

export function calcMaxCups(product, inventory) {
    if (!product || !product.recipe || product.recipe.length === 0) return 999;
    let maxCups = Infinity;
    product.recipe.forEach(ri => {
        const inv = inventory.find(i => i.id === ri.ingId);
        if (!inv || Number(inv.quantity) < Number(ri.amount)) maxCups = 0;
        else maxCups = Math.min(maxCups, Math.floor(Number(inv.quantity) / Number(ri.amount)));
    });
    return maxCups === Infinity ? 0 : maxCups;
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
    const lines = [
        `🛎️ [MÊ ĐÁ] ĐƠN HÀNG MỚI #${String(orderData.queueNumber || 1).padStart(2, "0")}`,
        `🧾 Mã đơn: #${orderData.orderId || orderData.id}`,
        `🕒 Thời gian: ${orderData.createdAt || fmtDateTimeVN()}`,
        `👤 Khách hàng: ${orderData.customerName || "Khách hàng"}`,
        `🏷️ Hình thức: ${orderData.orderType || "Tại chỗ"}`,
        `------------------------`,
        `🧋 CHI TIẾT MÓN ĐẶT (${totalOrderCups} ly):`,
        itemLines,
        `💰 TỔNG THANH TOÁN: ${Number(orderData.total || 0).toLocaleString("vi-VN")} VNĐ`,
        `📌 Trạng thái: ${orderData.status || "Chờ pha chế"}`
    ];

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

        case "placeOrder": {
            const rawItems = Array.isArray(payload.items) ? payload.items : [];
            if (!rawItems.length) throw new Error("Giỏ hàng trống!");

            // 1. Tận dụng cache menu hoặc chỉ đọc đúng các sản phẩm trong đơn hàng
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

            let calculatedTotal = 0;
            let totalOrderCups = 0;
            const verifiedItems = [];
            const usedIngredients = {};

            for (const item of rawItems) {
                const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                const dbProd = productsMap[item.id];
                const price = dbProd ? Number(dbProd.price || 0) : Number(item.price || 0);
                const name = dbProd ? dbProd.name : (item.name || "Món nước");

                calculatedTotal += price * qty;
                totalOrderCups += qty;
                verifiedItems.push({ id: item.id, name, price, quantity: qty });

                const recipe = (dbProd && Array.isArray(dbProd.recipe))
                    ? dbProd.recipe
                    : (Array.isArray(item.recipe) ? item.recipe : []);
                recipe.forEach(ri => {
                    if (ri && ri.ingId) {
                        usedIngredients[ri.ingId] = (usedIngredients[ri.ingId] || 0) + Number(ri.amount || 0) * qty;
                    }
                });
            }

            // 2. Chạy song song: đọc nguyên liệu cần trừ + Transaction cấp số thứ tự & cộng dồn lũy kế ngày (1 RTT)
            const usedIngIds = Object.keys(usedIngredients);
            const todayStr = fmtDateVN();
            const queueRef = doc(db, "config", "queue");

            const [ingSnaps, queueStats] = await Promise.all([
                Promise.all(usedIngIds.map(ingId => getDoc(doc(db, "inventory", ingId)).catch(() => null))),
                runTransaction(db, async (tx) => {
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
                }))
            ]);

            const queueNumber = queueStats.current;
            const nowMs = Date.now();
            const createdAt = fmtDateTimeVN(new Date(nowMs));
            const orderDocId = "ord_" + nowMs;

            const orderData = {
                orderId: payload.orderId || orderDocId,
                customerName: payload.customerName || "Khách hàng",
                orderType: payload.orderType || "Tại chỗ",
                items: verifiedItems,
                total: calculatedTotal,
                queueNumber,
                status: "Chờ pha chế",
                createdAt,
                dateKey: todayStr,
                createdAtMs: nowMs,
                timestamp: serverTimestamp(),
                zaloNotified: false
            };

            // 3. Gom toàn bộ thao tác ghi (đơn hàng + trừ kho + cộng doanh thu nguyên tử bằng increment) vào 1 Batch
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

            // Đánh dấu đã xử lý trên máy hiện tại để tránh gửi trùng
            processedOrderZaloIds.add(orderDocId);

            // Chạy song song commit Batch + bắn thông báo Zalo keepalive để giảm độ trễ về 0ms
            await Promise.all([
                batch.commit(),
                dispatchIncomingOrderZalo(orderDocId, { ...orderData, id: orderDocId }, queueStats, stockAlerts)
            ]);

            return { ok: true, total: calculatedTotal, queueNumber, orderId: orderData.orderId };
        }

        default:
            throw new Error("Tác vụ không xác định: " + name);
    }
}

// Gắn dự phòng vào window để tương thích mọi nơi
if (typeof window !== "undefined") {
    window.medaReadyAdmin = readyAdmin;
    window.medaLogin = loginAdmin;
    window.medaLogout = logoutAdmin;
    window.medaChangePassword = changeAdminPassword;
    window.medaCallFn = callFn;
    window.medaGetOrderTimeMs = getOrderTimeMs;
    window.medaGetOrderDateKeyVN = getOrderDateKeyVN;
    window.medaEnsureOrderZaloNotified = ensureOrderZaloNotified;
}
