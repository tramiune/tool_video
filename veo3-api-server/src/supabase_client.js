require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const { logger } = require('./utils');

// Nạp danh sách di trú active subscriptions từ Firebase cũ
let MIGRATION_SUBS_MAP = {};
try {
  const migPath = path.resolve(__dirname, '../active_subs_migration.json');
  if (fs.existsSync(migPath)) {
    const list = JSON.parse(fs.readFileSync(migPath, 'utf8'));
    for (const item of list) {
      if (item.email) {
        MIGRATION_SUBS_MAP[item.email.toLowerCase().trim()] = item;
      }
    }
    logger.info(`[Supabase] Loaded ${Object.keys(MIGRATION_SUBS_MAP).length} legacy active subscriptions for auto-claim.`);
  }
} catch (e) {
  logger.warn('[Supabase] Failed to load active_subs_migration.json:', e.message);
}

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://omqyvuwdyqpolvxbntru.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_SERVICE_ROLE_KEY) {
  logger.warn('[Supabase] Warning: SUPABASE_SERVICE_ROLE_KEY is not defined in .env');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY || '', {
  auth: {
    autoRefreshToken: false,
    persistSession: false
  }
});

const ADMIN_EMAILS = ['traderfinn0312@gmail.com'];

const ULTRA_5X_PACKAGE_IDS = [
  'ultra_999k'
];

const DRAMA_PACKAGE_IDS = [
  'ultra_999k',
  'master_499k',
  'drama_500k',
  'vip_399k'
];

const PROMPT_199K_PACKAGE_IDS = [
  'premium_169k',
  'premium_199k',
  'pro_299k',
  'vip_399k',
  'master_499k',
  'drama_500k',
  'pro_499k',
  'master_899k',
  'ultra_999k'
];

const NO_WATERMARK_PACKAGE_IDS = [
  'pro_299k',
  'vip_399k',
  'master_499k',
  'drama_500k',
  'ultra_999k',
  'hocvien_package',
  'hocvien'
];

const ALL_MONTHLY_PACKAGE_IDS = [
  'basic_69k',
  'standard_99k',
  'premium_169k',
  'premium_199k',
  'pro_299k',
  'vip_399k',
  'master_499k',
  'drama_500k',
  'ultra_999k',
  'hocvien_package',
  'hocvien'
];

const PACKAGE_TIER_RANK = {
  free: 0,
  hocvien: 1,
  hocvien_package: 1,
  basic_69k: 1,
  standard_99k: 1,
  premium_169k: 2,
  premium_199k: 2,
  pro_299k: 3,
  vip_399k: 4,
  master_499k: 4,
  drama_500k: 4,
  pro_499k: 4,
  master_899k: 4,
  ultra_999k: 5
};

/**
 * Xác thực Bearer token được cấp bởi Supabase Auth
 * @param {string} token - JWT access token
 * @returns {Promise<{uid: string, email: string, user_metadata: object}|null>}
 */
async function verifySupabaseToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data || !data.user) {
      return null;
    }
    return {
      uid: data.user.id,
      email: data.user.email || '',
      user_metadata: data.user.user_metadata || {}
    };
  } catch (err) {
    logger.error('[Supabase Auth] verifyToken error:', err.message);
    return null;
  }
}

/**
 * Kiểm tra gói cước người dùng từ bảng topups trên Supabase
 * Đồng bộ với logic gói 30 ngày của aquaai.vn
 * @param {string} userId - Supabase user UUID
 * @param {string} email - Email của user
 */
async function getSupabaseUserSubscription(userId, email = '') {
  const normEmail = String(email || '').toLowerCase().trim();
  const isAdmin = ADMIN_EMAILS.includes(normEmail);

  if (isAdmin) {
    return {
      isAdmin: true,
      isSuperAdmin: true,
      hasUltra5xAccess: true,
      hasDramaVideoAccess: true,
      hasPromptToolAccess: true,
      hasMonthlySubAccess: true,
      noWatermark: true,
      maxConcurrentStreams: 5,
      tier: 'admin',
      activePackage: null
    };
  }

  const cleanUserId = String(userId || '').trim().replace(/^aqua_(?:food_|fashion_)?/, '');
  const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanUserId);
  if (!isValidUuid && !normEmail) {
    return {
      isAdmin: false,
      isSuperAdmin: false,
      hasUltra5xAccess: false,
      hasDramaVideoAccess: false,
      hasMonthlySubAccess: false,
      noWatermark: false,
      maxConcurrentStreams: 1,
      tier: 'free',
      activePackage: null
    };
  }

  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    let topups = [];
    let error = null;
    if (isValidUuid) {
      const res = await supabase
        .from('topups')
        .select('id, package_id, package_name, created_at, status')
        .eq('user_id', cleanUserId)
        .eq('status', 'success')
        .in('package_id', ALL_MONTHLY_PACKAGE_IDS)
        .gte('created_at', thirtyDaysAgo)
        .order('created_at', { ascending: false });
      topups = res.data || [];
      error = res.error;
    }

    if (error) {
      logger.error('[Supabase] Error fetching user subscription:', error.message);
      return {
        isAdmin: false,
        isSuperAdmin: false,
        hasDramaVideoAccess: false,
        hasMonthlySubAccess: false,
        noWatermark: false,
        tier: 'free',
        activePackage: null
      };
    }

    if (!topups || topups.length === 0) {
      // Kiểm tra danh sách di trú từ Firebase cũ (Auto-claim cho user chuyển từ Firebase sang Supabase)
      if (isValidUuid && normEmail && MIGRATION_SUBS_MAP[normEmail]) {
        const legacySub = MIGRATION_SUBS_MAP[normEmail];
        let createdAtIso = new Date().toISOString();
        if (legacySub.expiryDate && legacySub.tier !== 'hocvien') {
          const remainingMs = Number(legacySub.expiryDate) - Date.now();
          if (remainingMs > 0) {
            const usedMs = (30 * 24 * 60 * 60 * 1000) - remainingMs;
            createdAtIso = new Date(Date.now() - Math.max(0, usedMs)).toISOString();
          }
        }
        try {
          await supabase.from('topups').insert({
            user_id: cleanUserId,
            package_id: legacySub.tier,
            package_name: `Gói ${legacySub.tier} (Meo3 Migration)`,
            amount: 0,
            coins: 0,
            transfer_content: `MIGRATION_${normEmail.split('@')[0].toUpperCase()}`,
            status: 'success',
            created_at: createdAtIso,
            app: 'meo3'
          });
          logger.success(`[Migration Auto-Claim] Granted ${legacySub.tier} to ${normEmail} (${userId})`);
          // Gọi đệ quy lại để lấy subscription object hoàn chỉnh
          delete MIGRATION_SUBS_MAP[normEmail]; // Tránh gọi lặp lại
          return getSupabaseUserSubscription(userId, normEmail);
        } catch (mErr) {
          logger.error(`[Migration Auto-Claim] Error for ${normEmail}:`, mErr.message);
        }
      }

      return {
        isAdmin: false,
        isSuperAdmin: false,
        hasDramaVideoAccess: false,
        hasMonthlySubAccess: false,
        noWatermark: false,
        tier: 'free',
        activePackage: null
      };
    }

    // Chọn gói có cấp bậc cao nhất đang còn hạn trong 30 ngày (ưu tiên gói mới nhất nếu cùng cấp)
    let bestTopup = topups[0];
    let bestRank = PACKAGE_TIER_RANK[bestTopup.package_id] || 0;
    for (const t of topups) {
      const r = PACKAGE_TIER_RANK[t.package_id] || 0;
      if (r > bestRank) {
        bestRank = r;
        bestTopup = t;
      }
    }
    const pkgId = bestTopup.package_id;

    const hasUltra5xAccess = topups.some(t => ULTRA_5X_PACKAGE_IDS.includes(t.package_id));
    const hasDramaVideoAccess = hasUltra5xAccess || topups.some(t => DRAMA_PACKAGE_IDS.includes(t.package_id));
    const hasPromptToolAccess = hasDramaVideoAccess || topups.some(t => PROMPT_199K_PACKAGE_IDS.includes(t.package_id));
    const noWatermark = hasUltra5xAccess || topups.some(t => NO_WATERMARK_PACKAGE_IDS.includes(t.package_id));
    const hasMonthlySubAccess = hasUltra5xAccess || topups.some(t => ALL_MONTHLY_PACKAGE_IDS.includes(t.package_id));

    return {
      isAdmin: false,
      isSuperAdmin: false,
      hasUltra5xAccess,
      hasDramaVideoAccess,
      hasPromptToolAccess,
      hasMonthlySubAccess,
      noWatermark,
      maxConcurrentStreams: hasUltra5xAccess ? 5 : 1,
      tier: pkgId,
      activePackage: bestTopup
    };
  } catch (err) {
    logger.error('[Supabase] getSupabaseUserSubscription error:', err.message);
    return {
      isAdmin: false,
      isSuperAdmin: false,
      hasDramaVideoAccess: false,
      hasMonthlySubAccess: false,
      noWatermark: false,
      tier: 'free',
      activePackage: null
    };
  }
}

/**
 * Đảm bảo hồ sơ người dùng tồn tại trong bảng profiles
 */
async function ensureSupabaseProfile(userId, email, fullName = '', avatarUrl = '') {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, email, credits')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      logger.error('[Supabase] ensureProfile check error:', error.message);
      return;
    }

    if (!data) {
      await supabase.from('profiles').insert({
        id: userId,
        email: email || '',
        full_name: fullName || '',
        avatar_url: avatarUrl || '',
        credits: 10, // Tặng 10 coin ban đầu giống aquaai
        created_at: new Date().toISOString()
      });
      logger.success(`[Supabase] Created new profile for user ${email} (${userId})`);
    }
  } catch (err) {
    logger.error('[Supabase] ensureSupabaseProfile exception:', err.message);
  }
}

/**
 * Xử lý webhook thanh toán từ Casso cho bảng topups của Supabase
 * @param {object} param0
 * @param {string} param0.paymentCode - Mã dạng VE123456
 * @param {number} param0.amount - Số tiền thực nhận
 * @param {string} param0.description - Nội dung giao dịch
 */
async function processSupabasePayment({ paymentCode, amount, description = '' }) {
  if (!paymentCode) return { success: false, reason: 'No payment code' };

  try {
    // 1. Tìm đơn topup tương ứng trong Supabase
    const { data: topups, error: topupErr } = await supabase
      .from('topups')
      .select('id, user_id, package_id, package_name, amount, status, created_at')
      .eq('transfer_content', paymentCode)
      .order('created_at', { ascending: false })
      .limit(1);

    if (topupErr) {
      logger.error(`[Supabase Payment] Query error for ${paymentCode}:`, topupErr.message);
    }

    const topup = (topups && topups.length > 0) ? topups[0] : null;

    if (topup) {
      if (topup.status === 'success') {
        logger.info(`[Supabase Payment] ${paymentCode} already processed (status=success), skipping duplicate webhook.`);
        return { success: false, alreadyProcessed: true, reason: 'Already processed' };
      }

      const expectedAmount = Number(topup.amount || 0);
      const receivedAmount = Number(amount || 0);

      if (receivedAmount < expectedAmount) {
        logger.warn(`[Supabase Payment] Amount mismatch for ${paymentCode}! Expected ${expectedAmount}, got ${receivedAmount}`);
        return { success: false, reason: 'Amount mismatch', expectedAmount, receivedAmount, topup };
      }

      // Kích hoạt giao dịch thành công trên Supabase
      const { error: updErr } = await supabase
        .from('topups')
        .update({
          status: 'success',
          amount: receivedAmount,
          created_at: new Date().toISOString()
        })
        .eq('id', topup.id);

      if (updErr) {
        logger.error(`[Supabase Payment] Update error for ${paymentCode}:`, updErr.message);
        return { success: false, error: updErr.message };
      }

      logger.success(`[Supabase Payment] Successfully activated ${topup.package_id} for user ${topup.user_id} via ${paymentCode}!`);

      let userEmail = '';
      try {
        const { data: prof } = await supabase.from('profiles').select('email').eq('id', topup.user_id).maybeSingle();
        if (prof && prof.email) userEmail = prof.email;
      } catch (e) {}

      return {
        success: true,
        userId: topup.user_id,
        tier: topup.package_id,
        amount: receivedAmount,
        email: userEmail,
        isSupabase: true
      };
    }

    return { success: false, reason: 'Not found in Supabase topups' };
  } catch (err) {
    logger.error(`[Supabase Payment] Exception for ${paymentCode}:`, err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Ghi nhận thanh toán vào Supabase khi kích hoạt từ Firestore fallback
 */
async function recordClaimedPaymentToSupabase({ userId, tier, amount, code, email = '' }) {
  try {
    await ensureSupabaseProfile(userId, email);

    const { error } = await supabase.from('topups').insert({
      user_id: userId,
      package_id: tier,
      package_name: `Gói ${tier}`,
      amount: Number(amount || 0),
      coins: 0,
      transfer_content: code,
      status: 'success',
      created_at: new Date().toISOString(),
      app: 'meo3'
    });
    if (error) {
      logger.error('[Supabase Payment] recordClaimedPaymentToSupabase error:', error.message);
    } else {
      logger.success(`[Supabase Payment] Synced payment to Supabase for ${userId} (${tier})`);
    }
  } catch (err) {
    logger.error('[Supabase Payment] recordClaimedPaymentToSupabase exception:', err.message);
  }
}

module.exports = {
  supabase,
  verifySupabaseToken,
  getSupabaseUserSubscription,
  ensureSupabaseProfile,
  processSupabasePayment,
  recordClaimedPaymentToSupabase,
  ULTRA_5X_PACKAGE_IDS,
  DRAMA_PACKAGE_IDS,
  ALL_MONTHLY_PACKAGE_IDS,
  NO_WATERMARK_PACKAGE_IDS,
  ADMIN_EMAILS
};
