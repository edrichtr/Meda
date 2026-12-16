/* ============================================================================
 *  MÊ ĐÁ - BACKEND (Firebase Cloud Functions Gen 2)
 * ----------------------------------------------------------------------------
 *  Vai trò:
 *   1. Giữ Token Zalo Bot ngoài tầm tay trình duyệt (Secret / Firestore khoá).
 *   2. Nhận đơn hàng, tự tính lại giá (chống sửa giá từ trình duyệt),
 *      cấp số thứ tự, trừ kho, cộng doanh thu - tất cả trong 1 lần gọi.
 *   3. Tự động gửi Zalo 24/7:
 *        - Đơn mới        : kích hoạt theo Firestore trigger (tức thì)
 *        - Báo cáo cuối ngày: lịch 15 phút/lần, tự gửi bù ngày bị bỏ sót
 *        - Cảnh báo kho   : lịch 30 phút/lần, chống spam
 *   4. Cấp quyền admin và quầy bếp qua Custom Token (phân quyền 1 chiều,
 *      mật khẩu kiểm tra ở server).
 * ========================================================================== */

'use strict';

const crypto = require('crypto');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret } = require('firebase-functions/params');
const { logger } = require('firebase-functions');

initializeApp();

// Toàn bộ Gen 2 function dùng chung region này.
// PHẢI khớp với `getFunctions(app, "asia-southeast1")` trong assets/meda.js,
// nếu không client sẽ không tìm thấy function (lỗi 404 not-found).
setGlobalOptions({ region: 'asia-southeast1', maxInstances: 10 });

const db = getFirestore();
const auth = getAuth();

/* ---------------------------------------------------------------- secrets */
// Mật khẩu admin dùng lần đầu (sau đó hệ thống lưu hash trong Firestore).
const ADMIN_PASSWORD = defineSecret('ADMIN_PASSWORD');
// Tuỳ chọn: Token Zalo đặt qua Secret Manager sẽ GHI ĐÈ token trong Firestore.
const ZALO_BOT_TOKEN = defineSecret('ZALO_BOT_TOKEN');

const ADMIN_UID = 'meda-owner-001';      // UID cố định của admin
const KITCHEN_UID = 'meda-kitchen-001';  // UID cố định của quầy bếp
const DEFAULT_KITCHEN_PASS = 'bep2026';  // Mật khẩu quầy bếp mặc định lần đầu
const TZ = 'Asia/Ho_Chi_Minh';
const SHOP = 'Mê Đá';

/* ------------------------------------------------------------------ utils */
const P2 = (n) => String(n).padStart(2, '0');

/** Ngày theo múi giờ VN, định dạng DD/MM/YYYY (khớp với createdAt của đơn). */
function dayKey(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric'
  }).formatToParts(d).reduce((a, x) => ((a[x.type] = x.value), a), {});
  return `${p.day}/${p.month}/${p.year}`;
}

/** Ngày giờ đầy đủ theo múi giờ VN, định dạng HH:mm:ss DD/MM/YYYY. */
function dateTimeVN(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(d).reduce((a, x) => ((a[x.type] = x.value), a), {});
  const hr = p.hour === '24' ? '00' : p.hour;
  return `${hr}:${p.minute}:${p.second} ${p.day}/${p.month}/${p.year}`;
}

/** Giờ (0-23) theo múi giờ VN. */
function hourNow() {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', hour12: false
  }).format(new Date()));
}

/** Ngày trước `n` ngày, theo múi giờ VN. */
function dayKeyOffset(n) {
  const nowVN = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  nowVN.setDate(nowVN.getDate() - n);
  return dayKey(nowVN);
}

const vn = (n) => Number(n || 0).toLocaleString('vi-VN');
const money = (n) => `${vn(n)} VNĐ`;

function cleanStr(v, max = 200) {
  return String(v == null ? '' : v).replace(/[\x00-\x1F\x7F]/g, ' ').trim().slice(0, max);
}

function normalizePhoneVN(phone) {
  let cleaned = String(phone || '').replace(/[\s.\-()]/g, '');
  if (cleaned.startsWith('+84')) cleaned = '0' + cleaned.slice(3);
  else if (cleaned.startsWith('84') && cleaned.length >= 10) cleaned = '0' + cleaned.slice(2);
  return cleaned;
}

function isValidPhoneVN(phone) {
  return /^0[0-9]{8,10}$/.test(normalizePhoneVN(phone));
}

function formatPaymentMethodLabel(paymentMethod, orderMode) {
  if (paymentMethod === 'cod') return 'Thanh toán khi nhận hàng (COD)';
  if (paymentMethod === 'prepaid') return 'Thanh toán trước (Chuyển khoản / QR)';
  if (orderMode === 'ship') return 'Thanh toán trước (Chuyển khoản / QR)';
  return 'Chuyển khoản / QR tại quán';
}

function parseEventFallbackVoucher(eventCfg, code) {
  if (!eventCfg || !code) return null;
  const isEventEnabled = Boolean(eventCfg.isActive || eventCfg.sectionActive || eventCfg.popupActive);
  const evCode = String(eventCfg.promoCode || '').trim().toUpperCase();
  if (!isEventEnabled || !evCode || evCode !== code) return null;

  let type = eventCfg.promoDiscountType === 'fixed' ? 'fixed' : (eventCfg.promoDiscountType === 'percent' ? 'percent' : '');
  let value = Number(eventCfg.promoDiscountValue) || 0;

  if (!type || value <= 0) {
    const hint = `${eventCfg.offerHighlight || ''} ${eventCfg.desc || ''} ${evCode}`;
    const pctMatch = hint.match(/(\d{1,2})\s*%/);
    const kMatch = hint.match(/(\d+)\s*[kK]\b/);
    if (pctMatch) {
      type = 'percent';
      value = Number(pctMatch[1]);
    } else if (kMatch) {
      type = 'fixed';
      value = Number(kMatch[1]) * 1000;
    } else {
      type = 'fixed';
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
    expiresAt: eventCfg.countdownEnd || '',
    active: true,
    description: eventCfg.offerHighlight || eventCfg.title || `Ưu đãi sự kiện ${evCode}`,
    isEventTag: value <= 0,
  };
}

function evaluateVoucher(voucher, subtotal, nowMs = Date.now()) {
  const cleanSub = Math.max(0, Number(subtotal) || 0);
  if (!voucher || !voucher.code) {
    return { valid: false, code: '', discount: 0, finalTotal: cleanSub, reason: 'Mã voucher không tồn tại.' };
  }
  const code = String(voucher.code).trim().toUpperCase();
  if (voucher.active === false) {
    return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: 'Mã voucher này đã tạm ngưng áp dụng.' };
  }
  if (voucher.expiresAt) {
    const expStr = String(voucher.expiresAt).trim();
    const expMs = /^\d{4}-\d{2}-\d{2}$/.test(expStr)
      ? new Date(`${expStr}T23:59:59+07:00`).getTime()
      : new Date(expStr).getTime();
    if (Number.isFinite(expMs) && nowMs > expMs) {
      return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: 'Mã voucher đã hết hạn sử dụng.' };
    }
  }
  const usageLimit = Number(voucher.usageLimit) || 0;
  const usedCount = Number(voucher.usedCount) || 0;
  if (usageLimit > 0 && usedCount >= usageLimit) {
    return { valid: false, code, discount: 0, finalTotal: cleanSub, reason: 'Mã voucher đã hết lượt sử dụng.' };
  }
  const minOrder = Number(voucher.minOrder) || 0;
  if (minOrder > 0 && cleanSub < minOrder) {
    return {
      valid: false,
      code,
      discount: 0,
      finalTotal: cleanSub,
      reason: `Đơn tối thiểu ${vn(minOrder)}đ mới dùng được mã này.`,
    };
  }

  const type = voucher.type === 'percent' ? 'percent' : 'fixed';
  const value = Math.max(0, Number(voucher.value) || 0);
  let discount = 0;
  if (type === 'percent') {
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
    description: cleanStr(voucher.description || '', 150),
    isEventTag: Boolean(voucher.isEventTag) || discount === 0,
    reason: '',
  };
}

async function lookupAndEvaluateVoucher(rawCode, subtotal) {
  const code = cleanStr(rawCode, 40).toUpperCase();
  const cleanSub = Math.max(0, Number(subtotal) || 0);
  if (!code) {
    return { valid: false, code: '', discount: 0, finalTotal: cleanSub, reason: 'Vui lòng nhập mã voucher.', voucherDocExists: false };
  }
  const vSnap = await db.doc(`vouchers/${code}`).get().catch(() => null);
  if (vSnap && vSnap.exists) {
    const res = evaluateVoucher({ ...vSnap.data(), code: vSnap.id }, cleanSub);
    return { ...res, voucherDocExists: true };
  }
  const evSnap = await db.doc('config/event').get().catch(() => null);
  if (evSnap && evSnap.exists) {
    const fallback = parseEventFallbackVoucher(evSnap.data(), code);
    if (fallback) {
      const res = evaluateVoucher(fallback, cleanSub);
      return { ...res, voucherDocExists: false };
    }
  }
  return {
    valid: false,
    code,
    discount: 0,
    finalTotal: cleanSub,
    reason: `Mã "${code}" không tồn tại hoặc chưa được kích hoạt.`,
    voucherDocExists: false,
  };
}

/** So sánh chuỗi an toàn về thời gian (tránh dò mật khẩu theo thời gian). */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), useSalt, 64).toString('hex');
  return { salt: useSalt, hash };
}

function verifyPassword(password, salt, hash) {
  try {
    const calc = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return safeEqual(calc, hash);
  } catch (e) {
    return false;
  }
}

/** Băm SHA-256 tương thích Spark-mode (assets/meda.js: sha256Pass). */
function sha256Pass(password, prefix = 'meda_admin::') {
  const raw = String(prefix || 'meda_admin::') + String(password || '').trim();
  return 'sha256:' + crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function verifyLegacyPassHash(password, passHash, prefix) {
  if (!passHash || typeof passHash !== 'string' || !passHash.startsWith('sha256:')) {
    return false;
  }
  return safeEqual(sha256Pass(password, prefix), passHash);
}

/* ------------------------------------------------------- cấu hình Zalo */
async function getZaloSecret() {
  // 1. Ưu tiên Secret Manager
  try {
    const v = ZALO_BOT_TOKEN.value();
    if (v) return v;
  } catch (e) { /* secret chưa được cấu hình */ }

  // 2. Token lưu trong tài liệu khoá
  const snap = await db.doc('config/zaloToken').get();
  if (snap.exists && snap.data().token) return cleanStr(snap.data().token, 300);

  // 3. MIGRATION: Token cũ còn nằm trong config/zalo.botToken (trước khi siết Rules).
  //    Tự chuyển sang khoá để hệ thống chạy tiếp mà không phải nhập lại.
  const legacy = await db.doc('config/zalo').get();
  if (legacy.exists && legacy.data().botToken) {
    const token = cleanStr(legacy.data().botToken, 300);
    if (token) {
      await db.doc('config/zaloToken').set(
        { token, migratedAt: FieldValue.serverTimestamp() }, { merge: true }
      );
      logger.warn('Đã chuyển Token Bot cũ sang khoá config/zaloToken và xoá bản rõ khỏi config/zalo.');
      const patch = { botToken: FieldValue.delete() };
      await db.doc('config/zalo').set(patch, { merge: true });
      return token;
    }
  }
  return '';
}

async function getZaloConfig() {
  const snap = await db.doc('config/zalo').get();
  const cfg = snap.exists ? snap.data() : {};
  return {
    mode: cfg.mode || 'zalo_bot',
    botToken: (await getZaloSecret()) || '',
    botChatId: cleanStr(cfg.botChatId, 120),
    webhookUrl: cleanStr(cfg.webhookUrl, 500),
    oaAccessToken: cleanStr(cfg.oaAccessToken, 500),
    oaRecipientId: cleanStr(cfg.oaRecipientId, 120),
    corsProxy: cleanStr(cfg.corsProxy, 500),
    phone: cleanStr(cfg.phone, 30),
    enableAuto: cfg.enableAuto !== false,
    notifyLowStock: cfg.notifyLowStock !== false,
    notifyOutProduct: cfg.notifyOutProduct !== false,
    notifyOrderDaily: cfg.notifyOrderDaily !== false,
    autoDailySummary: cfg.autoDailySummary !== false,
    summaryHour: Number(cfg.summaryHour) || 21,
    lastDailySummaryDate: cleanStr(cfg.lastDailySummaryDate, 20),
    lastDailySummaryAt: Number(cfg.lastDailySummaryAt) || 0,
  };
}

/** Cấu hình đã che khoá bí mật - mới được gửi xuống trình duyệt. */
function publicZaloConfig(cfg) {
  return {
    mode: cfg.mode, botChatId: cfg.botChatId,
    webhookUrl: cfg.webhookUrl, oaRecipientId: cfg.oaRecipientId,
    phone: cfg.phone,
    enableAuto: cfg.enableAuto, notifyLowStock: cfg.notifyLowStock,
    notifyOutProduct: cfg.notifyOutProduct, notifyOrderDaily: cfg.notifyOrderDaily,
    autoDailySummary: cfg.autoDailySummary, summaryHour: cfg.summaryHour,
    lastDailySummaryDate: cfg.lastDailySummaryDate,
    lastDailySummaryAt: cfg.lastDailySummaryAt,
    botTokenSet: !!cfg.botToken, oaTokenSet: !!cfg.oaAccessToken,
  };
}

/* --------------------------------------------------------- gửi tin Zalo */
async function sendZalo(text) {
  const cfg = await getZaloConfig();
  const message = String(text || '').slice(0, 3900);

  try {
    if (cfg.mode === 'zalo_bot') {
      if (!cfg.botToken) return { ok: false, reason: 'Chưa cấu hình Token Zalo Bot.' };
      if (!cfg.botChatId) return { ok: false, reason: 'Chưa cấu hình Chat ID nhận báo cáo.' };
      const res = await fetch(
        `https://bot-api.zapps.me/bot${cfg.botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: cfg.botChatId, text: message })
        }
      );
      const data = await res.json().catch(() => ({}));
      const code = data.error_code != null ? data.error_code : data.error;
      if (code != null && code !== 0) {
        return { ok: false, reason: `Zalo Bot lỗi ${code}: ${data.description || data.message || ''}` };
      }
      return { ok: true };
    }

    if (cfg.mode === 'webhook') {
      if (!cfg.webhookUrl) return { ok: false, reason: 'Chưa nhập Webhook URL.' };
      const res = await fetch(cfg.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shop: SHOP, type: 'backend', timestamp: new Date().toLocaleString('vi-VN'),
          message, text: message, content: message,
        })
      });
      return res.ok ? { ok: true } : { ok: false, reason: `Webhook HTTP ${res.status}` };
    }

    if (cfg.mode === 'zalo_oa') {
      if (!cfg.oaAccessToken || !cfg.oaRecipientId) {
        return { ok: false, reason: 'Chưa nhập đủ Zalo OA Access Token và User ID.' };
      }
      const endpoint = cfg.corsProxy || 'https://openapi.zalo.me/v3.0/oa/message/cs';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', access_token: cfg.oaAccessToken },
        body: JSON.stringify({ recipient: { user_id: cfg.oaRecipientId }, message: { text: message } })
      });
      const data = await res.json().catch(() => ({}));
      if (data.error && data.error !== 0) {
        return { ok: false, reason: data.message || `Zalo OA lỗi ${data.error}` };
      }
      return { ok: true };
    }

    return { ok: false, reason: 'Chưa chọn phương thức kết nối Zalo.' };
  } catch (e) {
    logger.error('Lỗi gửi Zalo', e);
    return { ok: false, reason: e.message || String(e) };
  }
}

/* ------------------------------------------------- phân tích kho & món */
function calcMaxCups(p, inventory) {
  if (!p || !Array.isArray(p.recipe) || p.recipe.length === 0) return 999;
  const validRecipe = p.recipe.filter((ri) => ri && ri.ingId && Number(ri.amount) > 0);
  if (validRecipe.length === 0) return 999;
  let max = Infinity;
  for (const ri of validRecipe) {
    const inv = inventory.find((i) => i.id === ri.ingId);
    const have = inv ? Number(inv.quantity) : 0;
    const need = Number(ri.amount);
    if (!inv || !Number.isFinite(have) || have < need) return 0;
    max = Math.min(max, Math.floor(have / need));
  }
  return max === Infinity ? 0 : max;
}

async function loadStock() {
  const [invSnap, prodSnap] = await Promise.all([
    db.collection('inventory').get(), db.collection('products').get()
  ]);
  const inventory = invSnap.docs.map((d) => ({ ...d.data(), id: d.id }));
  const products = prodSnap.docs.map((d) => ({ ...d.data(), id: d.id }));
  return { inventory, products };
}

function buildStockReport({ inventory, products }) {
  const outIngredients = [], lowIngredients = [], outProducts = [], lowProducts = [];

  inventory.forEach((ing) => {
    const q = Number(ing.quantity) || 0;
    if (q <= 0) outIngredients.push(`- ❌ ${ing.name}: HẾT SẠCH (0 ${ing.unit || ''})`);
    else if (q <= 50) lowIngredients.push(`- ⚠️ ${ing.name}: Còn ${q} ${ing.unit || ''}`);
  });

  products.forEach((p) => {
    const cups = calcMaxCups(p, inventory);
    if (cups <= 0) outProducts.push(`- 🚫 ${p.name}: HẾT MÓN (0 ly)`);
    else if (cups <= 5) lowProducts.push(`- ⏳ ${p.name}: Chỉ còn pha được ${cups} ly`);
  });

  const lines = [
    `🚨 [${SHOP.toUpperCase()}] BÁO CÁO KHO & MÓN`,
    `🕒 ${new Date().toLocaleString('vi-VN')}`,
    `------------------------`,
    `📦 1. TÌNH TRẠNG NGUYÊN LIỆU:`
  ];
  if (!outIngredients.length && !lowIngredients.length) lines.push('✅ Tất cả nguyên liệu đều đầy đủ.');
  else lines.push(...outIngredients, ...lowIngredients);

  lines.push(`------------------------`, `☕ 2. TÌNH TRẠNG MÓN TRÊN MENU:`);
  if (!outProducts.length && !lowProducts.length) lines.push('✅ Tất cả các món đều sẵn sàng phục vụ.');
  else lines.push(...outProducts, ...lowProducts);

  return {
    hasAlert: !!(outIngredients.length || lowIngredients.length || outProducts.length || lowProducts.length),
    signature: [outIngredients, lowIngredients, outProducts, lowProducts].map((a) => a.join('|')).join('##'),
    outIngredients, lowIngredients, outProducts, lowProducts,
    text: lines.join('\n'),
  };
}

/* ---------------------------------------------- truy vấn đơn theo ngày (ưu tiên index dateKey) */
async function getDailyOrders(day) {
  try {
    const snap = await db.collection('orders').where('dateKey', '==', day).get();
    if (!snap.empty) return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
  } catch (_) {}
  const allSnap = await db.collection('orders').get();
  return allSnap.docs
    .map((d) => ({ ...d.data(), id: d.id }))
    .filter((o) => o.dateKey === day || (o.createdAt && String(o.createdAt).includes(day)));
}

/* ---------------------------------------------- báo cáo doanh thu ngày */
async function buildDailyReport(dateStr) {
  const day = dateStr || dayKey();
  const [todayOrders, finSnap, stock] = await Promise.all([
    getDailyOrders(day),
    db.doc('config/finance').get(),
    loadStock()
  ]);

  let revenue = 0, cups = 0, dineIn = 0, takeAway = 0, shipCount = 0;
  const summary = {};

  todayOrders.forEach((o) => {
    revenue += Number(o.total) || 0;
    if (o.orderMode === 'ship' || o.orderType === 'Giao hàng (Ship)') shipCount++;
    else if (o.orderType === 'Tại chỗ') dineIn++;
    else takeAway++;
    (Array.isArray(o.items) ? o.items : []).forEach((it) => {
      const key = it.id || it.name;
      if (!summary[key]) summary[key] = { name: it.name, qty: 0, amount: 0, price: Number(it.price) || 0 };
      const q = Number(it.quantity) || 0;
      summary[key].qty += q;
      summary[key].amount += (Number(it.price) || 0) * q;
      cups += q;
    });
  });

  const fin = finSnap.exists ? finSnap.data() : {};
  const totalRevenue = Number(fin.totalRevenue) || 0;
  const ingCost = Number(fin.ingredientCosts) || 0;
  const fixedCost = Number(fin.fixedCosts) || 0;

  const sold = Object.values(summary).sort((a, b) => b.qty - a.qty);
  const lines = [
    `📊 [${SHOP.toUpperCase()}] BÁO CÁO CHI TIẾT NGÀY ${day}`,
    `🕒 Cập nhật lúc: ${dateTimeVN()}`,
    `========================`,
    `💰 1. SỐ TIỀN CHI TIẾT TRONG NGÀY:`,
    `• Doanh thu hôm nay: ${money(revenue)}`,
    `• Tổng số đơn: ${todayOrders.length} đơn (Tại quán: ${dineIn} | Mang về: ${takeAway} | Ship: ${shipCount})`,
    `• Tổng số ly đã bán: ${cups} ly`,
    `------------------------`,
    `📈 TỔNG KẾT LŨY KẾ:`,
    `• Tổng doanh thu lũy kế: ${money(totalRevenue)}`,
    `• Chi phí nguyên liệu: ${money(ingCost)}`,
    `• Chi phí cố định/khác: ${money(fixedCost)}`,
    `• Tiền lãi ròng ước tính: ${money(totalRevenue - ingCost - fixedCost)}`,
    `========================`,
    `🧋 2. HÔM NAY BÁN ĐƯỢC NHỮNG GÌ:`
  ];

  if (!sold.length) lines.push(`- Chưa có món nào được bán trong ngày ${day}.`);
  else sold.forEach((s, i) => lines.push(`${i + 1}. ${s.name}: ${s.qty} ly x ${vn(s.price)}đ = ${money(s.amount)}`));

  lines.push(`========================`, `⚠️ 3. TÌNH TRẠNG HẾT MÓN / NGUYÊN LIỆU:`);
  const sr = buildStockReport(stock);
  if (!sr.outIngredients.length && !sr.outProducts.length) lines.push('✅ Không có nguyên liệu hoặc món nào bị hết.');
  else lines.push(...sr.outIngredients, ...sr.outProducts);

  return { text: lines.join('\n'), revenue, cups, orderCount: todayOrders.length };
}

function buildNewOrderMessage(order, stock, dailyStats = null) {
  const itemsArr = Array.isArray(order.items) ? order.items : [];
  let orderCups = 0;
  const itemLines = itemsArr.map((it, idx) => {
    const qty = Number(it.quantity) || 0;
    const price = Number(it.price) || 0;
    orderCups += qty;
    return `${idx + 1}. ${it.name}: ${qty} ly x ${vn(price)}đ = ${money(price * qty)}`;
  });

  const todayStr = order.dateKey || dayKey();
  const dailyOrders = dailyStats && dailyStats.dailyOrders ? dailyStats.dailyOrders : 1;
  const dailyRevenue = dailyStats && dailyStats.dailyRevenue ? dailyStats.dailyRevenue : (Number(order.total) || 0);
  const dailyCups = dailyStats && dailyStats.dailyCups ? dailyStats.dailyCups : orderCups;
  const isShip = order.orderMode === 'ship' || order.orderType === 'Giao hàng (Ship)';
  const headerPrefix = isShip ? `🛵 [${SHOP.toUpperCase()}] ĐƠN SHIP MỚI` : `🔔 [${SHOP.toUpperCase()}] ĐƠN HÀNG MỚI`;

  const lines = [
    `${headerPrefix} #${order.queueNumber}`,
    `🕒 Thời gian: ${order.createdAt || dateTimeVN()}`,
    `🧾 Mã đơn: #${order.orderId || 'N/A'}`,
    `👤 Khách hàng: ${order.customerName || 'Khách lạ'} (${order.orderType || (isShip ? 'Giao hàng (Ship)' : 'Tại chỗ')})`,
  ];

  if (isShip) {
    lines.push(`📞 SĐT: ${order.customerPhone || 'Chưa có'}`);
    lines.push(`📍 Địa chỉ: ${order.customerAddress || 'Chưa có'}`);
    if (order.customerNote) lines.push(`📝 Ghi chú: ${order.customerNote}`);
    lines.push(`💳 Thanh toán: ${formatPaymentMethodLabel(order.paymentMethod, order.orderMode)}`);
  }

  lines.push(
    `------------------------`,
    `🧋 CHI TIẾT ĐƠN HÀNG (${orderCups} ly):`,
    ...(itemLines.length ? itemLines : ['(không rõ món)'])
  );

  if (order.voucherCode) {
    const sub = Number(order.subtotal != null ? order.subtotal : order.total) || 0;
    const disc = Number(order.discountAmount) || 0;
    lines.push(`💵 Tạm tính: ${money(sub)}`);
    lines.push(`🎟️ Voucher (${order.voucherCode}): -${money(disc)}`);
  }

  const totalLabel = order.paymentMethod === 'cod' ? '💰 THU HỘ (COD)' : '💰 TỔNG ĐƠN NÀY';
  lines.push(
    `${totalLabel}: ${money(order.total)}`,
    `========================`,
    `📈 LŨY KẾ HÔM NAY (${todayStr}):`,
    `• Tổng đơn hôm nay: ${dailyOrders} đơn (${dailyCups} ly)`,
    `• Doanh thu tạm tính: ${money(dailyRevenue)}`
  );

  const alerts = [];
  if (stock) {
    const sr = buildStockReport(stock);
    if (sr.outProducts.length) alerts.push(...sr.outProducts);
    if (sr.outIngredients.length) alerts.push(...sr.outIngredients);
    if (sr.lowProducts.length) alerts.push(...sr.lowProducts);
    if (sr.lowIngredients.length) alerts.push(...sr.lowIngredients);
  }
  if (alerts.length) {
    lines.push(`========================`, `⚠️ CẢNH BÁO TỒN KHO:`);
    lines.push(...alerts.slice(0, 12));
  }
  return lines.join('\n');
}

/* ==========================================================================
 * 1. ĐĂNG NHẬP ADMIN & QUẦY BẾP  (mật khẩu kiểm tra ở server, phân quyền 1 chiều)
 * ========================================================================== */
exports.adminLogin = onCall(
  { secrets: [ADMIN_PASSWORD], cors: true },
  async (req) => {
    const pass = String((req.data && req.data.password) || '');
    if (!pass) throw new HttpsError('invalid-argument', 'Thiếu mật khẩu.');

    const snap = await db.doc('config/admin').get();
    const data = snap.exists ? (snap.data() || {}) : {};
    let ok = false;
    if (data.salt && data.hash) {
      ok = verifyPassword(pass, data.salt, data.hash);
    } else if (data.passHash) {
      // Migration từ Spark-mode (passHash sha256: với tiền tố meda_admin::)
      ok = verifyLegacyPassHash(pass, data.passHash, 'meda_admin::');
      if (ok) {
        const { salt, hash } = hashPassword(pass);
        await db.doc('config/admin').set(
          { salt, hash, passHash: data.passHash, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        logger.info('Đã nâng cấp mật khẩu admin từ passHash sang scrypt.');
      }
    } else {
      // Lần đầu: lấy mật khẩu từ Secret ADMIN_PASSWORD
      let initial = '';
      try {
        initial = ADMIN_PASSWORD.value();
      } catch (e) { /* secret chưa được cấu hình */ }
      ok = !!initial && safeEqual(pass, initial);
      if (ok) {
        const { salt, hash } = hashPassword(pass);
        const passHash = sha256Pass(pass, 'meda_admin::');
        await db.doc('config/admin').set(
          { salt, hash, passHash, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        logger.info('Đã khoá mật khẩu admin vào Firestore ở lần đăng nhập đầu.');
      }
    }
    if (!ok) {
      logger.warn('Đăng nhập admin thất bại.');
      throw new HttpsError('unauthenticated', 'Sai tài khoản hoặc mật khẩu!');
    }

    const token = await auth.createCustomToken(ADMIN_UID, { admin: true });
    return { token, uid: ADMIN_UID };
  }
);

/** Đổi mật khẩu admin (chỉ admin đã đăng nhập). */
exports.adminChangePassword = onCall(async (req) => {
  if (!(req.auth && req.auth.token && req.auth.token.admin === true)) {
    throw new HttpsError('permission-denied', 'Chỉ quản trị viên được đổi mật khẩu.');
  }
  const oldPass = String((req.data && req.data.oldPassword) || '');
  const newPass = String((req.data && req.data.newPassword) || '');
  if (newPass.length < 6) throw new HttpsError('invalid-argument', 'Mật khẩu mới phải có ít nhất 6 ký tự!');

  const snap = await db.doc('config/admin').get();
  const data = snap.exists ? (snap.data() || {}) : {};
  let oldOk = false;
  if (data.salt && data.hash) {
    oldOk = verifyPassword(oldPass, data.salt, data.hash);
  } else if (data.passHash) {
    oldOk = verifyLegacyPassHash(oldPass, data.passHash, 'meda_admin::');
  } else {
    throw new HttpsError('failed-precondition', 'Chưa thiết lập mật khẩu.');
  }
  if (!oldOk) {
    throw new HttpsError('unauthenticated', 'Mật khẩu hiện tại không đúng!');
  }

  const { salt, hash } = hashPassword(newPass);
  const passHash = sha256Pass(newPass, 'meda_admin::');
  await db.doc('config/admin').set(
    { salt, hash, passHash, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
  return { ok: true };
});

/** Đăng nhập Quầy Bếp - CHỈ cấp Custom Token { kitchen: true }, tuyệt đối KHÔNG cấp admin. */
exports.kitchenLogin = onCall(
  { cors: true },
  async (req) => {
    const pass = String((req.data && req.data.password) || '').trim();
    if (!pass) throw new HttpsError('invalid-argument', 'Thiếu mật khẩu quầy bếp.');

    const snap = await db.doc('config/kitchen').get();
    const data = snap.exists ? (snap.data() || {}) : {};
    let ok = false;

    if (data.salt && data.hash) {
      ok = verifyPassword(pass, data.salt, data.hash);
    } else if (data.passHash) {
      // Hỗ trợ passHash cũ từ Spark-mode (sha256: với tiền tố meda_kitchen::) và nâng cấp sang scrypt
      ok = verifyLegacyPassHash(pass, data.passHash, 'meda_kitchen::');
      if (ok) {
        const { salt, hash } = hashPassword(pass);
        await db.doc('config/kitchen').set(
          { salt, hash, passHash: data.passHash, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        logger.info('Đã nâng cấp mật khẩu quầy bếp từ passHash sang scrypt.');
      }
    } else {
      // Lần chạy đầu tiên: kiểm tra mật khẩu mặc định DEFAULT_KITCHEN_PASS ('bep2026')
      ok = safeEqual(pass, DEFAULT_KITCHEN_PASS);
      if (ok) {
        const { salt, hash } = hashPassword(pass);
        const passHash = sha256Pass(pass, 'meda_kitchen::');
        await db.doc('config/kitchen').set(
          { salt, hash, passHash, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        logger.info('Đã khởi tạo hash scrypt mật khẩu quầy bếp trong Firestore.');
      }
    }

    if (!ok) {
      logger.warn('Đăng nhập quầy bếp thất bại.');
      throw new HttpsError('unauthenticated', 'Sai mật khẩu quầy bếp!');
    }

    // CHỈ cấp claim kitchen: true (tuyệt đối KHÔNG có admin: true)
    const token = await auth.createCustomToken(KITCHEN_UID, { kitchen: true });
    return { token, uid: KITCHEN_UID, role: 'kitchen' };
  }
);

/** Đổi mật khẩu Quầy Bếp (chỉ admin có claim admin === true mới được phép). */
exports.kitchenChangePassword = onCall(async (req) => {
  if (!(req.auth && req.auth.token && req.auth.token.admin === true)) {
    throw new HttpsError('permission-denied', 'Chỉ quản trị viên được đổi mật khẩu quầy bếp.');
  }
  const newPass = String((req.data && req.data.newPassword) || '').trim();
  if (newPass.length < 6) {
    throw new HttpsError('invalid-argument', 'Mật khẩu quầy bếp mới phải có ít nhất 6 ký tự!');
  }

  const { salt, hash } = hashPassword(newPass);
  const passHash = sha256Pass(newPass, 'meda_kitchen::');
  await db.doc('config/kitchen').set(
    {
      salt,
      hash,
      passHash,
      password: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  logger.info('Quản trị viên đã đổi mật khẩu quầy bếp.');
  return { ok: true };
});

/* ==========================================================================
 * 2. KIỂM TRA VOUCHER & ĐẶT HÀNG  (giá + tồn kho luôn được kiểm tra ở server)
 * ========================================================================== */
exports.validateVoucher = onCall(async (req) => {
  const data = req.data || {};
  return await lookupAndEvaluateVoucher(data.code, Number(data.subtotal || 0));
});

exports.placeOrder = onCall(async (req) => {
  const data = req.data || {};

  // --- Kiểm tra dữ liệu đầu vào ---
  const itemsRaw = Array.isArray(data.items) ? data.items.slice(0, 50) : [];
  if (itemsRaw.length === 0) throw new HttpsError('invalid-argument', 'Đơn hàng không có món nào.');

  const orderMode = data.orderMode === 'ship' ? 'ship' : 'tai_cho';
  const customerName = cleanStr(data.customerName, 80);
  if (!customerName) throw new HttpsError('invalid-argument', 'Vui lòng nhập tên khách hàng.');

  let customerPhone = '';
  let customerAddress = '';
  const customerNote = cleanStr(data.customerNote, 250);
  let orderType = data.orderType === 'Mang về' ? 'Mang về' : 'Tại chỗ';
  let paymentMethod = 'qr';

  if (orderMode === 'ship') {
    customerPhone = normalizePhoneVN(data.customerPhone || '');
    customerAddress = cleanStr(data.customerAddress, 300);
    if (!isValidPhoneVN(customerPhone)) {
      throw new HttpsError('invalid-argument', 'Số điện thoại giao hàng không hợp lệ (VD: 0912345678).');
    }
    if (customerAddress.length < 5) {
      throw new HttpsError('invalid-argument', 'Vui lòng nhập đầy đủ địa chỉ giao hàng.');
    }
    paymentMethod = data.paymentMethod === 'cod' ? 'cod' : 'prepaid';
    orderType = 'Giao hàng (Ship)';
  }

  const ids = [...new Set(itemsRaw.map((i) => cleanStr(i.id, 80)).filter(Boolean))];
  const prodRefs = ids.map((id) => db.doc(`products/${id}`));
  const prodSnaps = prodRefs.length ? await db.getAll(...prodRefs) : [];
  const priceMap = new Map();
  prodSnaps.forEach((s) => { if (s.exists) priceMap.set(s.id, s.data()); });

  // --- Tính lại GIÁ từ database (trình duyệt có thể bị sửa) ---
  const items = [];
  let subtotal = 0, totalCups = 0;
  for (const raw of itemsRaw) {
    const pid = cleanStr(raw.id, 80);
    const prod = priceMap.get(pid);
    if (!prod) throw new HttpsError('failed-precondition', `Món "${cleanStr(raw.name, 60)}" không còn được bán.`);
    const qty = Math.floor(Number(raw.quantity));
    if (!Number.isFinite(qty) || qty <= 0 || qty > 99) {
      throw new HttpsError('invalid-argument', 'Số lượng không hợp lệ.');
    }
    const price = Number(prod.price) || 0;
    subtotal += price * qty;
    totalCups += qty;
    items.push({
      id: pid, name: cleanStr(prod.name, 120), price, quantity: qty,
      recipe: Array.isArray(prod.recipe) ? prod.recipe : [],
    });
  }
  if (totalCups > 99) throw new HttpsError('invalid-argument', 'Đơn quá lớn, vui lòng chia nhỏ.');
  if (subtotal <= 0) throw new HttpsError('invalid-argument', 'Tổng tiền không hợp lệ.');

  // --- Chống spam: tối đa 10 đơn / người / 10 phút ---
  if (req.auth && req.auth.uid) {
    const bucket = Math.floor(Date.now() / (10 * 60 * 1000));
    const ref = db.doc(`rateLimit/${req.auth.uid}_${bucket}`);
    const snap = await ref.get();
    if (snap.exists && Number(snap.data().n) >= 10) {
      throw new HttpsError('resource-exhausted', 'Bạn đặt hàng quá nhanh, vui lòng chờ một chút.');
    }
    await ref.set({ n: FieldValue.increment(1) }, { merge: true });
  }

  // --- Chuẩn bị danh sách nguyên liệu cần trừ & KIỂM TRA TỒN KHO TRƯỚC khi tạo đơn ---
  const usedIngMap = new Map();
  for (const it of items) {
    for (const ri of (it.recipe || [])) {
      if (!ri || !ri.ingId || Number(ri.amount) <= 0) continue;
      const prev = usedIngMap.get(ri.ingId) || 0;
      usedIngMap.set(ri.ingId, prev + Number(ri.amount) * it.quantity);
    }
  }
  const ingIds = [...usedIngMap.keys()];
  const ingRefs = ingIds.map((id) => db.doc(`inventory/${id}`));
  const ingSnaps = ingRefs.length ? await db.getAll(...ingRefs) : [];

  for (let idx = 0; idx < ingIds.length; idx++) {
    const ingId = ingIds[idx];
    const snap = ingSnaps[idx];
    const needed = usedIngMap.get(ingId) || 0;
    const ingData = (snap && snap.exists) ? snap.data() : null;
    const curQty = ingData ? (Number(ingData.quantity) || 0) : 0;
    const ingName = (ingData && ingData.name) ? ingData.name : ingId;
    const unit = (ingData && ingData.unit) ? ingData.unit : '';
    if (!ingData || curQty < needed) {
      throw new HttpsError(
        'failed-precondition',
        `Món bạn chọn không đủ nguyên liệu "${ingName}" (còn ${curQty} ${unit}, cần ${needed} ${unit}). Vui lòng điều chỉnh giỏ hàng!`
      );
    }
  }

  // --- Kiểm tra & áp dụng Voucher ---
  const rawVoucherCode = cleanStr(data.voucherCode, 40).toUpperCase();
  let voucherCode = '';
  let discountAmount = 0;
  let voucherDocExists = false;
  if (rawVoucherCode) {
    const vRes = await lookupAndEvaluateVoucher(rawVoucherCode, subtotal);
    if (!vRes.valid) {
      throw new HttpsError('failed-precondition', 'Voucher không hợp lệ: ' + (vRes.reason || 'Không thể áp dụng.'));
    }
    voucherCode = vRes.code;
    discountAmount = vRes.discount;
    voucherDocExists = Boolean(vRes.voucherDocExists);
  }
  const total = Math.max(0, subtotal - discountAmount);

  const nowMs = Date.now();
  const todayStr = dayKey(new Date(nowMs));

  // --- Cấp số thứ tự ---
  const queue = await db.runTransaction(async (tx) => {
    const ref = db.doc('config/queue');
    const snap = await tx.get(ref);
    const qData = snap.exists ? snap.data() : {};
    const isSameDay = qData.dateKey === todayStr;
    const last = Number(qData.current || qData.lastQueue) || 0;
    const next = (!isSameDay || last >= 99) ? 1 : last + 1;
    const dailyOrders = (isSameDay ? (Number(qData.dailyOrders) || 0) : 0) + 1;
    const dailyRevenue = (isSameDay ? (Number(qData.dailyRevenue) || 0) : 0) + total;
    const dailyCups = (isSameDay ? (Number(qData.dailyCups) || 0) : 0) + totalCups;
    tx.set(ref, {
      current: next,
      lastQueue: next,
      dateKey: todayStr,
      dailyOrders,
      dailyRevenue,
      dailyCups
    }, { merge: true });
    return next;
  });

  const paymentStatus = paymentMethod === 'cod'
    ? 'Chưa thanh toán (COD)'
    : (total === 0 ? 'Miễn phí (Voucher)' : 'Đã chuyển khoản / Chờ đối soát');

  const order = {
    orderId: cleanStr(data.orderId, 20) || ('MD' + Math.floor(100000 + Math.random() * 900000)),
    customerName,
    customerPhone,
    customerAddress,
    customerNote,
    orderMode,
    orderType,
    paymentMethod,
    paymentStatus,
    items,
    subtotal,
    voucherCode,
    discountAmount,
    total,
    queueNumber: queue,
    status: 'Chờ pha chế',
    createdAt: dateTimeVN(new Date(nowMs)),
    dateKey: todayStr,
    createdAtMs: nowMs,
    timestamp: FieldValue.serverTimestamp(),
    zaloNotified: false,
  };

  // --- Ghi đơn + trừ kho + cộng doanh thu + tăng lượt dùng voucher (1 batch atomic) ---
  const batch = db.batch();
  const orderRef = db.collection('orders').doc('ord_' + nowMs);
  batch.set(orderRef, order);

  ingSnaps.forEach((snap, idx) => {
    if (!snap.exists) return;
    const ingId = ingIds[idx];
    const cur = Number(snap.data().quantity) || 0;
    const next = Math.max(0, cur - (usedIngMap.get(ingId) || 0));
    batch.set(ingRefs[idx], { quantity: next }, { merge: true });
  });

  const finRef = db.doc('config/finance');
  batch.set(finRef, {
    totalRevenue: FieldValue.increment(total),
  }, { merge: true });

  if (voucherCode && voucherDocExists) {
    batch.set(db.doc(`vouchers/${voucherCode}`), {
      usedCount: FieldValue.increment(1),
    }, { merge: true });
  }

  await batch.commit();

  logger.info(`Đơn #${queue} (${orderMode}/${paymentMethod}) - ${items.length} món - ${total}đ`);
  // Gửi Zalo do Firestore trigger đảm nhiệm (onOrderCreated) -> không mất khi khách đóng tab.
  return {
    ok: true,
    queueNumber: queue,
    orderId: order.orderId,
    subtotal,
    discountAmount,
    voucherCode,
    total,
    orderMode,
    orderType,
    paymentMethod,
    paymentStatus,
  };
});

/* ==========================================================================
 * 3. TỰ ĐỘNG BÁO ĐƠN MỚI  (Firestore trigger - tức thì, 24/7)
 * ========================================================================== */
exports.onOrderCreated = onDocumentCreated(
  'orders/{orderId}',
  { secrets: [ZALO_BOT_TOKEN], retry: true },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const order = snap.data();

    // Tránh gửi trùng nếu trình duyệt POS đã gửi Zalo thành công
    if (order.zaloNotified === true) {
      logger.info(`Đơn ${event.params.orderId} đã được báo Zalo từ POS, bỏ qua.`);
      return;
    }

    try {
      const todayStr = order.dateKey || dayKey();
      const [cfg, stock, todayOrders] = await Promise.all([
        getZaloConfig(),
        loadStock(),
        getDailyOrders(todayStr)
      ]);

      let dailyRevenue = 0, dailyCups = 0;
      todayOrders.forEach((o) => {
        dailyRevenue += Number(o.total) || 0;
        (Array.isArray(o.items) ? o.items : []).forEach((it) => {
          dailyCups += Number(it.quantity) || 0;
        });
      });
      const dailyStats = {
        dailyOrders: Math.max(1, todayOrders.length),
        dailyRevenue: Math.max(Number(order.total) || 0, dailyRevenue),
        dailyCups: Math.max(1, dailyCups)
      };

      const msg = buildNewOrderMessage(order, stock, dailyStats);
      await db.doc('config/zalo').set({
        lastOrderMessage: msg,
        lastOrderSentAt: Date.now()
      }, { merge: true });

      if (!cfg.enableAuto || !cfg.notifyOrderDaily) return;

      const res = await sendZalo(msg);
      if (!res.ok) {
        logger.warn(`Đơn ${event.params.orderId}: gửi Zalo thất bại - ${res.reason}`);
      } else {
        await db.doc(`orders/${event.params.orderId}`).set({
          zaloNotified: true,
          zaloNotifiedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        logger.info(`Đã báo đơn #${order.queueNumber} qua Zalo.`);
      }
    } catch (e) {
      logger.error('onOrderCreated lỗi', e);
      throw e;   // để Firestore retry
    }
  }
);

/* ==========================================================================
 * 4. LỊCH BÁO CÁO CUỐI NGÀY  (mỗi 15 phút - tự gửi + tự gửi bù)
 * ========================================================================== */
exports.dailyReportScheduler = onSchedule(
  { schedule: 'every 15 minutes', timeZone: TZ, secrets: [ZALO_BOT_TOKEN], retryCount: 2 },
  async () => {
    const cfg = await getZaloConfig();
    if (!cfg.enableAuto || !cfg.autoDailySummary) return;

    const today = dayKey();
    const hour = hourNow();
    const lastSent = cfg.lastDailySummaryDate || '';
    if (lastSent === today) return;                 // hôm nay đã gửi rồi

    const ordersSnap = await db.collection('orders').get();
    const orders = ordersSnap.docs.map((d) => d.data());

    // --- Gửi bù: các ngày đã qua mà chưa từng có báo cáo ---
    const missed = [];
    for (let i = 1; i <= 3; i++) {
      const key = dayKeyOffset(i);
      if (key === lastSent) break;
      if (orders.some((o) => o.createdAt && String(o.createdAt).includes(key))) missed.push(key);
    }

    for (const key of missed) {
      const report = await buildDailyReport(key);
      const res = await sendZalo(report.text);
      if (!res.ok) { logger.warn(`Gửi bù ${key} thất bại: ${res.reason}`); return; }
      await db.doc('config/zalo').set(
        { lastDailySummaryDate: key, lastDailySummaryAt: Date.now() }, { merge: true }
      );
      logger.info(`Đã gửi bù báo cáo ngày ${key}.`);
    }

    // --- Báo cáo hôm nay, chỉ khi đã tới giờ hẹn ---
    if (hour < cfg.summaryHour) return;
    const report = await buildDailyReport(today);
    const res = await sendZalo(report.text);
    if (!res.ok) { logger.warn(`Báo cáo ${today} thất bại: ${res.reason}`); return; }

    await db.doc('config/zalo').set(
      { lastDailySummaryDate: today, lastDailySummaryAt: Date.now() }, { merge: true }
    );
    logger.info(`Đã gửi báo cáo ngày ${today}.`);
  }
);

/* ==========================================================================
 * 5. LỊCH CẢNH BÁO KHO  (mỗi 30 phút, chống spam 6 giờ)
 * ========================================================================== */
exports.stockAlertScheduler = onSchedule(
  { schedule: 'every 30 minutes', timeZone: TZ, secrets: [ZALO_BOT_TOKEN], retryCount: 1 },
  async () => {
    const cfg = await getZaloConfig();
    if (!cfg.enableAuto) return;
    if (!cfg.notifyLowStock && !cfg.notifyOutProduct) return;

    const stock = await loadStock();
    const report = buildStockReport(stock);
    if (!report.hasAlert) return;

    const ref = db.doc('system/lastStockAlert');
    const snap = await ref.get();
    const lastSig = snap.exists ? snap.data().signature : '';
    const lastAt = snap.exists ? Number(snap.data().at) || 0 : 0;

    // Tình trạng không đổi và vừa báo -> im
    if (lastSig === report.signature && Date.now() - lastAt < 6 * 60 * 60 * 1000) return;

    const res = await sendZalo(report.text);
    if (!res.ok) { logger.warn(`Cảnh báo kho thất bại: ${res.reason}`); return; }
    await ref.set({ signature: report.signature, at: Date.now() }, { merge: true });
    logger.info('Đã gửi cảnh báo kho.');
  }
);

/* ==========================================================================
 * 6. API CHO TRANG QUẢN TRỊ
 * ========================================================================== */
function requireAdmin(req) {
  if (!(req.auth && req.auth.token && req.auth.token.admin === true)) {
    throw new HttpsError('permission-denied', 'Vui lòng đăng nhập quản trị.');
  }
}

exports.getZaloConfig = onCall(async (req) => {
  requireAdmin(req);
  return publicZaloConfig(await getZaloConfig());
});

exports.saveZaloConfig = onCall(async (req) => {
  requireAdmin(req);
  const d = req.data || {};
  const patch = {
    mode: ['zalo_bot', 'webhook', 'zalo_oa'].includes(d.mode) ? d.mode : 'zalo_bot',
    botChatId: cleanStr(d.botChatId, 120),
    webhookUrl: cleanStr(d.webhookUrl, 500),
    oaAccessToken: cleanStr(d.oaAccessToken, 500),
    oaRecipientId: cleanStr(d.oaRecipientId, 120),
    corsProxy: cleanStr(d.corsProxy, 500),
    phone: cleanStr(d.phone, 30),
    enableAuto: d.enableAuto !== false,
    notifyLowStock: d.notifyLowStock !== false,
    notifyOutProduct: d.notifyOutProduct !== false,
    notifyOrderDaily: d.notifyOrderDaily !== false,
    autoDailySummary: d.autoDailySummary !== false,
    summaryHour: Math.min(23, Math.max(0, Number(d.summaryHour) || 21)),
  };
  await db.doc('config/zalo').set(patch, { merge: true });
  // Dọn Token cũ nằm nhầm trong config/zalo nếu có
  await db.doc('config/zalo').set({ botToken: FieldValue.delete() }, { merge: true });
  return { ok: true, config: publicZaloConfig(await getZaloConfig()) };
});

/** Lưu Token Bot. Token KHÔNG bao giờ được gửi lại xuống trình duyệt. */
exports.setZaloToken = onCall(async (req) => {
  requireAdmin(req);
  const token = cleanStr((req.data || {}).token, 300);
  if (!token) throw new HttpsError('invalid-argument', 'Token không được để trống.');
  await db.doc('config/zaloToken').set(
    { token, updatedAt: FieldValue.serverTimestamp() }, { merge: true }
  );
  return { ok: true, botTokenSet: true };
});

/** Lấy tin nhắn mới từ Bot (dùng để tìm Chat ID nhận báo cáo). */
exports.zaloFetchUpdates = onCall(
  { secrets: [ZALO_BOT_TOKEN], timeoutSeconds: 60, cors: true },
  async (req) => {
    requireAdmin(req);
    const timeout = Math.min(30, Math.max(0, Number(req.data && req.data.timeout) || 5));
    const token = await getZaloSecret();
    if (!token) throw new HttpsError('failed-precondition', 'Chưa cấu hình Token Zalo Bot.');

    const url = `https://bot-api.zapps.me/bot${token}/getUpdates?timeout=${timeout}`;
    let data;
    try {
      const res = await fetch(url, { method: 'GET' });
      data = await res.json().catch(() => null);
    } catch (e) {
      throw new HttpsError('unavailable', 'Không gọi được Zalo Bot: ' + (e.message || e));
    }
    if (!data) throw new HttpsError('unavailable', 'Zalo Bot trả về dữ liệu không đọc được.');

    const found = extractChatIdDeep(data.result != null ? data.result : data);
    return { ok: true, found: found || null };
  }
);

/** Tìm đệ quy Chat ID trong mọi cấu trúc JSON của Zalo Bot API. */
function extractChatIdDeep(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.chat && (obj.chat.id || obj.chat.chat_id)) {
    return {
      id: String(obj.chat.id || obj.chat.chat_id),
      name: (obj.from && (obj.from.display_name || obj.from.first_name || obj.from.name)) || obj.chat.title || ''
    };
  }
  if (obj.sender && obj.sender.id) return { id: String(obj.sender.id), name: obj.sender.name || '' };
  if (obj.from && obj.from.id) return { id: String(obj.from.id), name: obj.from.display_name || obj.from.name || '' };
  if (obj.chat_id) return { id: String(obj.chat_id), name: '' };
  if (Array.isArray(obj)) {
    for (let i = obj.length - 1; i >= 0; i--) {
      const hit = extractChatIdDeep(obj[i]);
      if (hit) return hit;
    }
  } else {
    for (const key of Object.keys(obj)) {
      if (key === 'ok' || key === 'error_code') continue;
      const hit = extractChatIdDeep(obj[key]);
      if (hit) return hit;
    }
  }
  return null;
}

/** Gửi tin nhắn Zalo kiểm tra từ trang quản trị. */
exports.zaloTest = onCall(async (req) => {
  requireAdmin(req);
  return sendZalo(
    `🔔 [${SHOP.toUpperCase()}] TEST KẾT NỐI ZALO THÀNH CÔNG!\n` +
    `🕒 ${new Date().toLocaleString('vi-VN')}\n` +
    `✅ Hệ thống đã tự động đẩy:\n1. Đơn mới\n2. Hết nguyên liệu\n` +
    `3. Hết món\n4. Báo cáo chi tiết cuối ngày`
  );
});

exports.zaloPushReport = onCall(async (req) => {
  requireAdmin(req);
  const date = req.data && req.data.date ? cleanStr(req.data.date, 10) : dayKey();
  const report = await buildDailyReport(date);
  const res = await sendZalo(report.text);
  if (res.ok && date === dayKey()) {
    await db.doc('config/zalo').set(
      { lastDailySummaryDate: date, lastDailySummaryAt: Date.now() }, { merge: true }
    );
  }
  return res;
});

exports.zaloPushStock = onCall(async (req) => {
  requireAdmin(req);
  const stock = await loadStock();
  const res = await sendZalo(buildStockReport(stock).text);
  if (res.ok) {
    const r = buildStockReport(stock);
    await db.doc('system/lastStockAlert').set({ signature: r.signature, at: Date.now() }, { merge: true });
  }
  return res;
});

/** Chạy tay toàn bộ tác vụ tự động (dùng để kiểm tra sau khi deploy). */
exports.runAutomationNow = onCall(
  { secrets: [ZALO_BOT_TOKEN] },
  async (req) => {
    requireAdmin(req);
    const cfg = await getZaloConfig();
    const today = dayKey();
    const out = { today, summaryHour: cfg.summaryHour, nowHour: hourNow(), sent: [], errors: [] };

    const stock = await loadStock();
    const sr = await sendZalo(buildStockReport(stock).text);
    (sr.ok ? out.sent : out.errors).push(`báo cáo kho: ${sr.ok ? 'OK' : sr.reason}`);

    if (hourNow() >= cfg.summaryHour) {
      const rep = await buildDailyReport(today);
      const rr = await sendZalo(rep.text);
      if (rr.ok) {
        await db.doc('config/zalo').set(
          { lastDailySummaryDate: today, lastDailySummaryAt: Date.now() }, { merge: true }
        );
        out.sent.push(`báo cáo ${today}: OK`);
      } else out.errors.push(`báo cáo ${today}: ${rr.reason}`);
    } else {
      out.errors.push(`chưa tới giờ ${cfg.summaryHour}:00 nên chưa gửi báo cáo ngày.`);
    }
    return out;
  }
);

/** Ping kiểm tra server còn sống (không cần quyền admin). */
exports.health = onRequest((req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json({ ok: true, service: 'meda-zalo', time: new Date().toISOString() });
});