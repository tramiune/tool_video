let _supabaseModule = null;
function getSupabaseModule() {
  if (!_supabaseModule) {
    try {
      _supabaseModule = require('./supabase_client');
    } catch (_) {}
  }
  return _supabaseModule;
}

const VIDEO_LIMITS_BY_TIER = Object.freeze({
  free: 1,
  hocvien: 1,
  basic_69k: 1,
  standard_99k: 1,
  premium_169k: 1,
  premium_199k: 1,
  pro_299k: 1,
  vip_399k: 1,
  master_499k: 1,
  drama_500k: 1,
  master_899k: 1,
  ultra_999k: 5,
  admin: 5
});

class UserVideoLimitProvider {
  constructor({ db, ttlMs = 2 * 60 * 1000, now = () => Date.now(), logger = null }) {
    this.db = db;
    this.ttlMs = ttlMs;
    this.now = now;
    this.logger = logger;
    this.cache = new Map();
    this.pendingReads = new Map();
    this.versions = new Map();
  }

  async getLimit(userId) {
    if (!userId || userId === 'anonymous') return VIDEO_LIMITS_BY_TIER.free;
    if (String(userId).startsWith('__ultra5x_')) return VIDEO_LIMITS_BY_TIER.ultra_999k;
    const cacheKey = String(userId).trim().replace(/^aqua_(?:food_|fashion_)?/, '') || String(userId);

    const now = this.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.limit;
    if (this.pendingReads.has(cacheKey)) return this.pendingReads.get(cacheKey);

    const version = this.versions.get(cacheKey) || 0;
    const pending = this.loadLimit(cacheKey, now, version);
    pending.finally(() => {
      if (this.pendingReads.get(cacheKey) === pending) this.pendingReads.delete(cacheKey);
    });
    this.pendingReads.set(cacheKey, pending);
    return pending;
  }

  async loadLimit(userId, now, version) {
    try {
      let data = null;
      const supa = getSupabaseModule();
      if (supa) {
        try {
          const sub = await supa.getSupabaseUserSubscription(userId);
          if (sub && (sub.isAdmin || sub.hasUltra5xAccess || (sub.tier && sub.tier !== 'free'))) {
            data = {
              tier: sub.hasUltra5xAccess ? 'ultra_999k' : sub.tier,
              isAdmin: sub.isAdmin,
              hasUltra5xAccess: Boolean(sub.hasUltra5xAccess),
              expiryDate: Date.now() + 24 * 60 * 60 * 1000
            };
          }
        } catch (_) {}
      }
      if (!data && this.db) {
        try {
          const cleanUid = String(userId || '').trim().replace(/^aqua_(?:food_|fashion_)?/, '');
          if (cleanUid) {
            const doc = await this.db.collection('users').doc(cleanUid).get();
            if (doc.exists) data = doc.data() || {};
          }
        } catch (_) {}
      }
      if (!data) data = {};

      // Admin users & Ultra 5x users -> 5 concurrent streams
      if (data.isAdmin === true) {
        const expiresAt = Date.now() + this.ttlMs;
        this.cache.set(userId, { tier: 'admin', limit: VIDEO_LIMITS_BY_TIER.admin, expiresAt });
        return VIDEO_LIMITS_BY_TIER.admin;
      }
      const expiryDate = typeof data.expiryDate?.toMillis === 'function'
        ? data.expiryDate.toMillis()
        : Number(data.expiryDate || 0);
      const isActiveSub = !expiryDate || expiryDate > now;
      if (data.hasUltra5xAccess === true || (data.tier === 'ultra_999k' && isActiveSub)) {
        const expiresAt = expiryDate > now ? Math.min(now + this.ttlMs, expiryDate) : now + this.ttlMs;
        if ((this.versions.get(userId) || 0) !== version) return this.getLimit(userId);
        this.cache.set(userId, { tier: 'ultra_999k', limit: VIDEO_LIMITS_BY_TIER.ultra_999k, expiresAt });
        return VIDEO_LIMITS_BY_TIER.ultra_999k;
      }
      const tier = data.tier === 'free' || (expiryDate > now && VIDEO_LIMITS_BY_TIER[data.tier]) ? data.tier : 'free';
      const limit = VIDEO_LIMITS_BY_TIER[tier] || VIDEO_LIMITS_BY_TIER.free;
      const expiresAt = expiryDate > now ? Math.min(now + this.ttlMs, expiryDate) : now + this.ttlMs;
      if ((this.versions.get(userId) || 0) !== version) return this.getLimit(userId);
      this.cache.set(userId, { tier, limit, expiresAt });
      return limit;
    } catch (error) {
      this.logger?.warn?.(`[Video] Could not load tier for ${userId}; using 1 stream: ${error.message}`);
      if ((this.versions.get(userId) || 0) !== version) return this.getLimit(userId);
      this.cache.set(userId, {
        tier: 'free',
        limit: VIDEO_LIMITS_BY_TIER.free,
        expiresAt: now + Math.min(this.ttlMs, 30 * 1000)
      });
      return VIDEO_LIMITS_BY_TIER.free;
    }
  }

  invalidate(userId) {
    const cacheKey = String(userId || '').trim().replace(/^aqua_(?:food_|fashion_)?/, '') || String(userId || '');
    this.cache.delete(cacheKey);
    this.pendingReads.delete(cacheKey);
    this.versions.set(cacheKey, (this.versions.get(cacheKey) || 0) + 1);
  }
}

class PerUserVideoScheduler {
  constructor({ globalLimit, getUserId, getUserLimit, runTask, onError = () => {}, delayMs = 1000 }) {
    this.globalLimit = Math.max(1, Number(globalLimit) || 1);
    this.getUserId = getUserId;
    this.getUserLimit = getUserLimit;
    this.runTask = runTask;
    this.onError = onError;
    this.delayMs = delayMs;
    this.queue = [];
    this.queuedIds = new Set();
    this.activeIds = new Set();
    this.rerunIds = new Set();
    this.activeByUser = new Map();
    this.draining = false;
    this.pendingDrain = false;
  }

  get activeCount() {
    return this.activeIds.size;
  }

  get queuedCount() {
    return this.queue.length;
  }

  activeForUser(userId) {
    return this.activeByUser.get(userId) || 0;
  }

  enqueue(taskId) {
    if (!taskId || this.queuedIds.has(taskId) || this.rerunIds.has(taskId)) return false;
    if (this.activeIds.has(taskId)) {
      this.rerunIds.add(taskId);
      return true;
    }
    this.queue.push(taskId);
    this.queuedIds.add(taskId);
    this.scheduleDrain();
    return true;
  }

  scheduleDrain() {
    if (this.draining) {
      this.pendingDrain = true;
      return;
    }
    void this.drain().catch(error => this.onError(error, null));
  }

  async drain() {
    if (this.draining) {
      this.pendingDrain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.pendingDrain = false;
        while (this.activeCount < this.globalLimit && this.queue.length > 0) {
          const selection = await this.findEligibleTask();
          if (!selection) break;

          const [taskId] = this.queue.splice(selection.index, 1);
          this.queuedIds.delete(taskId);
          this.activeIds.add(taskId);
          this.activeByUser.set(selection.userId, this.activeForUser(selection.userId) + 1);

          // Run the task concurrently
          Promise.resolve()
            .then(() => this.runTask(taskId))
            .catch(error => this.onError(error, taskId))
            .finally(() => {
              this.activeIds.delete(taskId);
              const remaining = this.activeForUser(selection.userId) - 1;
              if (remaining > 0) this.activeByUser.set(selection.userId, remaining);
              else this.activeByUser.delete(selection.userId);
              if (this.rerunIds.delete(taskId) && !this.queuedIds.has(taskId)) {
                this.queue.push(taskId);
                this.queuedIds.add(taskId);
              }
              this.scheduleDrain();
            });

          // Small stagger between dispatches when more tasks are waiting
          if (this.delayMs > 0 && this.queue.length > 0 && this.activeCount < this.globalLimit) {
            await new Promise(resolve => setTimeout(resolve, this.delayMs));
          }
        }
      } while (this.pendingDrain && this.activeCount < this.globalLimit && this.queue.length > 0);
    } finally {
      this.draining = false;
    }
  }

  async findEligibleTask() {
    let fallbackSelection = null;
    for (let index = 0; index < this.queue.length; index++) {
      const taskId = this.queue[index];
      const userId = this.getUserId(taskId) || 'anonymous';
      let userLimit = VIDEO_LIMITS_BY_TIER.free;
      try {
        userLimit = Math.max(1, Number(await this.getUserLimit(userId)) || 1);
      } catch (error) {
        this.onError(error, taskId);
      }
      if (this.activeForUser(userId) < userLimit) {
        // Ưu tiên hàng đợi cho gói Ultra 5x (userLimit >= 5) lên trước gói thường
        if (userLimit >= 5) {
          return { index, userId };
        }
        if (!fallbackSelection) {
          fallbackSelection = { index, userId };
        }
      }
    }
    return fallbackSelection;
  }
}

module.exports = {
  VIDEO_LIMITS_BY_TIER,
  UserVideoLimitProvider,
  PerUserVideoScheduler
};
