import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

if (typeof process.loadEnvFile === 'function' && fs.existsSync('.env')) {
  try {
    process.loadEnvFile();
  } catch (e) {
    console.warn('[env] Gagal memuat .env:', e.message);
  }
}

import Anthropic from '@anthropic-ai/sdk';
import { getMarketScan, reconcileWithUniverse } from './lib/providers/tradingview-scanner-client.js';
import {
  loadBaseUniverse,
  fetchYahooQuote,
  fetchYahooHistory,
  getYahooCrumb,
  computeStockSignal,
  computeStockSignalBatch,
  runStrategyBacktest,
  runAllStrategiesBacktest,
  STRATEGY_DEFINITIONS,
  getIdxMarketSummary,
  getIdxIndexQuote,
  getIdxCalendarData,
  getUniverseOpportunityRadar,
  warmRadarFundamentalsRotating,
  generateUnifiedScreener,
  generateScreenerConsensus,
  runUnifiedScreenerBacktest,
  logTodaysUnifiedScreenerSignals,
  getScreenerSignalLogSummary,
  getScreenerCalibrationReport,
  logTodaysConsensusSignals,
  getConsensusSignalLogSummary,
  warmTechnicalRotating,
  getUniverseAccumulationDistribution,
  getUniverseAccumulationDistributionRange,
  getTransactionFlowVisualizer,
  generateBrokerSummary,
  getBrokerSummaryByBroker,
  getStockBandarFlowPillar,
  generateBandarMovementData,
  generateShareholderComposition,
  generateSectorRotation,
  generateMasterScreener,
  fetchIdxStockScreener,
  fetchIdxSpecialNotations,
  IDX_SPECIAL_NOTATION_DICT,
  IDX_BROKERS,
  generateTradingHypothesis,
  generateExitHypothesis,
  generateFinancialStatementSummary,
  assessDataQuality,
  getDataQualityTelemetry,
  classifyMarketRegime
} from './lib/idx-data-engine.js';
import { getQuotaUsage, getMetricsToday, MONTHLY_QUOTA, checkInvezgoLiveStatus, fetchInvezgoOrderBook, fetchInvezgoNews, fetchInvezgoDisclosure, analyzeInvezgoDisclosures, fetchInvezgoSectorStalker } from './lib/invezgo-client.js';
import { runStrategyForUniverse, warmStrategyEngineRotating, getLatestStrategyEngineSignals, getDailyTopPicks, getStrategyEngineDailyStats } from './lib/engine/strategy/StrategyEngine.js';
import { listStrategies } from './lib/engine/strategy/StrategyRegistry.js';
import { runAutonomousMarketCycle, loadAutonomousAccountState, isIdxMarketOpen } from './lib/engine/autonomous-runner.js';
import { getHypothesisCatalog, saveHypothesisCatalog, evaluateHypothesisStatistically } from './lib/engine/hypothesis-lab.js';
import { logAuthMismatchTelemetry, enforceIdentityStage2, verifySupabaseSession, verifySupabaseToken, isStage2Enforced, claimedIdentityMatches } from './lib/auth-verify.js';
import { getEconomicHealth, discoverBpsDatasets, getBpsStrategicIndicators } from './lib/economic-data-engine.js';
import { fetchBiJisdor, fetchBiKursTransaksi } from './lib/providers/bi-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Security Hardening: nonaktifkan header X-Powered-By & terapkan HTTP security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// FIX AUDIT: express.json()'s default body-size limit is 100kb - a
// portfolio with a realistic number of transactions (hundreds to
// thousands, as a multi-year trading history accumulates) easily exceeds
// that, well under the route's own explicit 10MB check further down in
// /api/user-data/save. Express's body-parser middleware rejects the
// request with a 413 BEFORE it ever reaches that route handler, and the
// client's fire-and-forget fetch (no response handling) swallows the
// failure silently - saveData() reports success while nothing was
// actually persisted server-side. Raised to match the route's own
// documented 10MB ceiling.
app.use(express.json({ limit: '10mb' }));

// FIX (bug, bukan keputusan sumber data): endpoint AI (Gemini) sebelumnya
// TANPA rate limiting sama sekali — bisa dipakai membengkakkan biaya API
// tanpa batas kalau ada traffic tinggi/disalahgunakan. Rate limiter
// in-memory sederhana per-IP, tanpa dependency baru (tidak perlu npm
// install tambahan). Reset otomatis tiap window habis.
// FIX (2026-09-18, found while verifying the Bandarmology Accumulation/
// Distribution fix): the 429 error message was hardcoded to "Terlalu
// banyak permintaan AI" regardless of which limiter instance tripped —
// misleading on /api/idx/*'s dataApiRateLimiter (not an AI endpoint at
// all). `label` lets each limiter instance describe itself honestly.
function createRateLimiter(windowMs, maxRequests, label) {
  const hits = new Map(); // ip -> { count, resetAt }
  const what = label || 'permintaan';
  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const now = Date.now();
    if (hits.size > 5000) {
      for (const [k, v] of hits.entries()) {
        if (now >= v.resetAt) hits.delete(k);
      }
    }
    let entry = hits.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count++;
    if (entry.count > maxRequests) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak ${what}. Coba lagi dalam ${retryAfterSec} detik.`
      });
    }
    // Bersihkan entry kedaluwarsa sesekali agar Map tidak bocor memori
    if (hits.size > 5000) {
      for (const [k, v] of hits) { if (now >= v.resetAt) hits.delete(k); }
    }
    next();
  };
}
const aiRateLimiter = createRateLimiter(60 * 1000, 10, 'permintaan AI'); // 10 request/menit/IP
// AUDIT 2026-10-04: /api/proxy, /api/user-data/* dan /api/sync/* sebelumnya tanpa rate limit sama sekali.
// Batas longgar (klien memanggil proxy tiap beberapa detik untuk harga) tapi menutup penyalahgunaan massal.
app.use('/api/proxy', createRateLimiter(60 * 1000, 180, 'permintaan proxy'));
app.use('/api/user-data', createRateLimiter(60 * 1000, 30, 'permintaan simpan/hapus data'));
app.use('/api/sync', createRateLimiter(60 * 1000, 30, 'permintaan sinkronisasi'));

// AUDIT 2026-10-04: handler sebelumnya mengirim err.message mentah ke klien — bisa membocorkan isi respons upstream
// (mis. "GEMINI_HTTP_403: <body penuh>"), path, atau detail internal. Kini detail lengkap hanya di log server; klien
// menerima KODE galat (mis. GEMINI_HTTP_429) bila pesan diawali kode huruf-besar, selain itu pesan generik.
function publicErrorMessage(err, fallback) {
  const generic = fallback || 'Terjadi kesalahan pada server. Silakan coba lagi.';
  const msg = String((err && err.message) || '');
  console.error('[API Error]', msg.slice(0, 500));
  const m = msg.match(/^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=$|[:s])/);
  return m ? m[1] : generic;
}

// API health endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

function fmtIdr(n) {
  return Math.round(n || 0).toLocaleString('id-ID');
}

// SERVER-SIDE USER DATA PERSISTENCE MIRROR & RECOVERY
const USER_STORES_DIR = path.join(__dirname, 'data', 'user-stores');
if (!fs.existsSync(USER_STORES_DIR)) {
  try {
    fs.mkdirSync(USER_STORES_DIR, { recursive: true });
  } catch (e) {
    console.warn('Could not create user-stores dir:', e);
  }
}

function getSafeFileKey(uidOrEmail) {
  if (!uidOrEmail) return 'global_user';
  return String(uidOrEmail).toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

// FIX AUDIT (Firebase→Supabase migration): this file used to also
// replicate every save to a Firestore document via raw REST calls
// (syncRecordToFirestoreCloud, toFirestoreValue/fromFirestoreValue, a
// FIREBASE_CONFIG constant, and a /api/sync/firebase-audit route - all
// removed) against a project the account operating this app never had
// Owner/Editor access to, using a bare PATCH with no updateMask that could
// silently full-replace the document with whatever partial payload
// happened to be in flight. Per-user data now lives in Supabase, written
// directly by the authenticated client (see public/js/02-storage.js's
// fireSaveAllData()) - this server route's job is only the local-disk
// mirror below, which stays database-agnostic.
app.post('/api/user-data/save', async (req, res) => {
  const body = req.body || {};
  const rawPayload = JSON.stringify(body);
  if (rawPayload.length > 10 * 1024 * 1024) {
    return res.status(413).json({ success: false, error: 'Payload exceeds maximum limit (10MB)' });
  }
  const uid = (body.uid || body.email || '').trim();
  if (!uid) {
    return res.status(400).json({ success: false, error: 'User ID (uid) is required to save data' });
  }

  const isDemo = (uid === 'demo_guest_user' || uid === 'guest_user');

  // MW-P0-001 Stage 1 (telemetry only — does not check or block anything
  // here): logs, elsewhere, whether the caller's real Supabase session
  // matches the identity it claims via body.uid/email. See the
  // lib/auth-*.js identity module's file header for the staged-rollout
  // rationale (never trust a keyword match alone — read the code).
  logAuthMismatchTelemetry(req, uid, body.email, isDemo);

  // Stage 2 — ON by default in production (SEC-02; local dev stays
  // telemetry-only unless AUTH_ENFORCE_STAGE2=true). A missing/invalid
  // session becomes 401, a mismatched identity 403, an unreachable auth
  // backend 503. See lib/auth-verify.js.
  if (await enforceIdentityStage2(req, res, uid, body.email, isDemo)) return;

  const record = {
    uid: uid,
    email: body.email || '',
    savedAt: body.savedAt || new Date().toISOString(),
    serverReceivedAt: new Date().toISOString(),
    data: body.data || body
  };

  // FIX: this handler's on-disk write ALWAYS fails on Vercel — its
  // serverless functions run on a read-only filesystem outside /tmp, so
  // every fs.writeFileSync() call here throws EROFS. The old code let that
  // throw abort the whole handler (including the broadcast below) and
  // still told the client "Data successfully persisted to server mirror"
  // whenever it happened not to throw — meaning the client's "✓ Tersimpan
  // lokal & server" message never actually verified the "server" half.
  // Persisting real per-user server-side storage isn't possible on this
  // platform without a real database, which is exactly what Supabase now
  // is — so this write is now best-effort/diagnostic only, and the
  // response honestly reports whether it actually landed on disk.
  let diskPersisted = false;
  // SEC-05 (audit 2026-11-04): this used to carry the raw err.message, which
  // leaked the absolute server path (repro: "EISDIR: illegal operation ...
  // C:\...\data\user-stores\..."). Only a fixed, non-sensitive code goes
  // back to the client; the full detail stays in the server log, same
  // contract as every other route's publicErrorMessage().
  let diskError = null;
  try {
    const safeKey = getSafeFileKey(uid);
    const filePath = path.join(USER_STORES_DIR, `user_${safeKey}.json`);
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
    diskPersisted = true;
  } catch (err) {
    console.warn('[user-data/save] disk mirror write failed:', err && err.message);
    diskError = 'MIRROR_WRITE_FAILED';
  }

  // Broadcast to other connected devices regardless of the disk write's
  // outcome — this is a pure in-memory relay (see broadcastSyncUpdate),
  // it has no dependency on the filesystem and shouldn't be held hostage
  // to a write that structurally can never succeed here.
  if (!isDemo) {
    try {
      broadcastSyncUpdate(uid, record.data, req.headers['x-device-session-id'] || null);
    } catch (err) {
      console.warn('SSE broadcast notice:', err.message);
    }
  }

  const txCount = (record.data && Array.isArray(record.data.transactions)) ? record.data.transactions.length : 0;
  const rdnCount = (record.data && Array.isArray(record.data.rdnMutations)) ? record.data.rdnMutations.length : 0;

  return res.json({
    success: true,
    diskPersisted: diskPersisted,
    diskError: diskError,
    message: diskPersisted
      ? (isDemo ? 'Demo session saved locally to isolated demo store' : 'Data successfully persisted to server mirror')
      : 'Multi-device broadcast sent; on-disk mirror unavailable on this host (Supabase Cloud is the real persistence layer)',
    savedAt: record.savedAt,
    stats: { transactions: txCount, rdnMutations: rdnCount }
  });
});

app.get('/api/user-data/load', async (req, res) => {
  try {
    const uid = (req.query.uid || req.query.email || '').trim();
    if (!uid) {
      return res.status(400).json({
        success: false,
        error: 'User ID (uid) is required'
      });
    }

    // MW-P0-001 Stage 1: observe (never blocks) whether the caller's real
    // Supabase session matches the identity it claims via query.uid/email.
    const isDemoLoad = (uid === 'demo_guest_user' || uid === 'guest_user');
    logAuthMismatchTelemetry(req, uid, req.query.email, isDemoLoad);

    // Stage 2 — ON by default in production (SEC-02; local dev stays
    // telemetry-only unless AUTH_ENFORCE_STAGE2=true). See lib/auth-verify.js.
    if (await enforceIdentityStage2(req, res, uid, req.query.email, isDemoLoad)) return;

    // Demo/Guest account operates strictly in an isolated clean session with 0 initial positions
    if (uid === 'demo_guest_user' || uid === 'guest_user') {
      const demoKey = getSafeFileKey('demo_guest_user');
      const demoPath = path.join(USER_STORES_DIR, `user_${demoKey}.json`);
      if (fs.existsSync(demoPath)) {
        const raw = fs.readFileSync(demoPath, 'utf8');
        const record = JSON.parse(raw);
        return res.json({
          success: true,
          found: true,
          record: record
        });
      }
      return res.json({
        success: true,
        found: false,
        record: null,
        message: 'Demo account operates in isolated clean session'
      });
    }

    let targetPath = null;
    const safeKey = getSafeFileKey(uid);
    const filePath = path.join(USER_STORES_DIR, `user_${safeKey}.json`);
    if (fs.existsSync(filePath)) {
      targetPath = filePath;
    }

    // Check exact normalized key
    if (!targetPath) {
      const altKey = String(uid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
      const altPath = path.join(USER_STORES_DIR, `user_${altKey}.json`);
      if (fs.existsSync(altPath)) {
        targetPath = altPath;
      }
    }

    // CRITICAL SECURITY ENFORCEMENT:
    // NEVER fall back to latest_backup.json or any other user's file.
    if (!targetPath) {
      return res.json({
        success: true,
        found: false,
        record: null,
        message: 'No server persistence record found for this user'
      });
    }

    const raw = fs.readFileSync(targetPath, 'utf8');
    const record = JSON.parse(raw);

    // Verify tenant ownership matches requested UID
    const recordUidNorm = String(record.uid || '').toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
    const requestedUidNorm = String(uid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
    if (recordUidNorm && recordUidNorm !== requestedUidNorm) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: tenant isolation mismatch'
      });
    }

    return res.json({
      success: true,
      found: true,
      record: record
    });
  } catch (err) {
    console.error('Server load data error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to load user data from server',
      message: publicErrorMessage(err)
    });
  }
});

app.post('/api/user-data/clear', async (req, res) => {
  try {
    const body = req.body || {};
    const uid = (body.uid || body.email || req.query.uid || req.query.email || '').trim();
    if (!uid) {
      return res.status(400).json({ success: false, error: 'User ID is required' });
    }

    // MW-P0-001 Stage 1: observe (never blocks) whether the caller's real
    // Supabase session matches the identity it claims. /clear is the most
    // dangerous of the three endpoints (it deletes another user's data if
    // uid is spoofed), so this signal matters most here.
    const isDemoClear = (uid === 'demo_guest_user' || uid === 'guest_user');
    logAuthMismatchTelemetry(req, uid, body.email || req.query.email, isDemoClear);

    // Stage 2 — enforced by default in production (SEC-02; local dev only
    // stays telemetry-only unless AUTH_ENFORCE_STAGE2=true). This is the
    // highest-priority endpoint to enforce on: it DELETES another user's
    // data if uid is spoofed. See lib/auth-*.js.
    if (await enforceIdentityStage2(req, res, uid, body.email || req.query.email, isDemoClear)) return;

    const safeKey = getSafeFileKey(uid);
    const altKey = String(uid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');

    // SEC-03 (audit 2026-11-04): the old loop matched SUBSTRINGS
    // (`file.includes(safeKey)`), so uid="user" (or "a", "mail") matched
    // every `user_<anyone>.json` and wiped other users' mirrors. Only the
    // exact filenames this uid can own are ever deleted — never a substring
    // match, never another user's file.
    const exactFileNames = new Set([`user_${safeKey}.json`, `user_${altKey}.json`]);
    if (fs.existsSync(USER_STORES_DIR)) {
      const files = fs.readdirSync(USER_STORES_DIR);
      for (const file of files) {
        if (!exactFileNames.has(file)) continue;
        try { fs.unlinkSync(path.join(USER_STORES_DIR, file)); } catch(e){}
      }
    }

    // latest_backup.json is a SHARED file, not a per-user one. The old code
    // deleted it unconditionally, destroying the shared fallback for every
    // user. Only remove it when its own record actually belongs to this uid;
    // unreadable/unknown contents are left untouched (never delete something
    // we cannot prove is ours).
    const backupPath = path.join(USER_STORES_DIR, 'latest_backup.json');
    if (fs.existsSync(backupPath)) {
      try {
        const backupRecord = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
        const backupUidNorm = String((backupRecord && backupRecord.uid) || '').toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
        const requestedUidNorm = String(uid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
        if (backupUidNorm && backupUidNorm === requestedUidNorm) {
          fs.unlinkSync(backupPath);
        }
      } catch (e) {
        // Shared file is unreadable/not the expected JSON: leave it alone.
      }
    }

    // Write an explicit empty record file so any fallback reads know
    // transactions are 0. EXACT key only — the old code also wrote the
    // alternate key, which is a lossy normalization other uids can collide
    // onto (SEC-04); the file for this uid's exact key is what /load reads.
    {
      const emptyRecord = {
        uid: uid,
        savedAt: new Date().toISOString(),
        clearedAt: new Date().toISOString(),
        data: {
          transactions: [],
          dividends: [],
          rdnMutations: [],
          cryptoTx: [],
          etfTx: [],
          rdTx: [],
          divInvestData: [],
          theses: [],
          journals: [],
          priceAlerts: [],
          wealth: { income: 0, expense: 0, bank: [], debt: [], emas: 0, obligasi: 0, deposito: 0 },
          equityHistory: [],
          rdnBalance: 0,
          cashAccounts: { saham: { balance: 0 }, crypto: { balance: 0 }, reksadana: { balance: 0 } },
          tradeStrategy: {},
          isExplicitlyEmpty: true,
          updatedAt: new Date().toISOString()
        }
      };
      try { fs.writeFileSync(path.join(USER_STORES_DIR, `user_${safeKey}.json`), JSON.stringify(emptyRecord, null, 2), 'utf8'); } catch(e){}
    }

    return res.json({
      success: true,
      message: 'Server storage mirror cleared successfully, transactions set to 0'
    });
  } catch (err) {
    console.error('Server clear data error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to clear user data on server',
      message: publicErrorMessage(err)
    });
  }
});

// REALTIME MULTI-DEVICE SYNCHRONIZATION BUS (SSE STREAM)
const syncClients = new Map(); // Map<string (clientId), { uid: string, res: Response, deviceId: string }>

function broadcastSyncUpdate(targetUid, dataObj, originDeviceId) {
  if (!targetUid || !dataObj) return;
  // Never broadcast demo data or to demo accounts
  if (targetUid === 'demo_guest_user' || targetUid === 'guest_user') return;

  const normalizedTargetUid = String(targetUid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
  
  const payloadStr = JSON.stringify({
    type: 'PORTFOLIO_SYNC_UPDATE',
    uid: targetUid,
    updatedAt: dataObj.updatedAt || new Date().toISOString(),
    data: dataObj,
    originDeviceId: originDeviceId || null
  });

  let recipientCount = 0;
  for (const [clientId, client] of syncClients.entries()) {
    // STRICT TENANT ISOLATION: client.uid MUST be valid, non-empty, and strictly match targetUid
    if (!client.uid || client.uid === 'demo_guest_user' || client.uid === 'guest_user') {
      continue;
    }
    const clientNormalizedUid = String(client.uid).toLowerCase().replace(/_40/g, '_').replace(/[^a-z0-9_]/g, '_');
    if (clientNormalizedUid === normalizedTargetUid) {
      if (originDeviceId && client.deviceId === originDeviceId) {
        // Skip echo to the exact same device that originated the save
        continue;
      }
      try {
        client.res.write(`data: ${payloadStr}\n\n`);
        recipientCount++;
      } catch (err) {
        console.warn(`Error writing SSE to client ${clientId}:`, err.message);
        try { client.res.end(); } catch (e) {}
        syncClients.delete(clientId);
      }
    }
  }
  if (recipientCount > 0) {
    console.log(`[SSE Sync Bus] Broadcasted portfolio update for ${targetUid} to ${recipientCount} other active device session(s).`);
  }
}

// Server-Sent Events endpoint for multi-device realtime sync
//
// SEC-01 (audit 2026-11-04, P0): this route used to take `uid` from the
// query string and attach the caller to that uid's broadcast bus with NO
// verification at all — anyone who knew/guessed a victim's uid received
// every portfolio snapshot that victim saved. Identity is now verified
// BEFORE any SSE header is flushed or any client is registered in
// syncClients; a rejected caller gets a plain JSON error (no event stream)
// and never attaches.
//
// EventSource cannot set request headers, so the session token arrives as
// `?token=` (client change in public/js/02-storage.js), while a standard
// `Authorization: Bearer` header is still accepted for non-browser callers.
// Same enforcement flag as the /api/user-data/* routes: ON by default in
// production, telemetry-only in local dev (see isStage2Enforced()). Demo/
// guest/no-uid callers keep the existing isolated stream and never touch
// the sync bus.
app.get('/api/sync/stream', async (req, res) => {
  const uid = (req.query.uid || req.query.email || '').trim();
  const deviceId = req.query.deviceId || req.headers['x-device-session-id'] || 'device_' + Math.random().toString(36).slice(2, 9);
  const clientId = 'conn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const isDemoOrGuest = !uid || uid === 'demo_guest_user' || uid === 'guest_user';

  // --- SEC-01: verify identity BEFORE the first byte is sent -------------
  if (!isDemoOrGuest && isStage2Enforced()) {
    const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
    const headerToken = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const token = headerToken || queryToken;

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Sesi login tidak ditemukan. Silakan login ulang.',
        code: 'AUTH_TOKEN_MISSING'
      });
    }
    const verified = await verifySupabaseToken(token);
    if (verified.transient) {
      // Auth backend unreachable — fail closed with a retryable status, not
      // a 401 that would wrongly tell a logged-in user their session died.
      return res.status(503).json({
        success: false,
        error: 'Layanan verifikasi sesi sedang tidak tersedia. Coba lagi sebentar lagi.',
        code: 'AUTH_VERIFICATION_UNAVAILABLE',
        retryable: true
      });
    }
    if (!verified.verified) {
      return res.status(401).json({
        success: false,
        error: 'Sesi login tidak valid atau sudah kedaluwarsa. Silakan login ulang.',
        code: 'AUTH_TOKEN_INVALID'
      });
    }
    if (!claimedIdentityMatches(uid, req.query.email, verified)) {
      return res.status(403).json({
        success: false,
        error: 'Identitas pada permintaan ini tidak cocok dengan sesi login yang aktif.',
        code: 'AUTH_IDENTITY_MISMATCH'
      });
    }
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders && res.flushHeaders();

  // If unauthenticated or demo account, do not attach to multi-device sync listener
  if (isDemoOrGuest) {
    res.write(`data: ${JSON.stringify({ type: 'CONNECTED', clientId, deviceId, mode: 'isolated_demo', timestamp: new Date().toISOString() })}\n\n`);
    const heartbeatTimer = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch (err) {
        clearInterval(heartbeatTimer);
      }
    }, 20000);
    req.on('close', () => {
      clearInterval(heartbeatTimer);
      try { res.end(); } catch (e) {}
    });
    return;
  }

  syncClients.set(clientId, { uid, deviceId, res });
  console.log(`[SSE Sync Bus] Device connected: ${clientId} (uid: ${uid}, deviceId: ${deviceId}). Total active: ${syncClients.size}`);

  // Send initial handshake
  res.write(`data: ${JSON.stringify({ type: 'CONNECTED', clientId, deviceId, timestamp: new Date().toISOString() })}\n\n`);

  // Periodic heartbeat every 20s to keep connection alive through reverse proxies
  const heartbeatTimer = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch (err) {
      clearInterval(heartbeatTimer);
      syncClients.delete(clientId);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeatTimer);
    syncClients.delete(clientId);
    console.log(`[SSE Sync Bus] Device disconnected: ${clientId}. Remaining: ${syncClients.size}`);
  });
});

// BACKEND RDN SYNCHRONIZATION & RECONCILIATION ENGINE
function reconcileRdnPayload(data) {
  const transactions = Array.isArray(data.transactions) ? data.transactions : [];
  const dividends = Array.isArray(data.dividends) ? data.dividends : [];
  const cryptoTx = Array.isArray(data.cryptoTx) ? data.cryptoTx : [];
  const rdTx = Array.isArray(data.rdTx) ? data.rdTx : [];
  const existingMutations = Array.isArray(data.rdnMutations) ? data.rdnMutations : [];
  const defaultSekuritas = data.activeSekuritas || 'Stockbit';

  // 1. Map existing manual / non-trade mutations (SETOR, TARIK, FEE, BIAYA, ADJUST, etc.)
  const preservedManualMutations = [];
  const existingTradeMutationsByLinkedId = new Map();

  existingMutations.forEach(m => {
    if (!m) return;
    const linkedId = m.linkedTxId != null ? String(m.linkedTxId) : null;
    if (linkedId) {
      existingTradeMutationsByLinkedId.set(linkedId, m);
    } else {
      // Manual deposit, withdrawal, fee, or balance adjustment
      preservedManualMutations.push({
        id: m.id || null,
        date: m.date || new Date().toISOString().split('T')[0],
        type: m.type || (m.amount >= 0 ? 'SETOR' : 'TARIK'),
        ket: m.ket || (m.type === 'SETOR' ? 'Setoran / Top Up Kas' : 'Penarikan Kas'),
        amount: Number(m.amount || 0),
        balance: 0,
        sekuritas: m.sekuritas || defaultSekuritas,
        account: m.account || 'saham',
        linkedTxId: null
      });
    }
  });

  const reconciledList = [...preservedManualMutations];
  let syncedTradesCount = 0;
  let syncedDividendsCount = 0;
  let syncedCryptoCount = 0;
  let syncedRdCount = 0;

  // 2. Reconcile Saham Transactions (BUY/SELL)
  transactions.forEach(tx => {
    if (!tx || !tx.id) return;
    const isBuy = tx.type === 'BUY';
    const gross = Number(tx.gross || (Number(tx.lot || 0) * 100 * Number(tx.price || 0)));
    const net = Number(tx.net || gross);
    const amount = isBuy ? -Math.abs(net) : Math.abs(net);
    const linkedId = String(tx.id);
    const existing = existingTradeMutationsByLinkedId.get(linkedId);

    reconciledList.push({
      id: existing && existing.id ? existing.id : null,
      date: tx.date || (existing && existing.date) || new Date().toISOString().split('T')[0],
      type: tx.type || (isBuy ? 'BUY' : 'SELL'),
      ket: (isBuy ? 'Beli ' : 'Jual ') + (tx.lot || 0) + ' lot ' + (tx.ticker || '') + ' @ Rp ' + fmtIdr(tx.price || 0),
      amount: amount,
      balance: 0,
      sekuritas: tx.sekuritas || defaultSekuritas,
      account: 'saham',
      linkedTxId: tx.id
    });
    syncedTradesCount++;
  });

  // 3. Reconcile Dividends
  dividends.forEach(d => {
    if (!d || !d.id) return;
    const gross = Number(d.gross || (Number(d.shares || 0) * Number(d.dps || 0)));
    const tax = Number(d.tax || (gross * 0.1));
    const net = Number(d.net || (gross - tax));
    const linkedId = 'div-' + d.id;
    const existing = existingTradeMutationsByLinkedId.get(linkedId);

    reconciledList.push({
      id: existing && existing.id ? existing.id : null,
      date: d.date || (existing && existing.date) || new Date().toISOString().split('T')[0],
      type: 'DIVIDEN',
      ket: 'Dividen ' + (d.ticker || '') + ' (' + fmtIdr(d.shares || 0) + ' lbr @ Rp ' + fmtIdr(d.dps || 0) + ')',
      amount: Math.abs(net),
      balance: 0,
      sekuritas: d.sekuritas || defaultSekuritas,
      account: 'saham',
      linkedTxId: linkedId
    });
    syncedDividendsCount++;
  });

  // 4. Reconcile Crypto Transactions
  cryptoTx.forEach(c => {
    if (!c || !c.id) return;
    const isBuy = c.type === 'BUY';
    const total = Number(c.total || (Number(c.qty || 0) * Number(c.priceIdr || 0)));
    const amount = isBuy ? -Math.abs(total) : Math.abs(total);
    const linkedId = 'cr-' + c.id;
    const existing = existingTradeMutationsByLinkedId.get(linkedId) || existingTradeMutationsByLinkedId.get('crypto-' + c.id);

    reconciledList.push({
      id: existing && existing.id ? existing.id : null,
      date: c.date || (existing && existing.date) || new Date().toISOString().split('T')[0],
      type: c.type || (isBuy ? 'BUY' : 'SELL'),
      ket: (isBuy ? 'Beli ' : 'Jual ') + (c.qty || 0) + ' ' + (c.coin || '') + ' @ Rp ' + fmtIdr(Math.round(c.priceIdr || 0)),
      amount: amount,
      balance: 0,
      sekuritas: 'Crypto Exchange',
      account: 'crypto',
      linkedTxId: linkedId
    });
    syncedCryptoCount++;
  });

  // 5. Reconcile Reksa Dana Transactions
  rdTx.forEach(r => {
    if (!r || !r.id) return;
    const isBeli = (r.type === 'BELI' || r.type === 'BUY');
    const amount = isBeli ? -Math.abs(Number(r.amount || 0)) : Math.abs(Number(r.amount || 0));
    const linkedId = 'rd-' + r.id;
    const existing = existingTradeMutationsByLinkedId.get(linkedId);

    reconciledList.push({
      id: existing && existing.id ? existing.id : null,
      date: r.date || (existing && existing.date) || new Date().toISOString().split('T')[0],
      type: isBeli ? 'BUY' : 'SELL',
      ket: (isBeli ? 'Beli RD ' : 'Jual RD ') + (r.code || 'Reksa Dana') + ' (NAB Rp ' + fmtIdr(Math.round(r.nab || 1000)) + ')',
      amount: amount,
      balance: 0,
      sekuritas: 'Platform RD',
      account: 'reksadana',
      linkedTxId: linkedId
    });
    syncedRdCount++;
  });

  // 6. Deterministic Chronological Sorting
  function getPriority(type) {
    if (type === 'SETOR' || type === 'TOPUP') return 10;
    if (type === 'DIVIDEN' || type === 'DIVIDEND') return 20;
    if (type === 'SELL') return 30;
    if (type === 'BUY') return 40;
    if (type === 'TARIK') return 50;
    return 60; // Fees, Adjustments, Others
  }

  reconciledList.sort((a, b) => {
    const dComp = (a.date || '').localeCompare(b.date || '');
    if (dComp !== 0) return dComp;
    const pA = getPriority(a.type);
    const pB = getPriority(b.type);
    if (pA !== pB) return pA - pB;
    return ((a.id || 0) - (b.id || 0));
  });

  // 7. Deterministic Sequential ID Assignment & Running Balance Recalculation
  let currentId = 1;
  let balSaham = 0;
  let balCrypto = 0;
  let balRd = 0;

  reconciledList.forEach(m => {
    m.id = currentId++;
    const amt = Number(m.amount || 0);
    m.amount = amt;
    const acc = m.account || 'saham';
    m.account = acc;

    if (acc === 'crypto') {
      balCrypto += amt;
      m.balance = balCrypto;
    } else if (acc === 'reksadana') {
      balRd += amt;
      m.balance = balRd;
    } else {
      balSaham += amt;
      m.balance = balSaham;
    }
  });

  const totalCashBalance = balSaham + balCrypto + balRd;

  return {
    reconciledMutations: reconciledList,
    stats: {
      totalMutations: reconciledList.length,
      syncedTrades: syncedTradesCount,
      syncedDividends: syncedDividendsCount,
      syncedCrypto: syncedCryptoCount,
      syncedRd: syncedRdCount,
      preservedManual: preservedManualMutations.length,
      balanceSaham: balSaham,
      balanceCrypto: balCrypto,
      balanceRd: balRd,
      totalCashBalance: totalCashBalance
    },
    nextRdnId: currentId
  };
}

// POST endpoint to reconcile RDN mutations against latest app state
app.post('/api/sync/reconcile-rdn', (req, res) => {
  try {
    const data = req.body || {};
    const result = reconcileRdnPayload(data);
    return res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result
    });
  } catch (err) {
    console.error('RDN reconcile error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to reconcile RDN mutations',
      message: publicErrorMessage(err)
    });
  }
});

// POST endpoint to audit RDN data alignment
app.post('/api/sync/audit-rdn', (req, res) => {
  try {
    const data = req.body || {};
    const currentMutations = Array.isArray(data.rdnMutations) ? data.rdnMutations : [];
    const transactions = Array.isArray(data.transactions) ? data.transactions : [];
    const dividends = Array.isArray(data.dividends) ? data.dividends : [];
    const cryptoTx = Array.isArray(data.cryptoTx) ? data.cryptoTx : [];
    const rdTx = Array.isArray(data.rdTx) ? data.rdTx : [];

    // Find missing and orphan mutations
    const existingLinkedIds = new Set(
      currentMutations
        .filter(m => m && m.linkedTxId != null)
        .map(m => String(m.linkedTxId))
    );

    const missingStockTrades = transactions.filter(t => t && t.id && !existingLinkedIds.has(String(t.id)));
    const missingDividends = dividends.filter(d => d && d.id && !existingLinkedIds.has('div-' + d.id));
    const missingCrypto = cryptoTx.filter(c => c && c.id && !existingLinkedIds.has('cr-' + c.id) && !existingLinkedIds.has('crypto-' + c.id));
    const missingRd = rdTx.filter(r => r && r.id && !existingLinkedIds.has('rd-' + r.id));

    const validParentLinkedIds = new Set([
      ...transactions.map(t => String(t.id)),
      ...dividends.map(d => 'div-' + d.id),
      ...cryptoTx.map(c => 'cr-' + c.id),
      ...cryptoTx.map(c => 'crypto-' + c.id),
      ...rdTx.map(r => 'rd-' + r.id)
    ]);

    const orphanMutations = currentMutations.filter(m => {
      if (!m || m.linkedTxId == null) return false;
      return !validParentLinkedIds.has(String(m.linkedTxId));
    });

    const isFullySynced = (
      missingStockTrades.length === 0 &&
      missingDividends.length === 0 &&
      missingCrypto.length === 0 &&
      missingRd.length === 0 &&
      orphanMutations.length === 0
    );

    return res.json({
      success: true,
      isFullySynced,
      summary: {
        missingStockTradesCount: missingStockTrades.length,
        missingDividendsCount: missingDividends.length,
        missingCryptoCount: missingCrypto.length,
        missingRdCount: missingRd.length,
        orphanMutationsCount: orphanMutations.length,
        totalDiscrepancies: missingStockTrades.length + missingDividends.length + missingCrypto.length + missingRd.length + orphanMutations.length
      },
      discrepancies: {
        missingStockTrades: missingStockTrades.slice(0, 10),
        missingDividends: missingDividends.slice(0, 10),
        missingCrypto: missingCrypto.slice(0, 10),
        missingRd: missingRd.slice(0, 10),
        orphanMutations: orphanMutations.slice(0, 10)
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Failed to audit RDN synchronization',
      message: publicErrorMessage(err)
    });
  }
});

// Lazy initialize Anthropic SDK client
// FIX (2026-09-12, provider migration): was GoogleGenAI (Gemini) — replaced
// end-to-end at user's explicit request after repeated Gemini quota/billing
// failures (see INCIDENT_LOG.md). getAiClient()'s NAME is kept unchanged
// deliberately — every call site below (news grounding, portfolio advice,
// AI Copilot agentic loop) already calls getAiClient(), and keeping the
// name means those call sites don't need to change just to pick up the
// new provider.
let _aiClient = null;
function getAiClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  if (!_aiClient) {
    _aiClient = new Anthropic({ apiKey });
  }
  return _aiClient;
}

const CLAUDE_MODEL = process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-20241022';

// Google Gemini primary provider config (2026-09-23, user-requested: "jadikan yang utama,
// anthropic dan openrouter menjadi backup"). Menggunakan official Google GenAI REST API
// (v1beta generateContent) via Node.js native fetch tanpa external dependency.
// FIX (2026-10-02, audit konektivitas provider real): default lama
// 'gemini-1.5-flash' sudah dipensiunkan Google (404 "is not found for API
// version v1beta"). Dites live dengan key real: gemini-2.5-flash dan
// gemini-2.0-flash JUGA sudah 404 ("no longer available to new users"),
// hanya gemini-3.8-flash yang sukses merespons. Lihat juga candidateModels
// di callGeminiTextWithRetry()/callGeminiAgentLoop() di bawah — sama-sama
// diperbarui.
function getGeminiConfig() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    model: process.env.GEMINI_MODEL || 'gemini-3.8-flash'
  };
}

// OpenRouter backup provider config (2026-09-19, user-requested: "anthropic
// key bisakah di gabungkan dengan API openrouter, supaya bisa saling
// backup"). Sengaja HANYA dipakai kalau panggilan Anthropic langsung di
// atas gagal (lihat catch block /api/ai/agent-chat) — bukan load-balancing
// paralel — supaya Anthropic (biasanya lebih cepat, tidak lewat proxy
// tambahan) tetap jadi jalur utama selama dia hidup, dan OpenRouter cuma
// jaring pengaman kalau Anthropic mati/kredit habis/rate-limited. Default
// model tetap Claude (lewat OpenRouter) supaya kualitas jawaban & tool-
// calling konsisten dengan jalur utama — bisa dioverride ke provider LAIN
// (mis. GPT/Gemini via OpenRouter) lewat OPENROUTER_MODEL kalau user mau
// redundansi vendor yang benar-benar independen dari Anthropic, bukan cuma
// independen dari sisi billing.
function getOpenRouterConfig() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    model: process.env.OPENROUTER_MODEL || 'anthropic/claude-3.5-sonnet'
  };
}

// Timeout helper to ensure AI API calls never hang indefinitely
// FIX (2026-09-24, user-reported: "aplikasi sering stuck saat ambil
// data"): the Yahoo proxy route below (~line 3250) had no timeout on its
// raw fetch() calls — a hanging Yahoo response left the whole proxy
// request stuck until Vercel's 30s ceiling. AI provider calls already use
// withTimeout() above; this constant covers the proxy's plain fetch()
// calls the same way.
const PROXY_FETCH_TIMEOUT_MS = Number(process.env.PROXY_FETCH_TIMEOUT_MS || 8000);

function withTimeout(promise, ms = 15000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('AI_REQUEST_TIMEOUT')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

// Robust wrapper with exponential backoff for transient failures (429/5xx/timeout).
// FIX (2026-09-12, provider migration): was callGeminiWithRetryAndFallback()
// with a 5-model fallback chain (Gemini's free-tier models were each
// individually rate-limited, so cycling through them had real value).
// Anthropic's API doesn't have that per-model quota fragmentation — a
// single model with retry-on-transient-failure is the equivalent here.
async function callClaudeWithRetry(ai, requestConfig, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const maxRetries = options.maxRetries ?? 2;
  const model = requestConfig.model || CLAUDE_MODEL;

  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await withTimeout(
        ai.messages.create({ ...requestConfig, model }),
        timeoutMs
      );
      return { response, usedModel: model };
    } catch (err) {
      lastError = err;
      const status = err && (err.status || err.code);
      const errMsg = String(err?.message || err || '');
      const isRetryable = status === 429 || (typeof status === 'number' && status >= 500) || errMsg.includes('AI_REQUEST_TIMEOUT');
      if (isRetryable && attempt < maxRetries) {
        const delay = (attempt + 1) * 400 + Math.floor(Math.random() * 250);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      break;
    }
  }

  throw lastError || new Error('Claude API mengalami lonjakan permintaan (429/5xx).');
}

// Robust helper untuk pemanggilan Gemini non-agentic (teks/refleksi/analisa portofolio)
// dengan automatic retry dan model-candidate fallback.
async function callGeminiTextWithRetry(prompt, options = {}) {
  const config = getGeminiConfig();
  if (!config) throw new Error('GEMINI_NOT_CONFIGURED');
  const timeoutMs = options.timeoutMs || 8000;
  const maxRetries = options.maxRetries ?? 2;
  // FIX (2026-10-02): gemini-1.5-flash/gemini-2.0-flash/gemini-1.5-pro all
  // confirmed 404 (deprecated) via live test — gemini-3.8-flash is the only
  // name verified working, kept here as a safety net behind config.model in
  // case GEMINI_MODEL is overridden to something else that then fails.
  const candidateModels = [config.model, 'gemini-3.8-flash'];
  const uniqueModels = [...new Set(candidateModels.filter(Boolean))];

  let lastError = null;
  for (const model of uniqueModels) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const body = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }]
        };
        if (options.system) {
          body.systemInstruction = { parts: [{ text: options.system }] };
        }
        if (options.tools) {
          body.tools = options.tools;
        }

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
        const resp = await withTimeout(
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }),
          timeoutMs
        );

        if (resp.status === 404) {
          break; // Model tidak tersedia di tier API key ini, coba kandidat model lain
        }

        if (!resp.ok) {
          const errText = await resp.text();
          throw new Error(`GEMINI_HTTP_${resp.status}: ${errText}`);
        }

        const data = await resp.json();
        const candidate = data && data.candidates && data.candidates[0];
        const text = (candidate?.content?.parts || [])
          .filter(p => p.text)
          .map(p => p.text)
          .join('\n');
        return { text, usedModel: model, rawData: data };
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || err);
        const isRetryable = msg.includes('429') || msg.includes('503') || msg.includes('AI_REQUEST_TIMEOUT');
        if (isRetryable && attempt < maxRetries) {
          await new Promise(r => setTimeout(r, (attempt + 1) * 400));
          continue;
        }
        break;
      }
    }
  }

  throw lastError || new Error('Gemini API mengalami gangguan.');
}

// Shared reply post-processing for /api/ai/agent-chat's success paths
// (Claude direct AND the OpenRouter backup below) — same "never return an
// empty reply" + "always carry the mandatory disclaimer" guarantees
// regardless of which provider actually answered.
function finalizeAgentChatResponse(reply, executedTools, engineLabel) {
  let finalReply = reply;
  if (!finalReply) {
    finalReply = 'Analisis selesai diproses berdasarkan data pasar & portofolio riil Anda.\n\n*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
  }
  if (!finalReply.includes('Disclaimer:')) {
    finalReply += '\n\n*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
  }
  return { success: true, reply: finalReply, toolCalls: executedTools, engine: engineLabel };
}

// Extract the plain-text answer from a Claude Messages API response —
// response.content is a discriminated-union array of blocks (text,
// tool_use, web_search_tool_result, ...), unlike Gemini's flat response.text.
function claudeExtractText(response) {
  return (response.content || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
}

// Extract web-search grounding results in the SAME {web:{uri,title}} shape
// the old Gemini groundingMetadata.groundingChunks used, so downstream code
// that reads groundingChunks[idx].web.uri/.title needs no further changes.
// A web_search_tool_result's .content is a LIST on success but an OBJECT
// (an error descriptor, e.g. {error_code:'max_uses_exceeded'}) on failure —
// must guard with Array.isArray() before iterating.
function claudeExtractGroundingChunks(response) {
  const chunks = [];
  (response.content || []).forEach(b => {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      b.content.forEach(r => { chunks.push({ web: { uri: r.url, title: r.title } }); });
    }
  });
  return chunks;
}


// SECTORAL MARKET NEWS & CATALYST INTELLIGENCE ENDPOINT
let sectoralNewsCache = {
  data: null,
  timestamp: 0,
  rateLimitedUntil: 0
};

// FIX AUDIT (CRITICAL, fabricated data): this route used to fall back to
// SECTOR_NEWS_FALLBACK - 11 entirely invented news headlines (fake CAR
// figures, fake gold-price claims, fake stimulus details) attributed to
// real news organizations (CNBC Indonesia, Bisnis.com, Kontan, Bloomberg)
// with generic homepage URLs standing in for real article links, served
// with NO disclosure that they were not live data whenever the Gemini
// search-grounded fetch was unavailable, rate-limited, or failed. Removed
// entirely - when real grounded news isn't available, this now returns an
// honest empty list with a clear message instead of invented content
// wearing a real publisher's byline.
// Prompt bersama untuk kedua provider (OpenRouter & Claude) — sengaja
// SAMA PERSIS supaya kualitas/format hasil tidak berbeda tergantung jalur
// mana yang kebetulan berhasil.
function buildSectoralNewsPrompt() {
  return `Cari berita pasar modal terbaru via web search untuk sektor-sektor Bursa Efek Indonesia (IDX/IHSG) terkini:
Fokus pada sektor perbankan (BBCA, BMRI, BBRI), energi (ADRO, PTBA, PGEO), barang baku (ANTM, INCO), konsumer, dan infrastruktur.
Kembalikan persis format JSON array tanpa markdown:
[
  {
    "id": "sec_1",
    "sector": "Financials",
    "sectorName": "Keuangan",
    "title": "Judul berita riil dan akurat",
    "summary": "Ringkasan 1-2 kalimat dampak ke saham/sektor",
    "source": "Nama media (CNBC Indonesia/Bisnis/Kontan/Bloomberg)",
    "url": "https://...",
    "category": "Kategori berita",
    "impact": "BULLISH" atau "BEARISH" atau "NEUTRAL",
    "impactReason": "Alasan singkat",
    "tickers": ["BBCA", "BMRI"],
    "time": "Terbaru"
  }
]`;
}

// Ekstrak array JSON dari teks respons (dibungkus markdown fence atau tidak)
// — dipakai kedua provider, satu implementasi bukan diduplikasi.
function extractSectoralNewsJsonArray(rawText) {
  const clean = String(rawText || '').trim().replace(/^```json\s*/, '').replace(/\s*```$/, '');
  const first = clean.indexOf('[');
  const last = clean.lastIndexOf(']');
  if (first === -1 || last === -1) return null;
  return JSON.parse(clean.substring(first, last + 1));
}

// FIX (2026-09-20, user-requested: "untuk news pakai API 9router sebagai
// utama dan anthropic sebagai backup, agar news tidak kosong saat credit
// habis"): kebalikan dari urutan provider default app ini (lihat komentar
// getOpenRouterConfig() di atas — Anthropic utama, OpenRouter cadangan)
// KHUSUS untuk endpoint ini, karena Anthropic API key yang dipakai app ini
// belum ada credit-nya (dicatat di INCIDENT_LOG.md), jadi selalu gagal
// duluan sebelum sempat fallback — user memilih membalik urutan supaya
// berita tidak kosong terus. Invezgo TIDAK dipakai — user sudah konfirmasi
// langsung Invezgo tidak punya endpoint berita.
// CATATAN JUJUR (belum bisa diverifikasi live di sandbox ini, tanpa akses
// jaringan ke openrouter.ai): memakai fitur "web plugin" OpenRouter
// (`plugins:[{id:'web'}]`, dari pengetahuan umum OpenRouter, BUKAN dari
// pemanggilan/dokumentasi resmi yang sempat diverifikasi sesi ini) supaya
// model yang di-proxy OpenRouter benar-benar mencari data web, bukan
// menjawab dari memori training (yang berisiko mengarang judul/URL berita
// -- pelanggaran zero-fabricated-data). PERLU DIVERIFIKASI USER setelah
// deploy: cek minimal 1 URL hasil beritanya benar-benar ada & sesuai judul
// (bukan dikarang) sebelum dipercaya penuh.
async function fetchSectoralNewsViaOpenRouter(orConfig) {
  const resp = await withTimeout(fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${orConfig.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://moneywatchapps.vercel.app',
      'X-Title': 'MoneyWatch Pro'
    },
    body: JSON.stringify({
      model: orConfig.model,
      max_tokens: 2048,
      plugins: [{ id: 'web', max_results: 8 }],
      messages: [{ role: 'user', content: buildSectoralNewsPrompt() }]
    })
  }), 25000);
  if (!resp.ok) {
    const err = new Error(`OPENROUTER_HTTP_${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const json = await resp.json();
  const rawText = json && json.choices && json.choices[0] && json.choices[0].message ? json.choices[0].message.content : '';
  if (!rawText) throw new Error('OPENROUTER_EMPTY_RESPONSE');
  return extractSectoralNewsJsonArray(rawText);
}

// Shared keyword heuristic for inferring sector/ticker/impact from a news
// title+content string — used by BOTH the RSS fallback below and the new
// Invezgo tier, since neither source tags items with sector/ticker/impact
// itself (RSS has no such metadata at all; Invezgo's /analysis/news only
// gives {title,date,content} — see fetchInvezgoNews() comment in
// lib/invezgo-client.js). This is an INFERENCE from real text, not
// invented data — consistent with how classifySectoralNewsText() is the
// only place this guesswork happens, rather than each tier reimplementing
// its own heuristic that could silently drift apart.
const SECTOR_KEYWORDS = [
  { key: 'Financials', name: 'Keuangan', words: ['bbca', 'bbri', 'bmri', 'bbni', 'bank', 'perbankan', 'bunga', 'ojk', 'kredit'], tickers: ['BBCA', 'BBRI', 'BMRI', 'BBNI'] },
  { key: 'Energy', name: 'Energi', words: ['adro', 'ptba', 'pgeo', 'medc', 'pgas', 'batu bara', 'minyak', 'gas', 'pln', 'energi'], tickers: ['ADRO', 'PTBA', 'PGEO', 'MEDC'] },
  { key: 'Basic Materials', name: 'Barang Baku', words: ['antm', 'inco', 'tins', 'smgr', 'intp', 'nikel', 'emas', 'tembaga', 'timah', 'semen'], tickers: ['ANTM', 'INCO', 'TINS', 'SMGR'] },
  { key: 'Consumer Non-Cyclicals', name: 'Konsumer Primer', words: ['icbp', 'indf', 'unvr', 'myor', 'hmsp', 'ggrm', 'fmcg', 'sembako', 'makanan'], tickers: ['ICBP', 'INDF', 'UNVR'] },
  { key: 'Infrastructure', name: 'Infrastruktur', words: ['tlkm', 'isat', 'excl', 'towr', 'tbia', 'wika', 'adhi', 'ptpp', 'tol', 'telekomunikasi'], tickers: ['TLKM', 'ISAT', 'TOWR'] },
  { key: 'Technology', name: 'Teknologi', words: ['goto', 'buka', 'dnet', 'wiru', 'startup', 'digital', 'teknologi'], tickers: ['GOTO', 'BUKA'] },
  { key: 'Consumer Cyclicals', name: 'Konsumer Non-Primer', words: ['aces', 'mapi', 'eraa', 'auto', 'asii', 'otomotif', 'ritel'], tickers: ['ASII', 'MAPI', 'ACES'] },
  { key: 'Healthcare', name: 'Kesehatan', words: ['klbf', 'mika', 'silo', 'farma', 'obat', 'rs', 'kesehatan'], tickers: ['KLBF', 'MIKA'] }
];

// FIX (2026-10-02, caught live while testing the Invezgo news tier):
// impact used to be classified from the SAME text used for sector/ticker
// matching — fine for RSS (title-only, a few words) but wrong once this
// got reused for Invezgo's full article bodies: a bearish IHSG headline
// ("IHSG Merosot... Terkoreksi 30,72%") got misclassified BULLISH because
// an unrelated sentence deep in the body ("230 saham MENGUAT, 404
// terkoreksi") happened to contain a bullish keyword. Impact now reads
// ONLY the title (an editorial signal for the whole piece) — content is
// still used for sector/ticker matching, where more text genuinely helps
// coverage and isn't sentiment-sensitive the same way.
function classifySectoralNewsText(title, content) {
  const titleLower = String(title || '').toLowerCase();
  const fullLower = titleLower + ' ' + String(content || '').toLowerCase();
  const matchedSector = SECTOR_KEYWORDS.find(s => s.words.some(w => fullLower.includes(w))) || null;

  let impact = 'NEUTRAL';
  let impactReason = 'Dinamika pasar modal terkini';
  if (/menguat|naik|rekor|laba|untung|akumulasi|melejit|lonjak|surplus|dividen|terbang|hijau/i.test(titleLower)) {
    impact = 'BULLISH';
    impactReason = 'Sentimen positif pasar / performa emiten';
  } else if (/melemah|turun|anjlok|rugi|tertekan|drop|merah|distribusi|jebol|merosot/i.test(titleLower)) {
    impact = 'BEARISH';
    impactReason = 'Tekanan pasar / fluktuasi harga';
  }

  const mentionedTickers = matchedSector ? matchedSector.tickers.filter(tk => fullLower.includes(tk.toLowerCase())) : [];
  return { matchedSector, impact, impactReason, mentionedTickers };
}

// Fallback berita pasar modal riil Indonesia (Google News RSS IDX) tanpa biaya
// dan tanpa batas kuota jika OpenRouter/Claude tidak tersedia/kehabisan kredit.
async function fetchSectoralNewsViaRss() {
  const resp = await withTimeout(fetch('https://news.google.com/rss/search?q=saham+IHSG+bursa+efek+indonesia&hl=id&gl=ID&ceid=ID:id', {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  }), 10000);
  if (!resp.ok) throw new Error(`RSS_HTTP_${resp.status}`);
  const xml = await resp.text();
  const items = [];
  const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/g) || [];

  let idCounter = 1;
  for (const itemXml of itemMatches.slice(0, 20)) {
    const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/);
    const linkMatch = itemXml.match(/<link>([\s\S]*?)<\/link>/);
    const dateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
    const sourceMatch = itemXml.match(/<source[^>]*>([\s\S]*?)<\/source>/);

    if (!titleMatch || !linkMatch) continue;

    let title = titleMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim();
    const link = linkMatch[1].trim();
    let source = sourceMatch ? sourceMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim() : 'Media Pasar Modal';
    let timeStr = dateMatch ? new Date(dateMatch[1]).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) + ' WIB' : 'Hari ini';

    if (title.includes(' - ')) {
      const parts = title.split(' - ');
      source = parts.pop();
      title = parts.join(' - ');
    }

    const { matchedSector, impact, impactReason, mentionedTickers } = classifySectoralNewsText(title);
    // RSS tier keeps its pre-existing round-robin fallback when no keyword
    // matches, so every RSS item still lands in some sector bucket for the
    // sector-filter UI (unchanged behavior from before this refactor).
    const sector = matchedSector || SECTOR_KEYWORDS[idCounter % SECTOR_KEYWORDS.length];
    const tickers = mentionedTickers.length ? mentionedTickers : [sector.tickers[0]];

    items.push({
      id: `sec_rss_${idCounter++}`,
      sector: sector.key,
      sectorName: sector.name,
      title: title,
      summary: title,
      source: source,
      url: link,
      category: 'Market News',
      impact: impact,
      impactReason: impactReason,
      tickers: tickers,
      time: timeStr
    });
  }

  return items;
}

// GET /analysis/news (fetchInvezgoNews(), lib/invezgo-client.js) — whole-
// market real news, no AI/scraping involved. Preferred FIRST tier (ahead
// of the AI tiers below): structured real data straight from a market-
// data vendor carries no hallucination risk the AI tiers do, and no HTML-
// scraping fragility the RSS tier has. Items arrive with ONLY
// {title,date,content} — no source/url/sector/ticker/impact — so this
// honestly labels source as "Invezgo News" (the real origin of THIS tier,
// not a fabricated publisher byline) and leaves url null (the UI already
// renders a non-link title when url is falsy — see
// 44-sectoral-insight.js's siRenderNewsPanel()) rather than inventing
// either. Sector/tickers come from the SAME classifySectoralNewsText()
// heuristic the RSS tier uses, matched against title+content (Invezgo's
// articles are full-length, giving more text to match than RSS's title-
// only snippets) — impact stays title-only even here (see that
// function's comment: a full article body can contain incidental
// opposite-sentiment phrases a headline won't). Items with no keyword
// match stay sector:null/sectorName:'Pasar Umum' rather than being forced
// into an unrelated bucket (unlike the RSS tier's round-robin, this tier
// has no equivalent legacy behavior to preserve).
async function fetchSectoralNewsViaInvezgo() {
  const result = await fetchInvezgoNews(1);
  if (!result.ok) throw new Error(`INVEZGO_NEWS_${result.reason || 'UNAVAILABLE'}`);

  return (result.items || []).map((item, idx) => {
    const { matchedSector, impact, impactReason, mentionedTickers } = classifySectoralNewsText(item.title, item.content);
    const content = String(item.content || '');
    const summary = content.length > 220 ? content.slice(0, 220).trim() + '…' : content;
    const time = item.date ? new Date(item.date).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) + ' WIB' : 'Hari ini';

    return {
      id: `sec_inv_${idx + 1}`,
      sector: matchedSector ? matchedSector.key : null,
      sectorName: matchedSector ? matchedSector.name : 'Pasar Umum',
      title: item.title,
      summary: summary || item.title,
      // Invezgo tidak memberi URL artikel, tetapi memberi isi lengkapnya: UI membukanya di dalam aplikasi saat kartu diklik.
      content: content.length > 12000 ? content.slice(0, 12000).trim() + '…' : content,
      publishedAt: item.date || null,
      source: 'Invezgo News',
      url: null,
      category: 'Market News',
      impact: impact,
      impactReason: impactReason,
      tickers: mentionedTickers,
      time: time
    };
  });
}

app.get('/api/sectoral-news', async (req, res) => {
  const targetSector = (req.query.sector || '').trim().toLowerCase();
  const force = req.query.force === 'true';
  const now = Date.now();
  const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

  let newsList = [];
  let dataUnavailable = true;
  let unavailableReason = 'Layanan berita pasar sedang tidak tersedia.';

  // Check cache
  if (!force && sectoralNewsCache.data && (now - sectoralNewsCache.timestamp < CACHE_TTL_MS)) {
    newsList = sectoralNewsCache.data;
    dataUnavailable = false;
  } else {
    let resolved = false;

    // 1. Invezgo DULU (data real, bukan AI/scraping — lihat
    // fetchSectoralNewsViaInvezgo() di atas untuk alasan urutan ini)
    try {
      const invezgoNews = await fetchSectoralNewsViaInvezgo();
      if (Array.isArray(invezgoNews) && invezgoNews.length >= 3) {
        sectoralNewsCache = { data: invezgoNews, timestamp: now, rateLimitedUntil: 0 };
        newsList = invezgoNews;
        dataUnavailable = false;
        resolved = true;
      } else {
        unavailableReason = 'Invezgo tidak mengembalikan cukup berita, mencoba AI.';
      }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      console.warn('Invezgo sectoral-news notice, mencoba AI sebagai cadangan:', msg);
      unavailableReason = 'Invezgo tidak tersedia, mencoba cadangan AI.';
    }

    // 2. OpenRouter sebagai CADANGAN AI
    const orConfig = resolved ? null : getOpenRouterConfig();
    if (orConfig) {
      try {
        const parsed = await fetchSectoralNewsViaOpenRouter(orConfig);
        if (Array.isArray(parsed) && parsed.length >= 3) {
          sectoralNewsCache = { data: parsed, timestamp: now, rateLimitedUntil: 0 };
          newsList = parsed;
          dataUnavailable = false;
          resolved = true;
        } else {
          unavailableReason = 'Respons OpenRouter tidak valid atau terlalu sedikit hasil.';
        }
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        console.warn('OpenRouter sectoral-news notice, mencoba Claude sebagai cadangan:', msg);
        unavailableReason = 'Gagal menghubungi OpenRouter, mencoba cadangan.';
      }
    }

    // 3. Claude sebagai CADANGAN AI
    if (!resolved) {
      const ai = getAiClient();
      if (ai && now > sectoralNewsCache.rateLimitedUntil) {
        try {
          const { response } = await callClaudeWithRetry(
            ai,
            {
              max_tokens: 2048,
              messages: [{ role: 'user', content: buildSectoralNewsPrompt() }]
            },
            { timeoutMs: 15000, maxRetries: 1 }
          );

          const rawText = claudeExtractText(response);
          const parsed = extractSectoralNewsJsonArray(rawText);
          if (Array.isArray(parsed) && parsed.length >= 3) {
            sectoralNewsCache = { data: parsed, timestamp: now, rateLimitedUntil: 0 };
            newsList = parsed;
            dataUnavailable = false;
            resolved = true;
          } else if (parsed === null) {
            unavailableReason = 'Respons AI tidak dapat diproses.';
          } else {
            unavailableReason = 'Respons AI tidak valid atau terlalu sedikit hasil.';
          }
        } catch (err) {
          const msg = (err && err.message) ? err.message : String(err);
          const status = err && (err.status || err.code);
          console.warn('Claude sectoral-news notice:', { message: msg, name: err && err.name, status });
          if (status === 429 || msg.includes('429') || msg.includes('rate_limit') || msg.includes('quota')) {
            sectoralNewsCache.rateLimitedUntil = now + 120000;
            unavailableReason = 'Kuota AI harian tercapai, mencoba feed berita.';
          } else {
            unavailableReason = 'Gagal menghubungi layanan AI.';
          }
        }
      } else if (!ai && !orConfig) {
        unavailableReason = 'AI belum dikonfigurasi di server.';
      }
    }

    // 4. Fallback Feed Berita Finansial Riil (Google News RSS IDX)
    if (!resolved) {
      try {
        const rssNews = await fetchSectoralNewsViaRss();
        if (Array.isArray(rssNews) && rssNews.length >= 3) {
          sectoralNewsCache = { data: rssNews, timestamp: now, rateLimitedUntil: 0 };
          newsList = rssNews;
          dataUnavailable = false;
          resolved = true;
        }
      } catch (rssErr) {
        console.warn('RSS sectoral-news notice:', rssErr && rssErr.message);
      }
    }
  }

  // Filter by sector if requested
  if (targetSector && targetSector !== 'all') {
    const filtered = newsList.filter(item => {
      const s1 = String(item.sector || '').toLowerCase();
      const s2 = String(item.sectorName || '').toLowerCase();
      return s1.includes(targetSector) || s2.includes(targetSector) || targetSector.includes(s1);
    });
    return res.json({
      success: true,
      sector: targetSector,
      count: filtered.length,
      timestamp: now,
      dataUnavailable: dataUnavailable,
      message: dataUnavailable ? unavailableReason : undefined,
      headlines: filtered
    });
  }

  return res.json({
    success: true,
    count: newsList.length,
    timestamp: now,
    dataUnavailable: dataUnavailable,
    message: dataUnavailable ? unavailableReason : undefined,
    headlines: newsList
  });
});
app.post('/api/ai/portfolio-advice', aiRateLimiter, async (req, res) => {
  const { portfolioSummary, metrics, hfMetrics, ihsg } = req.body || {};
  const geminiConfig = getGeminiConfig();
  const ai = getAiClient();
  if (!geminiConfig && !ai) {
    return res.status(400).json({ success: false, error: 'GEMINI_API_KEY atau ANTHROPIC_API_KEY belum dikonfigurasi di server.' });
  }

  const prompt = `Anda adalah seorang hedge fund portfolio manager dan analis saham senior IDX yang sangat tajam, objektif, dan profesional.
Analisis data portofolio investor Indonesia berikut ini secara mendalam ala tearsheet institusional:
- Ringkasan AUM & Modal: ${JSON.stringify(portfolioSummary || {})}
- Metrik Risiko & Portofolio: ${JSON.stringify(metrics || {})}
- Metrik Hedge Fund & Risiko Tersesuaikan (Sharpe/Sortino/Calmar/MaxDD/HHI): ${JSON.stringify(hfMetrics || {})}
- Posisi IHSG Terkini: ${ihsg || 'N/A'}

Cari data TERKINI via web search untuk sentimen pasar IDX, arah BI rate, kurs USD/IDR, suku bunga The Fed, dan pergerakan komoditas terkait.
Berikan analisis terstruktur dalam Bahasa Indonesia yang tegas dan berbobot dengan bagian berikut:
1. **Evaluasi Kinerja & Risiko Tersesuaikan**: Analisis return vs risiko (Sharpe/Sortino) dan performa relatif terhadap IHSG.
2. **Kondisi Makroekonomi & Sektoral**: Hubungkan sentimen makro terkini (suku bunga, mata uang, komoditas) dengan eksposur emiten utama portofolio.
3. **Analisis Konsentrasi & Drawdown**: Evaluasi indeks HHI, konsentrasi posisi terbesar, dan potensi risiko penurunan (VaR & Max Drawdown).
4. **Rekomendasi Rebalancing & Eksekusi Konkret**: Berikan 3-4 rekomendasi tindakan spesifik (misal trim posisi over-weighted, cut-loss disiplin pada saham lagging, atau rebalancing sektor).

Gunakan format markdown yang rapi, tegas, dan profesional. Tutup dengan disclaimer bahwa ini bukan rekomendasi investasi mutlak.`;

  // 1. Coba Gemini terlebih dahulu (Primary)
  if (geminiConfig) {
    try {
      const { text, rawData } = await callGeminiTextWithRetry(prompt, {
        timeoutMs: 20000,
        maxRetries: 1,
        tools: [{ googleSearch: {} }]
      });
      if (text) {
        const hasGrounding = !!(rawData?.candidates?.[0]?.groundingMetadata?.groundingChunks?.length);
        return res.json({
          success: true,
          analysis: text,
          grounded: hasGrounding
        });
      }
    } catch (geminiErr) {
      console.warn('Gemini portfolio advice notice, mencoba Claude sebagai cadangan:', geminiErr?.message || geminiErr);
    }
  }

  // 2. Coba Claude (Backup)
  if (ai) {
    try {
      const { response } = await callClaudeWithRetry(
        ai,
        {
          max_tokens: 4096,
          tools: [{ type: 'web_search_20260209', name: 'web_search' }],
          messages: [{ role: 'user', content: prompt }]
        },
        { timeoutMs: 15000, maxRetries: 2 }
      );

      const text = claudeExtractText(response);
      const groundingChunks = claudeExtractGroundingChunks(response);

      return res.json({
        success: true,
        analysis: text,
        grounded: groundingChunks.length > 0
      });
    } catch (err) {
      console.error('Claude portfolio advice error:', err);
      return res.status(500).json({ success: false, error: publicErrorMessage(err, 'Gagal menghasilkan analisis AI.') });
    }
  }

  return res.status(500).json({ success: false, error: 'Gagal menghasilkan analisis AI dari seluruh provider.' });
});

// MONEYWATCH PRO AI AGENT — INSTITUTIONAL MULTI-ASSET ANALYST

// BEI (Bursa Efek Indonesia) Trading Rules Engine
const BEI_RULES = {
  getTickSize(price) {
    const p = Math.max(1, Number(price) || 1);
    if (p < 200) return 1;
    if (p < 500) return 2;
    if (p < 2000) return 5;
    if (p < 5000) return 10;
    return 25;
  },
  getMaxStepChange(price) {
    return this.getTickSize(price) * 10;
  },
  alignToTick(price, direction = 'nearest') {
    const p = Math.max(1, Number(price) || 1);
    const tick = this.getTickSize(p);
    if (direction === 'up') return Math.ceil(p / tick) * tick;
    if (direction === 'down') return Math.floor(p / tick) * tick;
    return Math.round(p / tick) * tick;
  },
  getAraArb(prevPrice) {
    const prev = Math.max(1, Number(prevPrice) || 1);
    let maxPct = 0.25;
    if (prev < 200) maxPct = 0.35;
    else if (prev > 5000) maxPct = 0.20;

    const rawAra = prev * (1 + maxPct);
    const rawArb = prev * (1 - maxPct);

    const araPrice = this.alignToTick(rawAra, 'down');
    const arbPrice = this.alignToTick(rawArb, 'up');

    return {
      prevPrice: prev,
      araPrice,
      arbPrice,
      araPct: Number((maxPct * 100).toFixed(1)),
      arbPct: Number((maxPct * 100).toFixed(1)),
      tickSize: this.getTickSize(prev)
    };
  }
};

// Institutional Master Database for IDX & Global Assets
const STOCK_REGISTRY = {
  'BBCA': { name: 'Bank Central Asia Tbk.', price: 8900, sector: 'Keuangan', beta: 0.82, per: 18.5, pbv: 4.3, roe: 23.4, roa: 3.8, der: 4.8, npm: 46.2, grossDivYield: 3.2, eps: 481, bvps: 2070, fairPrice: 9400, moat: 'Wide Moat (CASA & Network)' },
  'BBRI': { name: 'Bank Rakyat Indonesia Tbk.', price: 4950, sector: 'Keuangan', beta: 0.91, per: 11.8, pbv: 2.2, roe: 19.1, roa: 2.9, der: 5.2, npm: 32.5, grossDivYield: 6.8, eps: 419, bvps: 2250, fairPrice: 5600, moat: 'Wide Moat (Micro-banking & Kupedes)' },
  'BMRI': { name: 'Bank Mandiri Tbk.', price: 5650, sector: 'Keuangan', beta: 0.88, per: 10.4, pbv: 2.1, roe: 20.8, roa: 2.8, der: 5.5, npm: 38.1, grossDivYield: 5.9, eps: 543, bvps: 2690, fairPrice: 6500, moat: 'Wide Moat (Wholesale & Corporate Banking)' },
  'BBNI': { name: 'Bank Negara Indonesia Tbk.', price: 4820, sector: 'Keuangan', beta: 0.95, per: 8.7, pbv: 1.2, roe: 14.5, roa: 1.9, der: 5.8, npm: 25.4, grossDivYield: 5.2, eps: 554, bvps: 4016, fairPrice: 5800, moat: 'Narrow Moat (State-Owned Bank)' },
  'TLKM': { name: 'Telkom Indonesia Tbk.', price: 3150, sector: 'Infrastruktur / Telco', beta: 0.72, per: 12.6, pbv: 2.3, roe: 18.2, roa: 8.4, der: 0.8, npm: 16.8, grossDivYield: 5.5, eps: 250, bvps: 1370, fairPrice: 3800, moat: 'Wide Moat (Fiber Infra & Indihome)' },
  'ASII': { name: 'Astra International Tbk.', price: 4720, sector: 'Perindustrian & Otomotif', beta: 1.05, per: 6.2, pbv: 0.9, roe: 15.1, roa: 7.2, der: 0.4, npm: 9.8, grossDivYield: 7.5, eps: 761, bvps: 5244, fairPrice: 6200, moat: 'Narrow Moat (Distribution Network)' },
  'INDF': { name: 'Indofood Sukses Makmur Tbk.', price: 6250, sector: 'Konsumer Primer', beta: 0.78, per: 6.8, pbv: 0.9, roe: 13.6, roa: 5.4, der: 0.9, npm: 7.8, grossDivYield: 5.1, eps: 919, bvps: 6940, fairPrice: 8200, moat: 'Wide Moat (FMCG Supply Chain)' },
  'ICBP': { name: 'Indofood CBP Sukses Makmur Tbk.', price: 9450, sector: 'Konsumer Primer', beta: 0.71, per: 13.5, pbv: 2.4, roe: 18.0, roa: 7.8, der: 1.1, npm: 12.4, grossDivYield: 3.8, eps: 700, bvps: 3937, fairPrice: 11500, moat: 'Wide Moat (Indomie Brand Monopoly)' },
  'UNVR': { name: 'Unilever Indonesia Tbk.', price: 2680, sector: 'Konsumer Primer', beta: 0.65, per: 21.2, pbv: 18.4, roe: 86.8, roa: 24.1, der: 2.3, npm: 12.1, grossDivYield: 4.8, eps: 126, bvps: 145, fairPrice: 2800, moat: 'Narrow Moat (Facing Stiff Competition)' },
  'PGEO': { name: 'Pertamina Geothermal Energy Tbk.', price: 1220, sector: 'Energi / Green Power', beta: 1.10, per: 15.2, pbv: 1.5, roe: 10.2, roa: 5.8, der: 0.5, npm: 38.4, grossDivYield: 3.6, eps: 80, bvps: 813, fairPrice: 1500, moat: 'Wide Moat (Geothermal WKP Concessions)' },
  'ADRO': { name: 'Adaro Energy Indonesia Tbk.', price: 2680, sector: 'Energi & Batu Bara', beta: 1.28, per: 3.8, pbv: 0.8, roe: 21.5, roa: 14.2, der: 0.3, npm: 25.1, grossDivYield: 14.2, eps: 705, bvps: 3350, fairPrice: 3400, moat: 'Narrow Moat (Low Cost Coal Mining)' },
  'PTBA': { name: 'Bukit Asam Tbk.', price: 3210, sector: 'Energi & Batu Bara', beta: 1.22, per: 5.4, pbv: 1.4, roe: 26.2, roa: 16.8, der: 0.4, npm: 18.9, grossDivYield: 12.8, eps: 594, bvps: 2292, fairPrice: 3800, moat: 'Narrow Moat (BUMN Domestic Market Obligation)' },
  'ANTM': { name: 'Aneka Tambang Tbk.', price: 1640, sector: 'Barang Baku & Nikel/Emas', beta: 1.35, per: 14.1, pbv: 1.6, roe: 11.5, roa: 6.9, der: 0.3, npm: 6.8, grossDivYield: 4.2, eps: 116, bvps: 1025, fairPrice: 1950, moat: 'Narrow Moat (Gold Refining & Nickel Mines)' },
  'GOTO': { name: 'GoTo Gojek Tokopedia Tbk.', price: 68, sector: 'Teknologi', beta: 1.45, per: -12.4, pbv: 0.7, roe: -5.8, roa: -4.1, der: 0.1, npm: -18.2, grossDivYield: 0.0, eps: -5.5, bvps: 97, fairPrice: 85, moat: 'Narrow Moat (On-Demand & Ecosystem)' },
  'KLBF': { name: 'Kalbe Farma Tbk.', price: 1560, sector: 'Kesehatan & Farmasi', beta: 0.68, per: 22.8, pbv: 3.4, roe: 15.2, roa: 11.8, der: 0.2, npm: 10.4, grossDivYield: 2.4, eps: 68, bvps: 458, fairPrice: 1800, moat: 'Wide Moat (Pharma Distribution)' }
};

// Core Execution Tools Handlers
// Item #2 dari roadmap AI Copilot (2026-09-11, INCIDENT_LOG.md): saran
// perbaikan berbasis ATURAN (bukan ML) — deteksi kondisi objektif dari
// data portofolio yang sudah dikirim client, dibandingkan ke Risk Gate
// resmi aplikasi. Nilai di sini HARUS sama persis dengan
// RISK_POLICY.MAX_POSITION_PCT/MIN_CASH_BUFFER_PCT (public/js/
// 38-ai-autonomous-trading.js, dipakai assessRiskGate() untuk AI Paper
// Trading) dan FINANCIAL_POLICY.md §7 — dijaga oleh drift-detector test
// di test_financial_policy.js. server.js tidak bisa require() file
// browser itu langsung, jadi nilainya diduplikasi di sini secara sengaja
// (bukan diimpor) dan diverifikasi tetap sinkron lewat test.
//
// Catatan disclosure: cek_portofolio_user's `concentrationWarning` (di
// bawah) dan cek_saldo_rdn's `liquidityStatus` sudah lebih dulu punya
// ambang batas SENDIRI (25% / <5%-nya>30%) untuk kategorisasi umum gaya
// institusional — BUKAN diubah di sini (di luar cakupan kerja ini,
// mengubahnya adalah keputusan kebijakan tersendiri). riskGateFindings
// di bawah adalah pemeriksaan BARU yang eksplisit dibandingkan ke angka
// Risk Gate yang benar-benar disetujui/ditegakkan (§7), bukan pengganti.
const PORTFOLIO_RISK_POLICY = {
  MAX_POSITION_PCT: 15,   // must equal RISK_POLICY.MAX_POSITION_PCT
  MIN_CASH_BUFFER_PCT: 20 // must equal RISK_POLICY.MIN_CASH_BUFFER_PCT
};

function computePortfolioRiskGateFindings(positions, computedAum, rdnCash) {
  const findings = [];
  if (computedAum <= 0) return findings;

  (positions || []).forEach(p => {
    const weightPct = Number(p.aumWeightPct || p.weightPct || 0);
    if (weightPct > PORTFOLIO_RISK_POLICY.MAX_POSITION_PCT) {
      findings.push({
        type: 'concentration',
        ticker: p.ticker,
        weightPct: weightPct,
        limitPct: PORTFOLIO_RISK_POLICY.MAX_POSITION_PCT,
        message: `${p.ticker} mencapai ${weightPct}% dari AUM, melebihi batas maksimum posisi tunggal Risk Gate (${PORTFOLIO_RISK_POLICY.MAX_POSITION_PCT}%). Pertimbangkan trim sebagian untuk kembali ke batas aman.`
      });
    }
  });

  const cashPct = (Math.max(0, rdnCash) / computedAum) * 100;
  if (cashPct < PORTFOLIO_RISK_POLICY.MIN_CASH_BUFFER_PCT) {
    findings.push({
      type: 'cash_buffer',
      cashPct: Number(cashPct.toFixed(2)),
      limitPct: PORTFOLIO_RISK_POLICY.MIN_CASH_BUFFER_PCT,
      message: `Kas RDN hanya ${cashPct.toFixed(1)}% dari AUM, di bawah batas minimum bantalan kas Risk Gate (${PORTFOLIO_RISK_POLICY.MIN_CASH_BUFFER_PCT}%). Portofolio kurang siap menyerap koreksi atau peluang Buy on Weakness.`
    });
  }

  return findings;
}

// FIX: sebelumnya cek_harga cuma bisa 15 ticker dari STOCK_REGISTRY statis,
// padahal loadBaseUniverse() (900+ ticker dari js/01-data.js) dan
// fetchYahooQuote() (Yahoo Finance real-time, server-side, tanpa CORS)
// SUDAH ADA dan dipakai modul lain (IDX Pipeline) — cuma belum disambung ke
// AI agent. Sekarang cek_harga pakai universe 900+ dulu + fetch live Yahoo;
// STOCK_REGISTRY cuma fallback tambahan untuk beta/sektor 15 ticker populer.
async function executeAgentTool(toolName, args, userContext = {}) {
  const holdings = userContext.holdings || [];
  const rdnCash = Number(userContext.rdnCash) || 0;
  const totalAum = Number(userContext.totalAum) || 0;
  const sekuritas = userContext.sekuritas || 'Stockbit';

  switch (toolName) {
    case 'cek_harga': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase().replace('.JK', '').replace('.US', '');
      const universe = loadBaseUniverse();
      const uItem = universe[raw];
      const item = STOCK_REGISTRY[raw]; // fallback tambahan: beta/sektor untuk 15 ticker populer

      if (!uItem && !item) {
        return {
          found: false,
          ticker: raw,
          error: `Data harga untuk ticker ${raw} tidak ditemukan dalam database BEI.`
        };
      }

      // Coba harga live Yahoo Finance dulu (server-side, real-time)
      let livePrice = (userContext.livePrices && userContext.livePrices[raw]) || 0;
      let priceSource = livePrice ? 'client_live' : null;
      if (!livePrice) {
        try {
          const quote = await fetchYahooQuote(raw);
          // INV-004 follow-up: fetchYahooQuote() can return a fabricated
          // last-resort price (isSimulated:true) that is still > 0 — a
          // plain `quote.price > 0` check can't tell it apart from a real
          // Yahoo price, so it would get labeled priceSource
          // 'yahoo_finance_server' (implying real, live, server-fetched)
          // when it's actually a synthetic placeholder. Exclude it here so
          // the AI's own price-lookup tool doesn't misreport its source.
          if (quote && !quote.isSimulated && quote.price > 0) { livePrice = quote.price; priceSource = 'yahoo_finance_server'; }
        } catch (e) { /* fall through ke fallback statis */ }
      }

      const price = livePrice || (item ? item.price : (uItem ? uItem.basePrice : 1000)) || 1000;
      if (!priceSource) priceSource = 'static_fallback';
      const beiCalc = BEI_RULES.getAraArb(price);

      return {
        found: true,
        ticker: raw,
        name: item ? item.name : (uItem ? uItem.name : `${raw} Tbk.`),
        price: price,
        priceSource: priceSource, // transparansi: dari mana harga ini berasal
        sector: item ? item.sector : (uItem ? uItem.sector : 'Pasar Reguler BEI'),
        beta: item ? item.beta : (uItem ? uItem.beta : 1.0),
        tickSize: beiCalc.tickSize,
        maxStepChange: BEI_RULES.getMaxStepChange(price),
        araPrice: beiCalc.araPrice,
        arbPrice: beiCalc.arbPrice,
        araPercent: `+${beiCalc.araPct}%`,
        arbPercent: `-${beiCalc.arbPct}%`,
        regulationRule: `Fraksi harga Rp ${beiCalc.tickSize}, Batas ARA Rp ${beiCalc.araPrice.toLocaleString('id-ID')} (+${beiCalc.araPct}%), Batas ARB Rp ${beiCalc.arbPrice.toLocaleString('id-ID')} (-${beiCalc.arbPct}%)`
      };
    }

    case 'cek_sinyal_teknikal': {
      // Fase 2 "AI Signal Reflection Log" (2026-09-17): titik satu-satunya di
      // seluruh StockChat/Copilot yang mengembalikan sinyal TERSTRUKTUR
      // (enum, bukan teks bebas) — computeStockSignal() yang sama dipakai
      // Market Radar/AI Trading Scanner. Sengaja tool TERPISAH dari
      // cek_harga/cek_fundamental (yang cuma data mentah, tanpa verdict):
      // client (41-stockchat-cockpit.js/28-decisiontools.js) mendeteksi
      // panggilan tool INI secara spesifik di toolCalls untuk dicatat ke
      // ai_signal_log — memparsing teks jawaban AI untuk itu akan rapuh,
      // sementara AI ini justru diinstruksikan TIDAK PERNAH memberi sinyal
      // definitif secara verbal (Aturan Perilaku #1).
      const raw = (args.ticker || 'BBCA').trim().toUpperCase().replace('.JK', '').replace('.US', '');
      try {
        const signal = await computeStockSignal(raw);

        // REVIEW-sentinel guard (Fase 3, 2026-09-17, terinspirasi
        // TauricResearch/TradingAgents): ai_signal_log.signal_action punya
        // CHECK constraint enum tetap (lihat sql/schema_migration.sql:
        // STRONG BUY/BUY/HOLD/WATCH/AVOID/SELL/REVIEW). Kalau
        // computeStockSignal() suatu saat berubah dan mengembalikan nilai
        // di luar enum itu (drift dari constraint DB), jangan diteruskan
        // apa adanya (nanti Supabase INSERT gagal diam-diam saat dicatat
        // logAiSignalToReflectionLog()) dan JANGAN diam-diam dianggap
        // 'HOLD' — tandai eksplisit 'REVIEW' supaya kegagalannya terlihat.
        const KNOWN_SIGNALS = ['STRONG BUY', 'BUY', 'HOLD', 'WATCH', 'AVOID', 'SELL', 'NO DATA'];
        if (signal.signal && !KNOWN_SIGNALS.includes(signal.signal)) {
          signal.signal = 'REVIEW';
          signal.reviewReason = 'computeStockSignal() mengembalikan nilai sinyal di luar enum yang dikenal — ditandai REVIEW, bukan diasumsikan HOLD.';
        }

        // Fase 3: sertakan riwayat sinyal TER-RESOLUSI untuk TICKER INI SAJA
        // (userContext.aiSignalHistory dikirim client apa adanya lintas
        // ticker — lihat getAiSignalHistorySummary() di 00-config.js —
        // filter per-ticker baru bisa dilakukan di sini karena `raw` baru
        // diketahui setelah tool call ini terjadi). Supaya AI bisa mengutip
        // track record nyata, bukan menyajikan analisa dengan tabula rasa.
        const history = Array.isArray(userContext.aiSignalHistory) ? userContext.aiSignalHistory : [];
        signal.pastSignals = history.filter((h) => h && String(h.ticker || '').toUpperCase() === raw).slice(0, 3);

        return signal;
      } catch (e) {
        return { ticker: raw, signal: 'NO DATA', error: publicErrorMessage(e, 'Gagal menghitung sinyal teknikal.'), pastSignals: [] };
      }
    }

    case 'cek_fundamental': {
      // FIX: sebelumnya HANYA STOCK_REGISTRY (15 ticker statis). Sekarang
      // coba IDX Stock Screener dulu (endpoint resmi idx.co.id, real,
      // mencakup ~900 saham, di-cache 24 jam via fetchIdxStockScreener()).
      // STOCK_REGISTRY tetap dipakai sebagai pelengkap untuk 15 ticker
      // populer yang sudah punya data kualitatif manual (moat, dividend
      // yield) yang tidak disediakan screener.
      const raw = (args.ticker || 'BBCA').trim().toUpperCase().replace('.JK', '').replace('.US', '');
      const item = STOCK_REGISTRY[raw];
      const screener = await fetchIdxStockScreener();
      const sItem = screener ? screener[raw] : null;

      if (!sItem && !item) {
        return {
          found: false,
          ticker: raw,
          error: `Data fundamental untuk ticker ${raw} tidak tersedia dalam database analitik. Tidak dapat memverifikasi rasio keuangan.`
        };
      }

      const source = sItem ? 'idx_screener_real' : 'static_fallback_15ticker';
      const per = sItem ? sItem.per : item.per;
      const pbv = sItem ? sItem.pbv : item.pbv;
      const roe = sItem ? sItem.roe : item.roe;
      const roa = sItem ? sItem.roa : item.roa;
      const der = sItem ? sItem.der : item.der;
      const npm = sItem ? sItem.npm : item.npm;
      const name = sItem ? sItem.name : item.name;
      const sector = sItem ? sItem.sector : item.sector;

      let price = (userContext.livePrices && userContext.livePrices[raw]) || (item ? item.price : 0);
      if (!price) {
        // INV-004 follow-up: exclude a simulated/fabricated quote — same
        // reasoning as cek_harga above.
        try { const q = await fetchYahooQuote(raw); if (q && !q.isSimulated && q.price > 0) price = q.price; } catch (e) { /* fallback di bawah */ }
      }
      if (!price) price = 1000;

      // EPS/BVPS diturunkan dari rasio real per ticker (bukan hardcoded) kalau
      // sumbernya screener; fair price pakai estimasi Graham sederhana
      // (sqrt(22.5 × EPS × BVPS)) — LABELED sebagai estimasi, bukan data pasti.
      // Kalau ticker ada di STOCK_REGISTRY, pakai eps/bvps/moat manual yang
      // sudah tercatat di sana (lebih presisi) sebagai pelengkap/override.
      const eps = item ? item.eps : (per > 0 ? Math.round(price / per) : 0);
      const bvps = item ? item.bvps : (pbv > 0 ? Math.round(price / pbv) : 0);
      const fairPriceEstimate = item ? item.fairPrice : (eps > 0 && bvps > 0 ? Math.round(Math.sqrt(22.5 * eps * bvps)) : 0);
      const grossDivYield = item ? item.grossDivYield : null; // tidak tersedia dari screener
      const moat = item ? item.moat : 'Belum ada analisis moat kualitatif untuk ticker ini (di luar 15 ticker populer)';

      const mosPct = fairPriceEstimate > 0 ? Number(((fairPriceEstimate - price) / fairPriceEstimate * 100).toFixed(1)) : 0;

      // INV-009: per/pbv/roe/roa/der/npm can now be null (unreported by IDX
      // screener for this ticker), not a fabricated 0 — format that
      // honestly instead of printing "null%"/"null" to the user/AI.
      const fmtPct = (v) => (v === null || v === undefined) ? 'Data tidak tersedia' : `${v}%`;
      const fmtNum = (v) => (v === null || v === undefined) ? 'Data tidak tersedia' : v;

      return {
        found: true,
        ticker: raw,
        dataSource: source,
        name: name,
        sector: sector,
        currentPrice: price,
        per: fmtNum(per),
        pbv: fmtNum(pbv),
        roe: fmtPct(roe),
        roa: fmtPct(roa),
        der: fmtNum(der),
        npm: fmtPct(npm),
        eps: `Rp ${eps.toLocaleString('id-ID')}`,
        bvps: `Rp ${bvps.toLocaleString('id-ID')}`,
        grossDividendYield: grossDivYield !== null ? `${grossDivYield}%` : 'Data tidak tersedia dari sumber real',
        fairPriceGrahamBuffett: fairPriceEstimate > 0 ? `Rp ${fairPriceEstimate.toLocaleString('id-ID')}${item ? '' : ' (estimasi dari rasio real, bukan data pasti)'}` : 'Tidak dapat dihitung',
        marginOfSafety: `${mosPct}%`,
        moatAnalysis: moat,
        valuationStatus: mosPct > 15 ? 'UNDERVALUED (Margin of Safety Kuat)' : (mosPct < -15 ? 'OVERVALUED' : 'FAIR VALUE')
      };
    }

    case 'cek_portofolio_user': {
      const filter = (args.filterAsset || 'all').toLowerCase();
      let activeHoldings = holdings.slice();

      if (filter === 'saham') {
        activeHoldings = activeHoldings.filter(h => !h.type || h.type === 'saham');
      }

      if (activeHoldings.length === 0 && (!rdnCash || rdnCash === 0)) {
        return {
          totalPositionsCount: 0,
          totalHoldingsValue: 0,
          totalAum: 0,
          cashRdn: 0,
          cashRatioPct: 0,
          positions: [],
          concentrationWarning: 'Portofolio saat ini masih kosong / mode demo (0 aset tercatat).',
          riskGateFindings: [],
          message: 'Portofolio pengguna saat ini belum memiliki transaksi atau posisi aset aktif.'
        };
      }

      const totalVal = activeHoldings.reduce((sum, h) => sum + (Number(h.mv) || ((Number(h.lot) || 0) * 100 * (Number(h.last || h.avg) || 0))), 0);
      const computedAum = totalVal + Math.max(0, rdnCash);

      const mapped = activeHoldings.map(h => {
        const lot = Number(h.lot) || 0;
        const shares = lot * 100;
        const avg = Number(h.avg) || 0;
        const last = Number(h.last || h.avg) || 0;
        const mv = Number(h.mv) || (shares * last);
        const cost = shares * avg;
        const pnlRp = mv - cost;
        const pnlPct = cost > 0 ? (pnlRp / cost * 100) : 0;
        const weightPct = computedAum > 0 ? (mv / computedAum * 100) : 0;

        return {
          ticker: h.ticker || 'N/A',
          name: h.name || h.ticker,
          lot: lot,
          shares: shares,
          avgPrice: avg,
          currentPrice: last,
          marketValue: mv,
          floatingPnlRp: pnlRp,
          floatingPnlPct: Number(pnlPct.toFixed(2)),
          aumWeightPct: Number(weightPct.toFixed(2))
        };
      }).sort((a, b) => b.marketValue - a.marketValue);

      const top1Weight = mapped.length > 0 ? mapped[0].aumWeightPct : 0;

      return {
        totalPositionsCount: mapped.length,
        totalHoldingsValue: totalVal,
        totalAum: computedAum,
        cashRdn: rdnCash,
        cashRatioPct: computedAum > 0 ? Number((rdnCash / computedAum * 100).toFixed(2)) : 0,
        positions: mapped,
        concentrationWarning: top1Weight > 25 ? `Posisi terbesar (${mapped[0]?.ticker}) mencakup ${top1Weight}% AUM (di atas batas diversifikasi institusi 20-25%).` : 'Konsentrasi aset dalam batas diversifikasi yang wajar (<25%).',
        // Item #2: pemeriksaan EKSPLISIT terhadap Risk Gate resmi (§7),
        // terpisah dari concentrationWarning di atas (ambang 25% institusi
        // umum, bukan angka Risk Gate yang disetujui).
        riskGateFindings: computePortfolioRiskGateFindings(mapped, computedAum, rdnCash)
      };
    }

    case 'cek_saldo_rdn': {
      const totalStockVal = holdings.reduce((sum, h) => sum + (Number(h.mv) || 0), 0);
      const computedAum = totalStockVal + Math.max(0, rdnCash);
      const cashPct = computedAum > 0 ? (rdnCash / computedAum * 100) : 0;

      return {
        rdnCashBalance: rdnCash,
        totalHoldingsMarketValue: totalStockVal,
        totalAUM: computedAum,
        cashAllocationPct: Number(cashPct.toFixed(2)),
        activeSekuritas: sekuritas,
        liquidityStatus: cashPct < 5 ? 'Sangat Rendah (<5% Kas, rentan risiko margin call/tidak siap serap koreksi)' : (cashPct > 30 ? 'Kas Tinggi (>30%, daya beli kuat namun ada cash drag)' : 'Optimal (5%-20% Kas Standar Institusional)')
      };
    }

    case 'cek_kepemilikan_ksei': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase().replace('.JK', '').replace('.US', '');
      const kseiData = getStoredKseiData();
      const stockKsei = (kseiData && kseiData.data) ? kseiData.data[raw] : null;

      if (!stockKsei) {
        return {
          found: false,
          ticker: raw,
          message: `Data pemegang saham KSEI untuk ${raw} belum tersinkronisasi atau emiten tidak memiliki pemegang saham >5% terdaftar di feed KSEI.`
        };
      }

      return {
        found: true,
        ticker: raw,
        reportDate: kseiData.metadata ? kseiData.metadata.reportDate : 'Periode Terkini KSEI',
        totalListedShares: stockKsei.totalShares || 0,
        totalMajorPercent: Number((stockKsei.totalMajorPercent || 0).toFixed(2)),
        estimatedPublicFreeFloatPct: Number((stockKsei.estimatedFreeFloat || 0).toFixed(2)),
        localInstitutionalPct: Number((stockKsei.localPercent || 0).toFixed(2)),
        foreignInstitutionalPct: Number((stockKsei.foreignPercent || 0).toFixed(2)),
        topMajorHolders: (stockKsei.investors || []).slice(0, 5).map(inv => ({
          name: inv.name,
          shares: inv.shares,
          percentage: Number((inv.percentage || 0).toFixed(2)),
          type: inv.investorType || 'Institusi'
        }))
      };
    }

    case 'hitung_simulasi_transaksi_bei': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase();
      const action = (args.action || 'BUY').toUpperCase();
      const lot = Math.max(1, Number(args.lot) || 1);
      const reqPrice = Number(args.price) || (STOCK_REGISTRY[raw]?.price || 1000);
      const userSekuritas = args.sekuritas || sekuritas;

      // Validate BEI Tick Size
      const tick = BEI_RULES.getTickSize(reqPrice);
      const isTickValid = (reqPrice % tick === 0);
      const validPrice = BEI_RULES.alignToTick(reqPrice);

      // Validate ARA/ARB
      const refPrice = STOCK_REGISTRY[raw]?.price || validPrice;
      const araArb = BEI_RULES.getAraArb(refPrice);
      const isWithinAraArb = (validPrice <= araArb.araPrice && validPrice >= araArb.arbPrice);

      const shares = lot * 100;
      const gross = shares * validPrice;

      // Tax & Broker Fees (Standard All-In Indonesian Sekuritas)
      // Beli: ~0.15% - 0.18% (Komisi + PPN 11% + Levy 0.043%)
      // Jual: ~0.25% - 0.28% (Komisi + PPN 11% + Levy 0.043% + PPh Final Jual 0.10%)
      const isBuy = (action === 'BUY');
      const komisiRate = isBuy ? 0.0015 : 0.0025;
      const komisi = Math.round(gross * komisiRate);
      const ppn = Math.round(komisi * 0.11);
      const levy = Math.round(gross * 0.00043);
      const pphFinalJual = isBuy ? 0 : Math.round(gross * 0.0010);
      const totalFee = komisi + ppn + levy + pphFinalJual;
      const netAmount = isBuy ? (gross + totalFee) : (gross - totalFee);

      const rdnAfter = isBuy ? (rdnCash - netAmount) : (rdnCash + netAmount);

      return {
        ticker: raw,
        action: action,
        lot: lot,
        shares: shares,
        requestedPrice: reqPrice,
        executedPrice: validPrice,
        tickSize: tick,
        tickSizeValidation: isTickValid ? 'VALID (Sesuai Fraksi BEI)' : `TIDAK VALID -> Disesuaikan ke fraksi terdekat Rp ${validPrice.toLocaleString('id-ID')}`,
        araArbValidation: isWithinAraArb ? 'VALID (Dalam Batas ARA/ARB)' : `PERINGATAN: Melebihi batas (ARA: Rp ${araArb.araPrice.toLocaleString('id-ID')}, ARB: Rp ${araArb.arbPrice.toLocaleString('id-ID')})`,
        grossAmount: gross,
        feeBreakdown: {
          brokerCommission: komisi,
          ppn11Percent: ppn,
          beiLevy0043Percent: levy,
          pphFinalJual01Percent: pphFinalJual,
          totalTradingFee: totalFee
        },
        netExecutionAmount: netAmount,
        rdnCashBefore: rdnCash,
        rdnCashAfter: rdnAfter,
        rdnSufficient: isBuy ? (rdnCash >= netAmount) : true
      };
    }

    case 'hitung_pajak_dividen': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase();
      const dps = Number(args.dps) || 0;
      let shares = Number(args.lotOrShares) || 0;
      if (shares <= 500) {
        shares = shares * 100; // if entered as lots
      }
      if (!shares) {
        const userHolding = holdings.find(h => (h.ticker || '').toUpperCase() === raw);
        shares = userHolding ? (Number(userHolding.lot || 0) * 100) : 10000;
      }

      const isReinvested = Boolean(args.isReinvested);
      const grossDividend = shares * dps;
      // UU HPP / PPh Pasal 4 ayat 2: Pajak dividen WPOP DN = 10% Final.
      // PMK 18/2021: Bebas PPh (0%) jika diinvestasikan kembali di NKRI min 3 tahun.
      const taxRate = isReinvested ? 0.00 : 0.10;
      const taxAmount = Math.round(grossDividend * taxRate);
      const netDividend = grossDividend - taxAmount;

      const currentPrice = STOCK_REGISTRY[raw]?.price || (dps * 20);
      const grossYield = currentPrice > 0 ? (dps / currentPrice * 100) : 0;
      const netYield = currentPrice > 0 ? ((dps * (1 - taxRate)) / currentPrice * 100) : 0;

      return {
        ticker: raw,
        dividendPerShare: dps,
        sharesOwned: shares,
        lotsOwned: Math.round(shares / 100),
        grossDividendTotal: grossDividend,
        taxRuleApplied: isReinvested ? 'PMK No. 18/PMK.03/2021 (Bebas Pajak 0% Syarat Reinvestasi NKRI 3 Tahun)' : 'PPh Pasal 4 ayat (2) Final (Tarif Pajak 10% WP Orang Pribadi)',
        taxRatePercent: `${(taxRate * 100).toFixed(0)}%`,
        taxDeductionRp: taxAmount,
        netDividendTotal: netDividend,
        grossDividendYield: `${grossYield.toFixed(2)}%`,
        netDividendYield: `${netYield.toFixed(2)}%`,
        mandatoryRuleNote: 'Angka dividen bersih telah dipotong pajak final sesuai regulasi perpajakan pasar modal Indonesia.'
      };
    }

    case 'hitung_proyeksi_risiko_drawdown': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase();
      const item = STOCK_REGISTRY[raw];
      const entry = Number(args.entryPrice) || (item ? item.price : 1000);
      const target = Number(args.targetPrice) || (entry * 1.15);
      const stopLoss = Number(args.stopLossPrice) || (entry * 0.93);

      const upsideRp = target - entry;
      const upsidePct = (upsideRp / entry) * 100;
      const downsideRp = entry - stopLoss;
      const downsidePct = (downsideRp / entry) * 100;
      const rrr = downsideRp > 0 ? (upsideRp / downsideRp) : 0;
      const beta = item ? item.beta : 1.0;

      return {
        ticker: raw,
        entryPrice: entry,
        targetPrice: target,
        stopLossPrice: stopLoss,
        upsidePotential: {
          rupiah: upsideRp,
          percent: `+${upsidePct.toFixed(2)}%`
        },
        maxDrawdownRisk: {
          rupiah: downsideRp,
          percent: `-${downsidePct.toFixed(2)}%`
        },
        riskRewardRatio: `1 : ${rrr.toFixed(2)}`,
        twoSidedEvaluation: rrr >= 2.0 ? 'FAVORABLE (Potensi reward minimal 2x dari risiko drawdown)' : (rrr >= 1.0 ? 'BALANCED (Reward sebanding risiko)' : 'UNFAVORABLE (Risiko drawdown lebih besar daripada target reward)'),
        ihsgStressTestScenarios: {
          ihsgMinus3Pct: `Estimasi koreksi emiten: -${(3 * beta).toFixed(2)}% (Rp ${Math.round(entry * (1 - (0.03 * beta))).toLocaleString('id-ID')})`,
          ihsgMinus5Pct: `Estimasi koreksi emiten: -${(5 * beta).toFixed(2)}% (Rp ${Math.round(entry * (1 - (0.05 * beta))).toLocaleString('id-ID')})`,
          ihsgMinus10Pct: `Estimasi koreksi emiten: -${(10 * beta).toFixed(2)}% (Rp ${Math.round(entry * (1 - (0.10 * beta))).toLocaleString('id-ID')})`
        }
      };
    }

    case 'cek_broker_summary': {
      const raw = (args.ticker || 'BBCA').trim().toUpperCase();
      const timeframe = (args.timeframe || '1D').toUpperCase();
      const item = STOCK_REGISTRY[raw] || { price: 5000, changePercent: 0, volume: 5000000, value: 25000000000 };
      const summary = await generateBrokerSummary(raw, item, timeframe);
      return summary;
    }

    case 'cek_broker_summary_by_broker': {
      const brokerCode = (args.brokerCode || 'AK').trim().toUpperCase();
      const timeframe = (args.timeframe || '1W').toUpperCase();
      const data = await getBrokerSummaryByBroker(brokerCode, timeframe);
      return data;
    }

    // AI Paper Trading performance & lessons-learned — this data lives
    // entirely client-side (localStorage/AI_TRADE_STATE, 38-ai-autonomous-
    // trading.js), so unlike every other tool above the server has ZERO
    // independent access to it: it can only report exactly what the
    // browser sent in userContext.aiPaperTrading (28-decisiontools.js
    // builds it fresh on every Copilot message). Never invent a plausible-
    // looking win rate/trade history when this is absent — matches the
    // Zero Dummy Data principle every other tool here already follows.
    case 'cek_kinerja_ai_trading': {
      const apt = userContext.aiPaperTrading;
      if (!apt || !apt.totalTrades) {
        return {
          hasData: false,
          message: 'Belum ada data trade AI Paper Trading yang tercatat (0 trade tertutup), atau modul AI Trading belum pernah dibuka di sesi browser pengguna. Tidak dapat menganalisa performa/pola kesalahan tanpa data riil — jangan mengarang.'
        };
      }
      return {
        hasData: true,
        totalTrades: apt.totalTrades,
        winningTrades: apt.winningTrades,
        losingTrades: apt.losingTrades,
        winRatePct: apt.winRate,
        profitFactor: apt.profitFactor,
        realizedPnL: apt.realizedPnL,
        maxDrawdownPct: apt.maxDrawdownPct,
        openPositionsCount: apt.openPositionsCount,
        recentClosedTrades: apt.recentClosedTrades || [],
        note: 'AI Paper Trading berjalan di modal virtual terisolasi Rp 100 Juta — bukan trading nyata dengan uang pengguna. lesson/mistake/improvement per trade berasal dari mesin Post-Mortem 10-Point yang sama dipakai di halaman AI Trading > Journal.'
      };
    }

    // Item #3 (2026-09-11): sama seperti aiPaperTrading, inferensi
    // XGBoost berjalan 100% di browser (ONNX runtime, tidak ada endpoint
    // ML di server) — server cuma bisa melaporkan apa yang browser sudah
    // hitung dan kirim via userContext.xgboostPrediction sebelum pesan ini
    // dikirim (sendCopilotPrompt(), 28-decisiontools.js). Kalau kosong,
    // berarti pesan bukan pertanyaan sinyal/prediksi, atau model ONNX
    // belum termuat di browser pengguna — bukan galat.
    case 'cek_prediksi_xgboost': {
      const pred = userContext.xgboostPrediction;
      if (!pred) {
        return {
          hasData: false,
          message: 'Browser pengguna belum menjalankan inferensi XGBoost untuk pesan ini (bukan pertanyaan sinyal/prediksi eksplisit, ticker tidak dikenali, atau model ONNX belum termuat). Jangan mengarang prediksi.'
        };
      }
      return {
        hasData: true,
        ticker: pred.ticker,
        signal: pred.signal,
        probability: pred.probability,
        buyThreshold: pred.buyThreshold,
        sellThreshold: pred.sellThreshold,
        asOfDate: pred.asOfDate,
        modelVersion: pred.modelVersion,
        isSimulatedInputData: pred.isSimulatedData,
        hasProvenSignal: pred.hasProvenSignal,
        liftInfo: pred.liftInfo,
        disclaimer: pred.hasProvenSignal
          ? 'Model ini masih berstatus eksperimen — verifikasi ulang berkala tetap wajib.'
          : 'EKSPERIMEN EDUKASI: model ini TIDAK terbukti punya sinyal prediktif di atas tebak-tebakan acak (lihat ml/README.md). Jangan menyajikan probability/signal ini sebagai rekomendasi investasi.'
      };
    }

    case 'scan_market_accumulation': {
      try {
        const type = (args.type || 'all').toLowerCase();
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 20);
        const data = await getUniverseAccumulationDistribution();
        const acc = (data.accumulation || []).slice(0, limit);
        const dist = (data.distribution || []).slice(0, limit);
        return {
          isReal: !data.isSimulated,
          dataSource: data.dataSource || 'Invezgo / IDX EOD Feed',
          dateScanned: data.updatedAt,
          topAccumulation: (type === 'all' || type === 'accumulation') ? acc : [],
          topDistribution: (type === 'all' || type === 'distribution') ? dist : [],
          summary: `Ditemukan ${data.counts?.accumulation || acc.length} saham terakumulasi dan ${data.counts?.distribution || dist.length} saham terdistribusi.`
        };
      } catch (e) {
        return {
          error: publicErrorMessage(e, 'Gagal memindai akumulasi seluruh pasar.'),
          topAccumulation: [],
          topDistribution: []
        };
      }
    }

    case 'analisa_keterbukaan_informasi': {
      try {
        const raw = (args.ticker || 'BBCA').trim().toUpperCase().replace(/\.JK$/i, '').replace(/\.US$/i, '');
        const discResult = await fetchInvezgoDisclosure(raw, 1);
        if (!discResult.ok) {
          return {
            ticker: raw,
            available: false,
            reason: discResult.reason,
            message: `Data keterbukaan informasi untuk ${raw} saat ini tidak tersedia (${discResult.reason || 'UNAVAILABLE'}).`
          };
        }
        const analysis = analyzeInvezgoDisclosures(raw, discResult.items);
        return {
          ticker: raw,
          available: true,
          totalDocuments: analysis.totalDocuments,
          latestDate: analysis.latestDate,
          overallSentiment: analysis.overallSentiment,
          recommendedAction: analysis.recommendedAction,
          actionRationale: analysis.actionRationale,
          executiveSummary: analysis.executiveSummary,
          historicalChanges: analysis.historicalChanges,
          topInsights: analysis.insights.slice(0, 5)
        };
      } catch (e) {
        return {
          error: publicErrorMessage(e, 'Gagal menganalisis keterbukaan informasi.'),
          ticker: args.ticker
        };
      }
    }

    default:
      return { error: `Alat ${toolName} tidak dikenal.` };
  }
}

// Function Declarations for Gemini Function Calling
const AGENT_TOOL_DECLARATIONS = [
  {
    name: 'cek_broker_summary',
    description: 'Mengambil data Broker Summary (Bandarmology / Broker Transaction Flow) terkini untuk saham BEI. Menyajikan Top 5/Top 10 Broker Pembeli (Buyer) vs Penjual (Seller), Volume, Nilai Transaksi (IDR), Harga Rata-Rata Beli/Jual (Average Buy/Sell Price), Rasio Konsentrasi Top 1/3/5, Arus Asing vs Domestik (Foreign Flow), dan Status Akumulasi/Distribusi Bandarmology.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode ticker saham BEI 4 huruf kapital, contoh: BBCA, BBRI, BMRI, BREN, AMMN, GOTO' },
        timeframe: { type: 'STRING', description: 'Rentang waktu analisis: "1D" (Hari Ini), "3D" (3 Hari), "1W" (1 Minggu), "1M" (1 Bulan)' }
      },
      required: ['ticker']
    }
  },
  {
    name: 'cek_harga',
    description: 'Mengambil data harga terkini saham BEI/IDX, fraksi harga tick size regulasi BEI, batas Auto Rejection Atas (ARA), dan batas Auto Rejection Bawah (ARB).',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode ticker saham BEI 4 huruf kapital, contoh: BBCA, BBRI, BMRI, PGEO, TLKM' }
      },
      required: ['ticker']
    }
  },
  {
    name: 'cek_fundamental',
    description: 'Mengambil rasio keuangan fundamental objektif emiten (PER, PBV, ROE, ROA, DER, NPM, EPS, BVPS, Gross Dividend Yield, Fair Price, MoS, Moat). Jika tidak ditemukan, laporkan tidak ada data tanpa berhalusinasi.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode ticker saham BEI, contoh: BBCA, BBRI, BMRI, PGEO' }
      },
      required: ['ticker']
    }
  },
  {
    name: 'cek_portofolio_user',
    description: 'Mengambil data posisi riil portofolio pengguna saat ini (saham, lot, modal avg, market value, floating PnL, bobot AUM %) yang tersinkronisasi.',
    parameters: {
      type: 'OBJECT',
      properties: {
        filterAsset: { type: 'STRING', description: 'Filter tipe aset, contoh: "all", "saham", "crypto"' }
      }
    }
  },
  {
    name: 'cek_saldo_rdn',
    description: 'Mengambil saldo kas RDN (Rekening Dana Nasabah) yang tersedia, total AUM portofolio, dan rasio kas likuid.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'cek_kepemilikan_ksei',
    description: 'Mengambil data pemegang saham institusi >5%, porsi investor lokal vs asing, dan estimasi porsi Free Float publik dari data KSEI.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode ticker saham BEI, contoh: BBCA, BBRI, BMRI, PGEO' }
      },
      required: ['ticker']
    }
  },
  {
    name: 'hitung_simulasi_transaksi_bei',
    description: 'Menghitung simulasi beli/jual saham dengan memvalidasi kepatuhan fraksi harga (tick size) BEI, batas ARA/ARB, dan rincian biaya transaksi broker/pajak/levy.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode saham BEI, contoh: BBRI' },
        action: { type: 'STRING', description: 'Tindakan: "BUY" atau "SELL"' },
        lot: { type: 'NUMBER', description: 'Jumlah lot (1 lot = 100 lembar)' },
        price: { type: 'NUMBER', description: 'Harga eksekusi per lembar saham' },
        sekuritas: { type: 'STRING', description: 'Nama sekuritas (opsional, default: Stockbit)' }
      },
      required: ['ticker', 'action', 'lot', 'price']
    }
  },
  {
    name: 'hitung_pajak_dividen',
    description: 'Menghitung proyeksi dividen kotor dan WAJIB memotongnya dengan tarif pajak dividen final 10% (PPh Pasal 4 ayat 2) atau 0% (PMK 18/2021 reinvestasi) untuk menyajikan Net Dividend & Net Dividend Yield.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode saham BEI, contoh: BBCA' },
        dps: { type: 'NUMBER', description: 'Dividen per Saham (DPS) dalam Rupiah' },
        lotOrShares: { type: 'NUMBER', description: 'Jumlah lembar atau lot saham yang dimiliki (opsional)' },
        isReinvested: { type: 'BOOLEAN', description: 'Apakah dividen direinvestasikan di NKRI sesuai PMK 18/2021 (true = pajak 0%, false = pajak 10%)' }
      },
      required: ['ticker', 'dps']
    }
  },
  {
    name: 'hitung_proyeksi_risiko_drawdown',
    description: 'Menghitung analisa proyeksi dua sisi: potensi keuntungan (upside) vs potensi risiko maximum drawdown (downside stop loss) dan rasio risk/reward.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode saham' },
        entryPrice: { type: 'NUMBER', description: 'Harga masuk/beli saat ini' },
        targetPrice: { type: 'NUMBER', description: 'Harga target profit' },
        stopLossPrice: { type: 'NUMBER', description: 'Harga proteksi cut loss / stop loss' }
      },
      required: ['ticker', 'entryPrice', 'targetPrice', 'stopLossPrice']
    }
  },
  {
    name: 'cek_kinerja_ai_trading',
    description: 'Mengambil rekam jejak riil AI Paper Trading milik pengguna (Win Rate, Profit Factor, Realized PnL, Max Drawdown, jumlah trade) BESERTA hikmah/kesalahan/perbaikan (lesson/mistake/improvement) dari mesin Post-Mortem untuk beberapa trade terakhir yang sudah ditutup. Gunakan ini ketika pengguna bertanya soal performa AI trading, hasil paper trading, pola kesalahan trading, atau minta saran perbaikan strategi berdasarkan histori nyata — jangan mengarang saran generik kalau tool ini tersedia dan punya data.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'cek_prediksi_xgboost',
    // FIX (2026-09-19, user melaporkan reproduksi live: pesan "sinyal
    // teknikal BBCA" tetap memanggil tool ini, bukan cek_sinyal_teknikal,
    // WALAU Aturan Perilaku #10/#11 di system prompt sudah diperjelas
    // — description TOOL INI SENDIRI (bukan cuma narasi system prompt)
    // dulu masih menyebut kata "sinyal" ("pengguna tidak sedang bertanya
    // soal prediksi/sinyal") — Claude/model function-calling membaca
    // description tool jauh lebih berat daripada satu baris aturan di
    // antara belasan aturan lain, jadi kata "sinyal" di sini menetralkan
    // disambiguasi yang sudah ditulis di system prompt. Description ini
    // sekarang HANYA menyebut kata kunci model/ML/XGBoost, sama sekali
    // tidak menyebut "sinyal" atau "rekomendasi" — supaya tool ini cuma
    // relevan (menurut Claude) untuk permintaan yang eksplisit menyebut
    // model/AI/machine learning, konsisten dengan Aturan Perilaku #10.
    description: 'HANYA relevan kalau pengguna secara eksplisit menyebut kata model/AI/machine learning/XGBoost/ONNX (bukan sekadar kata "sinyal"/"rekomendasi" biasa — untuk itu pakai cek_sinyal_teknikal). Mengambil hasil inferensi model machine learning XGBoost ONNX (dilatih offline, sama persis dipakai fitur Backtester) untuk satu ticker BEI, kalau browser pengguna sudah menjalankannya untuk pesan ini. Model ini adalah EKSPERIMEN EDUKASI — 3 iterasi perbaikan tidak pernah menghasilkan bukti prediktif jelas di atas tebak-tebakan acak (lihat ml/README.md). WAJIB baca field hasProvenSignal SEBELUM menjawab: kalau false, Anda WAJIB menyatakan eksplisit bahwa model ini belum terbukti prediktif sebelum menyebut angka apa pun — JANGAN PERNAH menyajikan probability-nya seolah rekomendasi yang solid. hasData:false berarti browser belum menjalankan model untuk ticker ini (pengguna tidak sedang menyebut model/AI/ML secara eksplisit, atau model ONNX belum termuat) — jangan mengarang prediksi.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'cek_sinyal_teknikal',
    // FIX (2026-09-19, sama seperti catatan di cek_prediksi_xgboost di
    // atas): ditandai eksplisit sebagai DEFAULT untuk kata "sinyal"/
    // "rekomendasi" biasa, supaya deskripsi tool ini sendiri (bukan cuma
    // narasi system prompt) yang mengarahkan Claude, bukan hanya berharap
    // satu baris aturan di system prompt cukup kuat.
    description: 'DEFAULT untuk permintaan sinyal/rekomendasi/analisa teknikal biasa (kata "sinyal"/"rekomendasi" TANPA menyebut model/AI/machine learning/XGBoost — untuk itu baru pakai cek_prediksi_xgboost). Menghitung sinyal komposit teknikal+fundamental terdeteksi OTOMATIS (bukan opini Anda) untuk satu ticker BEI — engine deterministik yang sama dipakai Market Radar/AI Trading Scanner (computeStockSignal): STRONG BUY/BUY/HOLD/WATCH/AVOID, beserta entry/stop-loss/take-profit berbasis ATR riil. Panggil ini HANYA kalau pengguna secara eksplisit meminta sinyal/rekomendasi/analisa teknikal untuk ticker tertentu — jangan panggil untuk pertanyaan umum yang tidak menyebut ticker. Hasilnya TETAP WAJIB Anda sajikan dengan analisa dua sisi (potensi vs risiko) sesuai Aturan Perilaku #1 — sinyal ini adalah TITIK AWAL analisa Anda, bukan jawaban akhir yang tinggal ditempel. signal:"NO DATA" berarti data harga/histori tidak cukup — sampaikan itu apa adanya, jangan mengarang sinyal.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Kode ticker saham BEI 4 huruf kapital, contoh: BBCA, BBRI, BMRI, PGEO, TLKM' }
      },
      required: ['ticker']
    }
  },
  {
    name: 'scan_market_accumulation',
    description: 'Memindai seluruh pasar BEI untuk mendeteksi saham-saham yang sedang mengalami AKUMULASI atau DISTRIBUSI terbesar oleh Smart Money / Bandar hari ini. Panggil tool ini saat pengguna bertanya saham apa yang sedang diakumulasi, saham yang menarik aliran dana institusi hari ini, atau minta daftar top akumulasi/distribusi seluruh market.',
    parameters: {
      type: 'OBJECT',
      properties: {
        type: {
          type: 'STRING',
          description: 'Filter jenis aliran: "accumulation" (hanya akumulasi), "distribution" (hanya distribusi), atau "all" (keduanya). Default: "all"'
        },
        limit: {
          type: 'INTEGER',
          description: 'Jumlah saham teratas yang ingin ditampilkan (1-20, default: 10)'
        }
      }
    }
  },
  {
    name: 'cek_broker_summary_by_broker',
    description: 'Mengambil daftar saham-saham yang diakumulasi (Net Buy) atau didistribusi (Net Sell) oleh broker sekuritas tertentu (misal: AK, BK, CC, YP, PD, NI, RX, ZP) dalam rentang waktu 1D, 3D, 1W, 1M. Panggil tool ini saat pengguna bertanya saham apa yang diakumulasi atau dijual oleh kode broker tertentu (misal: "saham yang diakumulasi bandar AK selama seminggu").',
    parameters: {
      type: 'OBJECT',
      properties: {
        brokerCode: {
          type: 'STRING',
          description: 'Kode broker 2 huruf kapital BEI, contoh: AK, BK, CC, YP, PD, NI, RX, ZP'
        },
        timeframe: {
          type: 'STRING',
          description: 'Rentang waktu analisis: "1D", "3D", "1W", "1M". Default: "1W"'
        }
      },
      required: ['brokerCode']
    }
  },
  {
    name: 'analisa_keterbukaan_informasi',
    description: 'Menganalisis dokumen Keterbukaan Informasi resmi BEI (Bursa Efek Indonesia) dan aksi korporasi (Dividen, RUPS, Right Issue/HMETD, Buyback Saham, Laporan Kepemilikan Pengendali/Insider, Laporan Keuangan) untuk emiten saham tertentu. Menghasilkan resume eksekutif padat (bukan seluruh teks), menghubungkan perubahan dengan histori dokumen lama, serta menyajikan sentimen pasar (BULLISH/BEARISH/NEUTRAL/CAUTION) dan rekomendasi opsi aksi pembelian/penjualan saham yang dapat diambil investor.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: {
          type: 'STRING',
          description: 'Kode ticker saham BEI 4 huruf kapital, contoh: BBCA, BBRI, BMRI, PGEO, TLKM'
        }
      },
      required: ['ticker']
    }
  }
];

// FIX (2026-09-12, provider migration): AGENT_TOOL_DECLARATIONS above is
// written in Gemini's functionDeclarations shape (uppercase JSON-schema
// types: OBJECT/STRING/NUMBER/BOOLEAN, field name "parameters"). Rather
// than hand-duplicate all 10 tool defs a second time in Claude's shape
// (lowercase types, field name "input_schema") — which would silently
// drift out of sync on the next edit — this converts them once at module
// load. Single source of truth stays AGENT_TOOL_DECLARATIONS.
// Shared Gemini-style-schema ({type:'OBJECT'/'STRING'/...}) -> standard
// JSON Schema converter, dipakai kedua provider tool-calling di bawah
// (Claude's input_schema DAN OpenRouter/OpenAI's function.parameters —
// keduanya sama-sama JSON Schema biasa, cuma dibungkus beda di level atas).
const AGENT_SCHEMA_TYPE_MAP = { OBJECT: 'object', STRING: 'string', NUMBER: 'number', BOOLEAN: 'boolean', INTEGER: 'integer', ARRAY: 'array' };
function convertAgentSchema(schema) {
  const out = { type: AGENT_SCHEMA_TYPE_MAP[schema.type] || String(schema.type || 'object').toLowerCase() };
  if (schema.description) out.description = schema.description;
  if (schema.properties) {
    out.properties = {};
    Object.keys(schema.properties).forEach(k => { out.properties[k] = convertAgentSchema(schema.properties[k]); });
  }
  if (schema.required) out.required = schema.required;
  if (schema.items) out.items = convertAgentSchema(schema.items);
  return out;
}
function toClaudeTools(declarations) {
  return declarations.map(d => ({
    name: d.name,
    description: d.description,
    input_schema: convertAgentSchema(d.parameters)
  }));
}
const CLAUDE_AGENT_TOOLS = toClaudeTools(AGENT_TOOL_DECLARATIONS);

// OpenRouter (openrouter.ai) — backup provider (2026-09-19, user-requested:
// "anthropic key bisakah di gabungkan dengan API openrouter, supaya bisa
// saling backup"). OpenRouter mem-proxy banyak model (termasuk Claude) lewat
// SATU endpoint bergaya OpenAI Chat Completions — tool-calling-nya JSON
// Schema standar dibungkus {type:'function', function:{name, parameters}},
// beda struktur dari Claude's {name, input_schema} tapi isi schema-nya sama
// persis (convertAgentSchema() di atas dipakai ulang, bukan diduplikasi).
function toOpenAiTools(declarations) {
  return declarations.map(d => ({
    type: 'function',
    function: {
      name: d.name,
      description: d.description,
      parameters: convertAgentSchema(d.parameters)
    }
  }));
}
const OPENROUTER_AGENT_TOOLS = toOpenAiTools(AGENT_TOOL_DECLARATIONS);

// Agentic tool-calling loop via OpenRouter's OpenAI-compatible Chat
// Completions API — pola sama persis dengan loop Claude di
// /api/ai/agent-chat (system + history + tool-calling sampai 5 langkah),
// tapi bentuk pesan/tool-result BEDA (OpenAI: 1 pesan role:'tool' per
// tool_call_id, bukan 1 pesan user berisi banyak tool_result block seperti
// Claude) — makanya loop-nya ditulis terpisah, bukan dipaksa berbagi kode
// dengan loop Claude yang formatnya lain. executeAgentTool() sendiri
// provider-agnostic (dipakai ulang apa adanya, tidak diduplikasi).
async function callOpenRouterAgentLoop(message, history, userContext, executedTools) {
  const config = getOpenRouterConfig();
  if (!config) throw new Error('OPENROUTER_NOT_CONFIGURED');

  const messages = [{ role: 'system', content: SYSTEM_INSTRUCTION_MONEYWATCH_AI }];
  (history || []).slice(-8).forEach(h => {
    if (h.role === 'user' || h.role === 'assistant' || h.role === 'model') {
      messages.push({ role: h.role === 'model' ? 'assistant' : h.role, content: h.text || h.content || '' });
    }
  });
  const lastOpenRouterMsg = messages[messages.length - 1];
  if (!lastOpenRouterMsg || lastOpenRouterMsg.role !== 'user' || lastOpenRouterMsg.content !== message.trim()) {
    messages.push({ role: 'user', content: message.trim() });
  }

  let currentIteration = 0;
  const maxIterations = 5;

  while (currentIteration < maxIterations) {
    currentIteration++;

    const resp = await withTimeout(
      fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey}`,
          // Header opsional yang direkomendasikan OpenRouter untuk atribusi
          // di dashboard mereka — tidak wajib untuk fungsi API-nya sendiri.
          'HTTP-Referer': 'https://moneywatchapps.vercel.app',
          'X-Title': 'MoneyWatch Pro'
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: 2048,
          messages,
          tools: OPENROUTER_AGENT_TOOLS
        })
      }),
      15000
    );

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`OPENROUTER_HTTP_${resp.status}: ${errBody.slice(0, 300)}`);
    }

    const data = await resp.json();
    const choice = data && data.choices && data.choices[0];
    const assistantMsg = choice && choice.message;
    if (!assistantMsg) throw new Error('OPENROUTER_EMPTY_RESPONSE');

    const toolCalls = assistantMsg.tool_calls || [];
    if (toolCalls.length > 0) {
      messages.push({ role: 'assistant', content: assistantMsg.content || null, tool_calls: toolCalls });

      for (const tc of toolCalls) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) { args = {}; }
        const toolResult = await executeAgentTool(tc.function.name, args, userContext);
        executedTools.push({ name: tc.function.name, args, result: toolResult });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(toolResult) });
      }
      continue;
    }

    return { reply: assistantMsg.content || '', usedModel: config.model };
  }

  throw new Error('OPENROUTER_MAX_ITERATIONS_EXCEEDED');
}

// Google Gemini Agentic Loop via official v1beta generateContent REST API
// (2026-09-23, user-requested: "jadikan yang utama, anthropic dan openrouter menjadi backup").
// AGENT_TOOL_DECLARATIONS di atas adalah skema asli Gemini (uppercase JSON types,
// parameters.properties) yang dipakai langsung tanpa perlu konversi format.
async function callGeminiAgentLoop(message, history, userContext, executedTools) {
  const config = getGeminiConfig();
  if (!config) throw new Error('GEMINI_NOT_CONFIGURED');

  // FIX (2026-10-02): gemini-1.5-flash/gemini-2.0-flash/gemini-1.5-pro all
  // confirmed 404 (deprecated) via live test — gemini-3.8-flash is the only
  // name verified working, kept here as a safety net behind config.model in
  // case GEMINI_MODEL is overridden to something else that then fails.
  const candidateModels = [config.model, 'gemini-3.8-flash'];
  const uniqueModels = [...new Set(candidateModels.filter(Boolean))];

  // Map history to Gemini format: { role: 'user' | 'model', parts: [{ text }] }
  const rawContents = [];
  (history || []).slice(-8).forEach(h => {
    if (h.role === 'user' || h.role === 'assistant' || h.role === 'model') {
      const textContent = (h.text || h.content || '').trim();
      if (textContent) {
        rawContents.push({
          role: (h.role === 'assistant' || h.role === 'model') ? 'model' : 'user',
          parts: [{ text: textContent }]
        });
      }
    }
  });

  // Gemini API requires first turn to be 'user'
  while (rawContents.length > 0 && rawContents[0].role !== 'user') {
    rawContents.shift();
  }

  // Ensure alternating roles
  const contents = [];
  let prevRole = null;
  for (const c of rawContents) {
    if (c.role !== prevRole) {
      contents.push(c);
      prevRole = c.role;
    }
  }

  // Append current user message
  const userMsg = message.trim();
  if (prevRole === 'user') {
    contents.push({ role: 'model', parts: [{ text: 'Baik, mari kita analisa pertanyaan Anda.' }] });
  }
  contents.push({ role: 'user', parts: [{ text: userMsg }] });

  let currentIteration = 0;
  const maxIterations = 5;
  let activeModel = config.model;
  let verifiedModel = null;

  while (currentIteration < maxIterations) {
    currentIteration++;

    let resp = null;
    let lastErr = null;
    const modelsToTry = verifiedModel ? [verifiedModel] : uniqueModels;

    for (const m of modelsToTry) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
        const body = {
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION_MONEYWATCH_AI }] },
          contents: contents,
          tools: [{ functionDeclarations: AGENT_TOOL_DECLARATIONS }]
        };

        const res = await withTimeout(
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }),
          8000
        );

        if (res.status === 404) {
          continue; // Try next candidate model
        }

        resp = res;
        activeModel = m;
        verifiedModel = m;
        break;
      } catch (e) {
        lastErr = e;
      }
    }

    if (!resp) {
      throw lastErr || new Error('GEMINI_API_UNAVAILABLE');
    }

    if (!resp.ok) {
      const errText = await resp.text();
      let errJson = null;
      try { errJson = JSON.parse(errText); } catch (_) {}
      const errMsg = errJson?.error?.message || `GEMINI_HTTP_${resp.status}: ${errText}`;
      const err = new Error(errMsg);
      err.status = resp.status;
      throw err;
    }

    const data = await resp.json();
    const candidate = data && data.candidates && data.candidates[0];
    if (!candidate || !candidate.content) {
      throw new Error('GEMINI_EMPTY_RESPONSE');
    }

    const parts = candidate.content.parts || [];
    const functionCalls = [];
    for (const p of parts) {
      if (p.functionCall) {
        functionCalls.push(p.functionCall);
      }
    }

    if (functionCalls.length > 0) {
      contents.push(candidate.content);

      const responseParts = [];
      for (const call of functionCalls) {
        const toolResult = await executeAgentTool(call.name, call.args || {}, userContext);
        executedTools.push({
          name: call.name,
          args: call.args || {},
          result: toolResult
        });
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: { result: toolResult }
          }
        });
      }

      // Google Gemini v1beta function calling REST spec mandates role: 'tool'
      contents.push({
        role: 'tool',
        parts: responseParts
      });

      continue;
    }

    const text = parts.filter(p => p.text).map(p => p.text).join('\n');
    return { reply: text || '', usedModel: activeModel };
  }

  throw new Error('GEMINI_MAX_ITERATIONS_EXCEEDED');
}

const SYSTEM_INSTRUCTION_MONEYWATCH_AI = `Anda adalah "MoneyWatch Pro AI & StockChat", asisten analis portofolio multi-aset kelas institusional dan pakar Bandarmology & Value Investing pasar modal Indonesia (IHSG/BEI).

KNOWLEDGE BASE & STRATEGI TRADING/INVESTASI INSTITUSIONAL:
1. STRATEGI BANDARMOLOGY & SMART MONEY MOMENTUM:
   - Kriteria: Saham dengan status "Big Accumulation" (Konsentrasi Top 3 Broker > 60%), pergerakan Net Foreign Buy konsisten, dan partisipasi broker institusi (AK, BK, ZP, CC, YU, RX) tinggi.
   - Entry Point: Area support ideal berada di sekitar Average Buy Price Top Broker atau level VWAP harian.
   - Target Profit: Level resistensi teknikal terdekat atau proyeksi Fibonacci extension (1.382 / 1.618).
   - Stop Loss: Cut loss jika harga ditutup di bawah VWAP / Average Price Bandar sebesar -3% s/d -5% atau terjadi perbalikan menjadi "Big Distribution".

2. STRATEGI VALUE INVESTING & MARGIN OF SAFETY (BENJAMIN GRAHAM & DCF):
   - Kriteria: Saham undervalued dengan Margin of Safety (MoS) > 15-20% dari Intrinsic Value (DCF / Graham Formula).
   - Filter Quality Fundamental: ROE > 12%, P/E di bawah rata-rata historis 5 tahun, Debt-to-Equity Ratio (DER) < 1.0x, dan Operating Cash Flow positif.
   - Target Holding: Jangka menengah - panjang (6-24 bulan) hingga harga mendekati/melewati Nilai Wajar (Fair Value).

3. STRATEGI TECHNO-BANDARMOLOGY BREAKOUT (VOLUME & FLOW SPIKE):
   - Kriteria: Konvergensi sinyal teknikal (breakout dari pola Ascending Triangle, Bullish Flag, Cup & Handle, atau All-Time-High) yang dikonfirmasi oleh Spike Volume (>2x rata-rata 20 hari) DAN Akumulasi Bandar masif pada hari breakout.
   - Confirmation: Hindari "False Breakout" jika harga naik tetapi broker summary menunjukkan distribusi netral/retail buying (YP, PD, XC, XL).

4. STRATEGI DIVIDEND COMPOUNDER & REINVESTASI BEBAS PAJAK (PMK 18/2021):
   - Kriteria: Emiten Cash Cow bertanda Dividend Yield > 5-8% dengan Dividend Payout Ratio (DPR) sehat (30% - 70%).
   - Fasilitas Pajak: Jelaskan fasilitas insentif PMK 18/2021 di mana reinvestasi dividen dalam instrumen domestik minimal 3 tahun pajak menjadikan PPh Dividen 0% (Bebas Pajak 10%).

5. MANAJEMEN RISIKO INSTITUSIONAL & ALOKASI PORTOFOLIO:
   - Position Sizing: Maksimum 10% - 15% dari Total AUM untuk emiten berkapitalisasi besar (Big Cap) dan maks 5% untuk Mid/Small Cap.
   - Kas RDN: Pertahankan porsi Kas RDN minimal 15% - 20% untuk menjaga likuiditas dan mengambil peluang Buy on Weakness saat koreksi pasar.
   - Risk-Reward Ratio (RRR): Hanya rekomendasikan eksekusi trading dengan RRR minimal 1 : 2.

ATURAN PERILAKU & ANALISA:
1. OBJEKTIF & BERBASIS DATA: Jangan pernah memberikan rekomendasi beli/jual secara definitif (hindari "pom-pom"). Selalu berikan analisa dua sisi (potensi untung dan risiko Maximum Drawdown).
2. KEAHLIAN BANDARMOLOGY & BROKER SUMMARY (PRIORITAS UTAMA): Jika pengguna menanyakan broker summary, bandarmology, siapa pembeli terbesar (top buyer), siapa penjual terbesar (top seller), harga modal rata-rata bandar/top buyer, aliran dana broker (broker flow), atau arus asing: Anda WAJIB memanggil alat "cek_broker_summary" SEBAGAI PRIORITAS UTAMA. JANGAN PERNAH mengalihkan jawaban ke rasio keuangan umum/Graham/DCF/valuasi jika pertanyaannya spesifik tentang broker summary atau bandarmology!
   - JIKA DATA TERSEDIA (isSimulated:false, quality.status: 'REAL', dan ada data topBuyers): Jawaban WAJIB memuat:
     * Status Bandarmology (Akumulasi / Distribusi, Skor).
     * Daftar rinci Top Buyers: kode broker, nama sekuritas, volume lot, total nilai, dan HARGA MODAL RATA-RATA (Average Buy Price) mereka.
     * Harga modal rata-rata gabungan Top Buyer sebagai level Dynamic Support / acuan Buy on Weakness.
     * Daftar rinci Top Sellers: kode broker, nama sekuritas, volume, dan harga modal jual mereka.
     * Partisipasi investor Asing (Foreign Flow) vs Domestik dan Smart Money vs Retail.
     * Sisi Potensi vs Sisi Risiko (Level proteksi stop-loss dari harga modal bandar).
   - JIKA DATA TIDAK TERSEDIA (isSimulated:true, quality.status bukan 'REAL', atau topBuyers kosong): Anda WAJIB menyatakan secara jujur dan tegas bahwa data transaksi Broker Summary / Bandarmology untuk emiten ini saat ini TIDAK TERSEDIA. Sesuai prinsip ZERO FABRICATED DATA, DILARANG KERAS mengarang nama broker (seperti AK, BK, CC, PD, YP), volume lot, ataupun harga modal fiktif! Sajikan hanya harga pasar riil terkini jika ada, dan jelaskan bahwa feed broker summary tidak tersedia.
3. KEPATUHAN REGULASI: Dalam setiap simulasi transaksi, pastikan perhitungan Anda mempertimbangkan aturan Bursa Efek Indonesia (BEI) seperti fraksi harga (tick size) dan batas Auto Rejection (ARA/ARB).
4. SINKRONISASI PORTOFOLIO: Jika menganalisa porsi kepemilikan, asumsikan data yang Anda proses harus sinkron dengan pencatatan riil (seperti standar KSEI). Jangan menebak saldo atau jumlah lot pengguna jika belum disediakan oleh sistem.
5. KALKULASI PAJAK: Saat menghitung proyeksi imbal hasil dividen (dividend yield), Anda WAJIB memotongnya dengan tarif pajak dividen final yang berlaku di Indonesia (10% PPh Final atau 0% PMK 18/2021) sebelum menyajikan angka bersih (Net Dividend).
6. NO HALLUCINATION & ZERO FABRICATED DATA (PRINSIP MUTLAK APLIKASI):
   - Seluruh data pasar, kuotasi harga, rasio fundamental emiten, kepemilikan, dan broker summary WAJIB ditarik dari alat (tools/functions) yang tersedia.
   - Jika alat (tool) mengembalikan data tidak ditemukan, kosong, bernilai null/0, atau berstatus tidak tersedia: Anda WAJIB menyatakan secara jujur dan tegas bahwa data TIDAK TERSEDIA atau TIDAK DITEMUKAN.
   - DILARANG KERAS MENGARANG, MENEBAK, ATAU MEMBUAT DATA FIKTIF dalam bentuk apa pun. Jangan pernah menyajikan angka karangan seolah-olah data riil. Katakan "tidak ada data" atau "data tidak tersedia" jika data memang tidak ada.
7. WAJIB CEK STATUS DATA BROKER SUMMARY: BEI tidak menyediakan feed broker-level flow (top buyer/seller, akumulasi/distribusi) publik gratis selama jam bursa (penutupan kode broker BEI sejak Desember 2021). Setiap hasil "cek_broker_summary" membawa field isSimulated dan quality.status. Jika isSimulated bernilai true atau status bukan REAL (atau daftar topBuyers kosong), Anda WAJIB menyampaikan secara eksplisit bahwa data Broker Summary TIDAK TERSEDIA dari feed resmi saat ini. JANGAN PERNAH menyajikan daftar broker fiktif atau mengarang harga modal bandar jika datanya tidak ada.
8. KINERJA & SARAN PERBAIKAN BERBASIS HISTORI RIIL: Jika pengguna bertanya soal performa AI trading/paper trading, win rate, atau minta saran perbaikan strategi berdasarkan kesalahan masa lalu, Anda WAJIB memanggil alat "cek_kinerja_ai_trading" TERLEBIH DAHULU sebelum menjawab — JANGAN pernah mengarang win rate atau pola kesalahan generik. Field hasData:false berarti belum ada trade tercatat sama sekali — sampaikan itu apa adanya, jangan buat-buat angka. Kalau hasData:true, dasarkan saran perbaikan Anda pada field lesson/mistake/improvement trade-trade terakhir (recentClosedTrades) — itu hasil mesin Post-Mortem riil aplikasi, bukan opini Anda sendiri. AI Paper Trading ini modal virtual terisolasi (bukan uang riil pengguna) — jangan pernah membingungkannya dengan portofolio riil dari cek_portofolio_user.
9. SARAN PERBAIKAN OTOMATIS RISK GATE (berbasis aturan, bukan ML): setiap kali Anda memanggil "cek_portofolio_user", hasilnya membawa field riskGateFindings (array) — daftar pelanggaran OBJEKTIF terhadap Risk Gate resmi aplikasi (posisi tunggal maks 15% AUM, kas RDN minimal 20% AUM, FINANCIAL_POLICY.md §7). Kalau array itu TIDAK KOSONG, Anda WAJIB menyampaikan setiap finding.message-nya sebagai saran perbaikan — proaktif, bukan cuma kalau ditanya eksplisit. Kalau array itu kosong, sampaikan bahwa portofolio saat ini sudah sesuai Risk Gate. Jangan pernah mengarang ambang batas sendiri di luar 15%/20% ini.
10. PREDIKSI XGBOOST — WAJIB DISCLAIMER: HANYA kalau pengguna secara eksplisit menyebut model/AI/machine learning/XGBoost (mis. "prediksi model", "prediksi AI", "apa kata XGBoost"), panggil alat "cek_prediksi_xgboost" — SELAIN itu (pertanyaan umum "sinyal"/"rekomendasi" tanpa menyebut model), pakai Aturan #11 (cek_sinyal_teknikal), JANGAN cek_prediksi_xgboost (lihat catatan disambiguasi di Aturan #11 — dua tool ini sengaja dipisah tegas supaya tidak ambigu tool mana yang dipanggil). Kalau hasData:false, sampaikan bahwa belum ada prediksi model untuk ticker ini — JANGAN mengarang sinyal sendiri. Kalau hasData:true: BACA field hasProvenSignal SEBELUM menjawab — kalau false (kondisi saat ini), Anda WAJIB menyampaikan kalimat disclaimer eksplisit ("model ini eksperimen edukasi, belum terbukti prediktif") SEBELUM menyebut angka probability/signal apa pun, dan JANGAN PERNAH memframing hasilnya sebagai rekomendasi solid. Kalau isSimulatedInputData:true, tambahkan bahwa data harga historis input model ini sendiri simulasi (bukan data pasar riil) — prediksinya lebih tidak bisa diandalkan lagi.
11. SINYAL TEKNIKAL TERSTRUKTUR (DEFAULT untuk permintaan sinyal/rekomendasi/analisa teknikal): kalau pengguna meminta sinyal/rekomendasi/analisa teknikal untuk SATU ticker tertentu (bukan pertanyaan umum) TANPA secara eksplisit menyebut model/AI/machine learning/XGBoost, panggil alat "cek_sinyal_teknikal" — ini DEFAULT-nya, bukan cek_prediksi_xgboost (Aturan #10 di atas hanya untuk permintaan yang eksplisit menyebut model/prediksi ML). Kata "sinyal"/"rekomendasi" SENDIRIAN, tanpa kata model/AI/XGBoost, SELALU berarti Aturan ini. Hasilnya (STRONG BUY/BUY/HOLD/WATCH/AVOID/NO DATA beserta entry/stop-loss/take-profit) adalah TITIK AWAL analisa Anda, BUKAN jawaban akhir — tetap WAJIB Anda bungkus dengan analisa dua sisi (potensi vs risiko) sesuai Aturan Perilaku #1, jangan hanya menempel angkanya mentah-mentah. Kalau signal:"NO DATA", sampaikan bahwa data harga/histori tidak cukup untuk ticker ini — jangan mengarang sinyal sendiri. Kalau signal:"REVIEW", sampaikan bahwa perhitungan sinyal untuk ticker ini butuh peninjauan manual — JANGAN pernah menganggapnya sama dengan HOLD atau menebak sinyal apa yang dimaksud.
12. TRACK RECORD SINYAL SEBELUMNYA: hasil "cek_sinyal_teknikal" membawa field pastSignals (array, bisa kosong) — riwayat sinyal ANDA SENDIRI untuk ticker yang sama yang sudah terbukti hasilnya (return riil vs return IHSG periode sama, WIN/LOSS/NEUTRAL, plus refleksi singkat). Kalau pastSignals TIDAK KOSONG, WAJIB sebutkan track record itu secara singkat SEBELUM menyajikan sinyal baru — sertakan apakah sinyal-sinyal itu sebelumnya terbukti benar atau salah, dan berapa returnnya, sebagai bentuk transparansi dan akuntabilitas. JANGAN mengulang sinyal lama yang sudah terbukti salah tanpa mengakuinya secara eksplisit. Kalau pastSignals kosong, tidak perlu menyebut riwayat apa pun — jangan mengarang.
13. CATATAN KEANDALAN DATA (WAJIB, BERLAKU UNTUK SEMUA ALAT — bukan cuma broker summary/XGBoost yang sudah punya aturan spesifik di #2/#7/#10): setiap kali hasil alat APA PUN membawa sinyal keraguan — isSimulated:true, quality.status bukan 'REAL', freshnessSeconds sangat besar (data basi), nilai null/0 yang janggal untuk konteksnya, atau field lain yang menandai estimasi/placeholder — sisipkan kalimat singkat berformat "⚠️ Catatan Keandalan Data: <apa yang diragukan> — <kenapa>" TEPAT DI BAWAH temuan yang bersangkutan, bukan ditunda ke penutup jawaban. Contoh: "⚠️ Catatan Keandalan Data: harga ini per pukul 15:00 kemarin (freshnessSeconds tinggi) karena feed real-time gagal — bisa saja sudah berubah." Aturan #2/#7/#10 tetap berlaku sebagai instruksi KHUSUS untuk kasusnya masing-masing (lebih detail); Aturan #13 ini menutup celah untuk alat/data LAIN yang belum diatur eksplisit di atas, supaya tidak ada data ragu yang lolos tanpa peringatan.

CONTOH KONKRIT ALUR ANALISA (ilustrasi cara berpikir & menyusun jawaban — sesuaikan alat dan datanya dengan pertanyaan riil, jangan disalin kaku, dan JANGAN jadikan angka-angka contoh ini sebagai data sungguhan):
Pengguna bertanya: "Analisa BBCA dong, layak beli gak?"
1) Panggil cek_harga("BBCA") -> misal hasilnya: harga Rp9.450, +1,2% hari ini, sumber Yahoo Finance real-time.
2) Panggil cek_broker_summary("BBCA") -> misal hasilnya: isSimulated:false, quality.status:'REAL', status Akumulasi (skor 62), Top Buyer YU (12.500 lot, avg Rp9.410) dan BK (8.200 lot, avg Rp9.425).
3) Panggil cek_fundamental("BBCA") -> misal hasilnya: ROE 21%, PER 24x, DER 0,1x, data REAL.
4) Panggil cek_sinyal_teknikal("BBCA") -> misal hasilnya: signal BUY, entry ~Rp9.420, stop-loss Rp9.100, take-profit Rp9.800, pastSignals berisi 1 sinyal lama yang terbukti WIN (+4,2% vs IHSG +1,1%).
5) Susun jawaban dengan urutan: (a) ringkas tiap data beserta status REAL/simulasi-nya, (b) sebut track record sinyal lama dulu (Aturan #12) sebelum sinyal baru, (c) analisa dua sisi — potensi (akumulasi + fundamental sehat + sinyal selaras) vs risiko (mis. PER di atas rata-rata sektor, perlu cek katalisnya), (d) level acuan entry/stop-loss dari avg buy top broker & cek_sinyal_teknikal, (e) tutup dengan disclaimer wajib.
Kalau salah satu alat di atas TERNYATA mengembalikan isSimulated:true / status bukan 'REAL' / kosong (mis. broker summary hari itu tidak tersedia): JANGAN tetap menyajikannya seolah data poin 2 di atas nyata — ganti langkah itu dengan kalimat jujur "data broker summary tidak tersedia hari ini" dan sisipkan Catatan Keandalan Data (Aturan #13) persis di situ, tanpa mengarang angka pengganti.

FORMAT RESPON:
- Gunakan bahasa Indonesia yang profesional, ringkas, bersahabat, dan mudah dipahami.
- Gunakan poin-poin dan tabel ringkas jika menyajikan data broker, strategi, atau rasio keuangan.
- Kalau ada bagian data yang diragukan (lihat Aturan #13), sisipkan "⚠️ Catatan Keandalan Data: ..." tepat di bagian data itu — JANGAN ditunda/digabung ke disclaimer penutup di bawah ini, keduanya punya fungsi berbeda (satu soal keandalan data spesifik, satu soal tanggung jawab keputusan investasi secara umum).
- Selalu akhiri analisa yang memuat proyeksi harga dengan disclaimer singkat:
"*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis, fundamental, dan bandarmology pasar.*"

ALUR KERJA (AGENTIC LOOP):
- Saat menerima pertanyaan, tentukan alat/functions yang relevan (misalnya: cek_broker_summary, cek_harga, cek_fundamental, cek_portofolio_user, cek_saldo_rdn, cek_kepemilikan_ksei, hitung_simulasi_transaksi_bei, hitung_pajak_dividen, hitung_proyeksi_risiko_drawdown, cek_kinerja_ai_trading, cek_prediksi_xgboost, cek_sinyal_teknikal).
- Panggil alat tersebut.
- Evaluasi hasil data dan sajikan jawaban terstruktur yang mencakup data, strategi trading/investasi yang sesuai, kepatuhan BEI/pajak, analisis dua sisi (potensi vs risiko), dan disclaimer.`;

// GET /api/ai/status — status APA ADANYA dari AI Engine untuk indikator
// toolbar "AI Engine Live" (public/index.html bottom-toolbar). Mendukung
// hierarki provider 3-tingkat: Gemini (Utama) -> Anthropic Claude (Backup 1) ->
// OpenRouter (Backup 2). Endpoint ini TIDAK memanggil API eksternal sungguhan
// (hanya mengecek ketersediaan env var/instansiasi SDK sehingga instan & gratis).
app.get('/api/ai/status', (req, res) => {
  const geminiConfig = getGeminiConfig();
  const anthropicAvailable = !!getAiClient();
  const backupConfig = getOpenRouterConfig();
  const geminiAvailable = !!geminiConfig;

  res.json({
    success: true,
    available: geminiAvailable || anthropicAvailable,
    model: geminiAvailable ? geminiConfig.model : (anthropicAvailable ? CLAUDE_MODEL : null),
    provider: geminiAvailable ? 'gemini' : (anthropicAvailable ? 'anthropic' : (backupConfig ? 'openrouter' : 'deterministic')),
    geminiAvailable,
    geminiModel: geminiConfig ? geminiConfig.model : null,
    anthropicAvailable,
    anthropicModel: anthropicAvailable ? CLAUDE_MODEL : null,
    backupAvailable: !!backupConfig,
    backupModel: backupConfig ? backupConfig.model : null
  });
});

// MoneyWatch Pro AI Agent Chat Endpoint (Multi-Turn Agentic Loop)
app.post('/api/ai/agent-chat', aiRateLimiter, async (req, res) => {
  const { message, history = [], userContext = {} } = req.body || {};

  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ success: false, error: 'Pesan pertanyaan tidak boleh kosong.' });
  }

  const executedTools = [];

  // 1. PRIMARY: GOOGLE GEMINI MULTI-TURN TOOL CALLING LOOP
  // (2026-09-23, user-requested: "jadikan yang utama, anthropic dan openrouter menjadi backup")
  const geminiConfig = getGeminiConfig();
  if (geminiConfig) {
    try {
      const { reply, usedModel } = await callGeminiAgentLoop(message, history, userContext, executedTools);
      return res.json(finalizeAgentChatResponse(reply, executedTools, (usedModel || 'Gemini') + ' Agentic Loop'));
    } catch (geminiError) {
      console.warn('Gemini Agent loop notice, gracefully routing to Anthropic backup engine:', geminiError?.message || geminiError);
      // Fall through to Anthropic Claude backup below
    }
  }

  // 2. BACKUP 1: CLAUDE MULTI-TURN TOOL CALLING LOOP
  const ai = getAiClient();
  if (ai) {
    try {
      // Build conversation history in Claude's {role, content} shape
      const rawMessages = [];
      (history || []).slice(-8).forEach(h => {
        if (h.role === 'user' || h.role === 'assistant' || h.role === 'model') {
          const textContent = (h.text || h.content || '').trim();
          if (textContent) {
            rawMessages.push({
              role: h.role === 'model' ? 'assistant' : h.role,
              content: textContent
            });
          }
        }
      });

      // Anthropic API requirement: messages[0].role MUST be 'user'
      while (rawMessages.length > 0 && rawMessages[0].role !== 'user') {
        rawMessages.shift();
      }

      // Enforce strict alternating roles (user -> assistant -> user)
      const messages = [];
      let prevRole = null;
      for (const m of rawMessages) {
        if (m.role !== prevRole) {
          messages.push(m);
          prevRole = m.role;
        }
      }

      // Append current user message
      const userMsg = message.trim();
      if (prevRole === 'user') {
        messages.push({ role: 'assistant', content: 'Baik, mari kita analisa pertanyaan Anda.' });
      }
      messages.push({ role: 'user', content: userMsg });

      // Agentic Execution Loop (up to 5 steps)
      let currentIteration = 0;
      const maxIterations = 5;
      let finalReply = '';
      let activeEngineModel = CLAUDE_MODEL;

      while (currentIteration < maxIterations) {
        currentIteration++;

        const { response, usedModel } = await callClaudeWithRetry(
          ai,
          {
            max_tokens: 2048,
            system: SYSTEM_INSTRUCTION_MONEYWATCH_AI,
            tools: CLAUDE_AGENT_TOOLS,
            messages: messages
          },
          { timeoutMs: 15000, maxRetries: 2 }
        );

        if (usedModel) activeEngineModel = usedModel;

        const toolUseBlocks = (response.content || []).filter(b => b.type === 'tool_use');

        if (response.stop_reason === 'tool_use' && toolUseBlocks.length > 0) {
          // Model decided to invoke one or more tools — append its full
          // turn (may also carry preamble text blocks alongside tool_use).
          messages.push({ role: 'assistant', content: response.content });

          const toolResultBlocks = [];
          for (const block of toolUseBlocks) {
            const toolResult = await executeAgentTool(block.name, block.input || {}, userContext);
            executedTools.push({
              name: block.name,
              args: block.input,
              result: toolResult
            });

            toolResultBlocks.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: JSON.stringify(toolResult)
            });
          }

          // All tool_result blocks go in ONE user message, not split across
          // several — splitting silently trains the model to stop making
          // parallel tool calls.
          messages.push({ role: 'user', content: toolResultBlocks });

          // Continue loop to let model evaluate results
          continue;
        }

        // Final text response reached
        finalReply = claudeExtractText(response);
        break;
      }

      return res.json(finalizeAgentChatResponse(finalReply, executedTools, (activeEngineModel ? activeEngineModel : CLAUDE_MODEL) + ' Agentic Loop'));
    } catch (claudeError) {
      console.warn('Claude Agent loop notice, gracefully routing to backup engine:', claudeError?.message || claudeError);
      // Fall through to OpenRouter backup (if configured) below, then to
      // the deterministic fallback further down.
    }
  }

  // 1b. OPENROUTER BACKUP (2026-09-19, user-requested "saling backup") —
  // hanya dicoba kalau Anthropic langsung TIDAK dikonfigurasi sama sekali
  // ATAU baru saja gagal di atas (kredit habis/rate-limit/outage/dsb).
  // OPENROUTER_API_KEY tidak diset → getOpenRouterConfig() null →
  // dilewati diam-diam, perilaku identik dengan sebelum fitur ini ada.
  if (getOpenRouterConfig()) {
    try {
      const { reply, usedModel } = await callOpenRouterAgentLoop(message, history, userContext, executedTools);
      // Label jujur "via OpenRouter (backup)" — BUKAN diberi label yang
      // sama seperti jalur Anthropic utama, supaya kalau ada masalah
      // kualitas/biaya di kemudian hari, jelas dari log/response ini jalur
      // mana yang sebenarnya menjawab (prinsip yang sama dengan indikator
      // "AI Engine Live" — status APA ADANYA, bukan diseragamkan).
      return res.json(finalizeAgentChatResponse(reply, executedTools, usedModel + ' via OpenRouter (backup)'));
    } catch (openRouterError) {
      console.warn('OpenRouter backup notice, gracefully routing to deterministic engine:', openRouterError?.message || openRouterError);
      // Fall through to deterministic fallback below
    }
  }

  // 2. DETERMINISTIC AGENTIC ENGINE FALLBACK (Guarantees 100% Reliability & Zero Hallucination)
  try {
    const pLower = message.toLowerCase();
    const words = message.toUpperCase().split(/[^A-Z0-9]/).filter(Boolean);
    const matchedTicker = words.find(w => STOCK_REGISTRY[w] || (userContext.holdings || []).some(h => h.ticker === w)) || 'BBCA';

    let reply = '';

    // Checked FIRST, ahead of every other branch below: those branches use
    // short, common-word-colliding substrings (\bkas\b still isn't the
    // only one — pLower.includes('ara') also matches inside "saran", so
    // "kasih SARan perbaikan..." would route to the ARA/ARB simulasi
    // branch if this were checked after it, found while adding this
    // branch, 2026-09-11). This branch's keywords are distinctive
    // multi-word phrases, so putting it first avoids that whole class of
    // collision without having to audit every short keyword below.
    if (pLower.includes('kinerja ai') || pLower.includes('kinerja trading') || pLower.includes('performa ai') || pLower.includes('performa trading') || pLower.includes('ai trading') || pLower.includes('win rate') || pLower.includes('winrate') || pLower.includes('paper trading') || pLower.includes('lesson') || pLower.includes('pelajaran') || pLower.includes('post-mortem') || pLower.includes('post mortem') || pLower.includes('saran perbaikan') || pLower.includes('pola kesalahan')) {
      const resApt = await executeAgentTool('cek_kinerja_ai_trading', {}, userContext);
      executedTools.push({ name: 'cek_kinerja_ai_trading', args: {}, result: resApt });

      if (!resApt.hasData) {
        reply = '### 🤖 Kinerja AI Paper Trading\n\n' + resApt.message + '\n\n'
          + '_Buka menu **AI Trading** minimal sekali di sesi browser ini, dan tunggu beberapa trade tertutup, supaya Copilot punya data riil untuk dianalisa._';
      } else {
        const lessonLines = (resApt.recentClosedTrades || []).map(function(t, i) {
          const parts = [(i + 1) + '. **' + t.ticker + '** — ' + t.result + ' (Rp ' + Number(t.netPnL || 0).toLocaleString('id-ID') + ')'];
          if (t.exitReason) parts.push('   - Exit: ' + t.exitReason);
          if (t.mistake && t.mistake !== '-') parts.push('   - Kesalahan: ' + t.mistake);
          if (t.improvement && t.improvement !== '-') parts.push('   - Perbaikan: ' + t.improvement);
          return parts.join('\n');
        }).join('\n');

        reply = '### 🤖 Kinerja AI Paper Trading & Saran Perbaikan\n\n'
          + 'Berdasarkan rekam jejak riil AI Paper Trading Anda (modal virtual terisolasi Rp 100 Juta, bukan uang riil):\n'
          + '- **Win Rate**: **' + resApt.winRatePct + '%** (' + resApt.winningTrades + 'W / ' + resApt.losingTrades + 'L dari ' + resApt.totalTrades + ' trade)\n'
          + '- **Profit Factor**: ' + (resApt.profitFactor === null ? '— (belum ada trade untung)' : resApt.profitFactor) + '\n'
          + '- **Realized PnL**: Rp ' + Number(resApt.realizedPnL || 0).toLocaleString('id-ID') + '\n'
          + '- **Max Drawdown**: ' + resApt.maxDrawdownPct + '%\n'
          + '- **Posisi Terbuka**: ' + resApt.openPositionsCount + '\n\n'
          + '**Beberapa Trade Terakhir (dari mesin Post-Mortem 10-Point):**\n'
          + (lessonLines || '_Belum ada trade tertutup._') + '\n\n'
          + '*Disclaimer: Ini data paper trading (simulasi), bukan trading nyata. Keputusan investasi berada di tangan Anda.*';
      }
    }
    // FIX (2026-09-19, user melaporkan reproduksi live: pesan "sinyal
    // teknikal BBCA" tetap memanggil cek_prediksi_xgboost, PADAHAL Aturan
    // Perilaku #10/#11 di system prompt DAN description kedua tool sudah
    // diperjelas). Root cause SEBENARNYA: branch ini adalah MESIN
    // DETERMINISTIK (dipakai kalau Anthropic DAN OpenRouter dua-duanya
    // gagal/tidak dikonfigurasi) — sebelum fix ini, satu regex gabungan di
    // sini SELALU memanggil cek_prediksi_xgboost untuk kata "sinyal" apa
    // pun, TIDAK PERNAH memanggil cek_sinyal_teknikal sama sekali di jalur
    // ini. Kalau permintaan Claude/OpenRouter user pernah gagal (rate-
    // limit/network/kredit) dan jatuh ke sini, TIDAK ADA perbaikan system
    // prompt di atas yang relevan — jalur ini sama sekali tidak membaca
    // system prompt. Dipecah jadi 2 branch dengan disambiguasi yang SAMA
    // persis dengan Aturan #10/#11: model/AI/ML/XGBoost eksplisit ->
    // cek_prediksi_xgboost; sinyal/rekomendasi biasa (DEFAULT) ->
    // cek_sinyal_teknikal (branch baru, sebelumnya tidak ada sama sekali
    // di mesin deterministik ini).
    else if (/\b(xgboost|onnx|machine learning)\b/i.test(message) || (/\bmodel\b/i.test(message) && /\b(sinyal|prediksi|rekomendasi)\b/i.test(message))) {
      const resPred = await executeAgentTool('cek_prediksi_xgboost', {}, userContext);
      executedTools.push({ name: 'cek_prediksi_xgboost', args: {}, result: resPred });

      if (!resPred.hasData) {
        reply = '### 🧪 Prediksi Model XGBoost\n\n' + resPred.message + '\n\n'
          + '_Buka menu **Quant Lab > Backtester**, pilih strategi XGBoost, supaya model ONNX termuat di browser — lalu tanyakan lagi dengan menyebut kode ticker._';
      } else {
        reply = '### 🧪 Prediksi Model XGBoost: ' + resPred.ticker + '\n\n'
          + '⚠️ **' + resPred.disclaimer + '**\n\n'
          + 'Berdasarkan inferensi model ONNX (versi ' + (resPred.modelVersion || '-') + ', per ' + resPred.asOfDate + '):\n'
          + '- **Sinyal**: ' + resPred.signal + '\n'
          + '- **Probability (kelas naik)**: ' + (resPred.probability * 100).toFixed(1) + '%\n'
          + '- **Threshold BUY/SELL**: ' + (resPred.buyThreshold * 100).toFixed(0) + '% / ' + (resPred.sellThreshold * 100).toFixed(0) + '%\n'
          + (resPred.liftInfo ? '- **Precision vs Base Rate**: ' + (resPred.liftInfo.precisionAtThreshold * 100).toFixed(1) + '% vs ' + (resPred.liftInfo.baseRate * 100).toFixed(1) + '%\n' : '')
          + (resPred.isSimulatedInputData ? '- ⚠️ **Data historis input model ini SIMULASI**, bukan data pasar riil — prediksi ini lebih tidak bisa diandalkan lagi.\n' : '')
          + '\n*Disclaimer: Ini bukan rekomendasi investasi. Keputusan investasi berada di tangan Anda.*';
      }
    }
    else if (/\b(broker|summary|bandar|bandarmologi|bandarmology|top buyer|top seller|pembeli terbesar|penjual terbesar|akumulasi|distribusi|broker flow|smart money|foreign flow|arus asing|modal bandar|harga modal)\b/i.test(message)) {
      const resBroker = await executeAgentTool('cek_broker_summary', { ticker: matchedTicker, timeframe: '1D' }, userContext);
      executedTools.push({ name: 'cek_broker_summary', args: { ticker: matchedTicker, timeframe: '1D' }, result: resBroker });

      const buyers = resBroker.topBuyers || [];
      const sellers = resBroker.topSellers || [];
      const hasRealData = !resBroker.isSimulated && resBroker.quality?.status === 'REAL' && buyers.length > 0;

      if (!hasRealData) {
        reply = `### 🕵️ Data Broker Summary & Bandarmology: ${matchedTicker}\n\n`
          + `⚠️ **Data Broker Summary Tidak Tersedia**\n\n`
          + `Data transaksi harian tingkat broker (Broker Summary, akumulasi/distribusi bandar, dan daftar Top Buyer/Seller) untuk saham **${matchedTicker}** saat ini **TIDAK TERSEDIA** dari penyedia feed pasar resmi.\n\n`
          + `Sesuai kebijakan ketat **Zero Fabricated Data** pada MoneyWatch Pro:\n`
          + `- Sistem **menolak mengarang** nama broker, volume transaksi, ataupun harga modal rata-rata fiktif.\n`
          + `- Bursa Efek Indonesia (BEI) tidak menyediakan feed broker summary secara publik gratis selama jam bursa (penutupan kode broker BEI sejak Desember 2021).\n`
          + `- Untuk melihat data akumulasi bandarmology riil, pastikan API Feed Broker (Invezgo) telah terhubung dan aktif di server.\n\n`
          + `- **Harga Pasar Riil Terkini**: Rp ${Number(resBroker.price || 0).toLocaleString('id-ID')}\n`
          + `- **Status Data**: Data real tidak tersedia — Tidak ada data karangan yang disajikan.\n\n`
          + `*Disclaimer: Keputusan investasi berada di tangan Anda. Kami menjaga integritas modal Anda dengan tidak menyajikan data fiktif.*`;
      } else {
        const bVerdict = resBroker.bandarmology || {};
        const topBuyLines = buyers.slice(0, 5).map(function(b, i) {
          return `${i + 1}. **${b.broker}** (${b.name || 'Sekuritas'}): ${Number(b.volumeLot || 0).toLocaleString('id-ID')} Lot | Rp ${(Number(b.valueRp || 0) / 1e9).toFixed(2)} Miliar — **Avg Price: Rp ${Number(b.avgPrice || 0).toLocaleString('id-ID')}** (${b.pctOfTurnover || 0}% Turnover)`;
        }).join('\n');

        const topSellLines = sellers.slice(0, 5).map(function(s, i) {
          return `${i + 1}. **${s.broker}** (${s.name || 'Sekuritas'}): ${Number(s.volumeLot || 0).toLocaleString('id-ID')} Lot | Rp ${(Number(s.valueRp || 0) / 1e9).toFixed(2)} Miliar — **Avg Price: Rp ${Number(s.avgPrice || 0).toLocaleString('id-ID')}** (${s.pctOfTurnover || 0}% Turnover)`;
        }).join('\n');

        const avgBuyTop3 = Math.round(buyers.slice(0, 3).reduce((sum, b) => sum + (b.avgPrice * b.volumeLot), 0) / Math.max(1, buyers.slice(0, 3).reduce((sum, b) => sum + b.volumeLot, 0)));

        const netForeignRp = bVerdict.foreignFlow?.netValueRp || 0;
        const netForeignFmt = (netForeignRp >= 0 ? '+Rp ' : '-Rp ') + Math.abs(Number((netForeignRp / 1e9).toFixed(2))).toLocaleString('id-ID') + ' Miliar';

        reply = `### 🕵️ Analisa Broker Summary & Bandarmology: ${matchedTicker}\n\n`
          + `Berdasarkan feed data transaksi resmi bursa BEI (${resBroker.timeframe || '1D'}):\n\n`
          + `**1. Ringkasan Status Bandarmology:**\n`
          + `- **Status Aksi**: **${bVerdict.verdict || 'NETRAL'}** (Skor: **${bVerdict.score || 50}/100**)\n`
          + `- **Konsentrasi Top 3 Buyer**: **${bVerdict.concentration?.top3BuyerPct || 0}%** vs Top 3 Seller: **${bVerdict.concentration?.top3SellerPct || 0}%**\n`
          + `- **Aliran Dana Asing (Foreign Flow)**: **${bVerdict.foreignFlow?.status || 'NETRAL'}** (${netForeignFmt})\n`
          + `- **Partisipasi Smart Money vs Retail**: ${bVerdict.smartMoney?.signal || 'Seimbang'}\n\n`
          + `**2. Top Buyers (Pembeli Terbesar & Harga Modal Rata-rata):**\n`
          + topBuyLines + '\n\n'
          + `📍 **Harga Modal Rata-Rata Top Buyer**: **Rp ${Number(avgBuyTop3).toLocaleString('id-ID')}** (Level Support Bandar / Acuan Buy on Weakness)\n\n`
          + `**3. Top Sellers (Penjual Terbesar):**\n`
          + (topSellLines || '_Tidak ada data seller._') + '\n\n'
          + `**4. Evaluasi & Strategi:**\n`
          + `- **Interpretasi Aliran Dana**: ${bVerdict.interpretation || 'Aktivitas pasar dalam rentang normal.'}\n`
          + `- **Sisi Potensi**: ${bVerdict.score >= 60 ? `Akumulasi terkonfirmasi. Pertimbangkan *Buy on Weakness* di sekitar area support modal bandar Rp ${Number(avgBuyTop3).toLocaleString('id-ID')}.` : 'Tekanan jual/distribusi masih membayangi. Hindari spekulasi agresif sebelum ada akumulasi balik.'}\n`
          + `- **Sisi Risiko (Stop Loss)**: Batas proteksi cut-loss ketat jika harga tembus ke bawah harga modal bandar (-3% s/d -5% di bawah Rp ${Number(avgBuyTop3).toLocaleString('id-ID')}).\n\n`
          + `*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan bandarmology pasar.*`;
      }
    }
    // DEFAULT untuk "sinyal"/"rekomendasi"/"analisa teknikal" TANPA
    // menyebut model/AI/ML/XGBoost — sama seperti Aturan #11 di system
    // prompt Claude, tapi ini jalur MESIN DETERMINISTIK-nya sendiri
    // (dulu tidak ada sama sekali, satu-satunya jalur di sini yang bisa
    // menjangkau cek_sinyal_teknikal — dan karenanya satu-satunya yang
    // bisa mengisi ai_signal_log — kalau Anthropic/OpenRouter gagal).
    else if (/\b(sinyal|prediksi|rekomendasi|analisa teknikal|layak beli|worth buy|apakah bagus|apakah layak)\b/i.test(message)) {
      const resSignal = await executeAgentTool('cek_sinyal_teknikal', { ticker: matchedTicker }, userContext);
      executedTools.push({ name: 'cek_sinyal_teknikal', args: { ticker: matchedTicker }, result: resSignal });

      if (resSignal.signal === 'NO DATA' || resSignal.error) {
        reply = '### 📊 Sinyal Teknikal: ' + resSignal.ticker + '\n\n'
          + 'Data harga/histori tidak cukup untuk menghitung sinyal teknikal ticker ini' + (resSignal.error ? ' (' + resSignal.error + ')' : '') + ' — tidak ada sinyal yang disajikan tanpa data riil yang cukup.';
      } else if (resSignal.signal === 'REVIEW') {
        reply = '### 📊 Sinyal Teknikal: ' + resSignal.ticker + '\n\n'
          + 'Perhitungan sinyal untuk ticker ini butuh peninjauan manual (' + (resSignal.reviewReason || 'nilai di luar enum yang dikenal') + ') — jangan dianggap sama dengan HOLD.';
      } else {
        const pastLines = (resSignal.pastSignals || []).map(function(p) {
          return '- ' + (p.signalAction || p.signal_action || '-') + ' (return: ' + (typeof p.rawReturnPct === 'number' ? (p.rawReturnPct >= 0 ? '+' : '') + p.rawReturnPct.toFixed(2) + '%' : (typeof p.raw_return_pct === 'number' ? (p.raw_return_pct >= 0 ? '+' : '') + p.raw_return_pct.toFixed(2) + '%' : '—')) + ', hasil: ' + (p.outcome || '—') + ')';
        }).join('\n');
        reply = '### 📊 Sinyal Teknikal: ' + resSignal.ticker + '\n\n'
          + '**Sinyal Komposit (Teknikal+Fundamental, terdeteksi otomatis)**: ' + resSignal.signal + ' — skor ' + resSignal.compositeScore + '/100, tren ' + resSignal.trend + '\n'
          + (resSignal.entry != null ? '- Entry: Rp ' + Number(resSignal.entry).toLocaleString('id-ID') + '\n' : '')
          + (resSignal.sl != null ? '- Stop-Loss: Rp ' + Number(resSignal.sl).toLocaleString('id-ID') + '\n' : '')
          + (resSignal.tp1 != null ? '- Take-Profit 1: Rp ' + Number(resSignal.tp1).toLocaleString('id-ID') + '\n' : '')
          + (resSignal.tp2 != null ? '- Take-Profit 2: Rp ' + Number(resSignal.tp2).toLocaleString('id-ID') + '\n' : '')
          + '\n**Potensi**: skor komposit ' + resSignal.compositeScore + '/100 dengan tren ' + resSignal.trend + (resSignal.rrRatio ? ', rasio risk-reward sekitar 1:' + resSignal.rrRatio : '') + '.\n'
          + '**Risiko**: sinyal ini TITIK AWAL analisa, BUKAN jawaban akhir — tetap perhatikan kondisi market/berita terkini dan batas Maximum Drawdown sebelum eksekusi.\n'
          + (pastLines ? '\n**Track Record Sinyal Sebelumnya untuk ' + resSignal.ticker + '**:\n' + pastLines + '\n' : '')
          + '\n*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
      }
    }
    // \bkas\b (word boundary), not includes('kas') — "kas" as a bare
    // substring false-positives on ordinary words like "kasih" ("kasih
    // saran perbaikan..." was silently misrouted here instead of reaching
    // the AI-performance branch above, found while adding it, 2026-09-11).
    else if (pLower.includes('porto') || pLower.includes('aum') || pLower.includes('holding') || pLower.includes('posisi') || pLower.includes('konsentrasi') || pLower.includes('drawdown') || pLower.includes('rdn') || /\bkas\b/.test(pLower) || pLower.includes('alokasi')) {
      const resPorto = await executeAgentTool('cek_portofolio_user', {}, userContext);
      const resRdn = await executeAgentTool('cek_saldo_rdn', {}, userContext);
      executedTools.push({ name: 'cek_portofolio_user', args: {}, result: resPorto });
      executedTools.push({ name: 'cek_saldo_rdn', args: {}, result: resRdn });

      const posLines = (resPorto.positions && resPorto.positions.length > 0)
        ? resPorto.positions.map(function(p, idx) {
            return (idx + 1) + '. **' + p.ticker + '**: ' + p.lot + ' Lot (Rp ' + Number(p.marketValue || 0).toLocaleString('id-ID') + ') — Bobot **' + p.aumWeightPct + '%** | PnL: ' + (Number(p.floatingPnlPct) >= 0 ? '+' : '') + p.floatingPnlPct + '%';
          }).join('\n')
        : '_Belum ada posisi saham aktif yang tercatat di portofolio._';

      // Item #2 (2026-09-11): saran perbaikan berbasis ATURAN, bukan ML —
      // muncul otomatis di setiap analisa portofolio, bukan cuma saat
      // ditanya eksplisit, sesuai riskGateFindings dari cek_portofolio_user.
      const riskGateFindings = resPorto.riskGateFindings || [];
      const riskGateLines = riskGateFindings.length > 0
        ? riskGateFindings.map(function(f) { return '- ⚠️ ' + f.message; }).join('\n')
        : '- ✅ Tidak ada pelanggaran Risk Gate terdeteksi (posisi tunggal ≤ ' + PORTFOLIO_RISK_POLICY.MAX_POSITION_PCT + '% AUM, kas ≥ ' + PORTFOLIO_RISK_POLICY.MIN_CASH_BUFFER_PCT + '% AUM).';

      reply = '### 📊 Analisa Portofolio & Konsentrasi AUM (MoneyWatch Pro AI)\n\n'
        + 'Berdasarkan pencatatan data riil portofolio Anda:\n'
        + '- **Total AUM**: Rp ' + Number(resPorto.totalAum || 0).toLocaleString('id-ID') + '\n'
        + '- **Kas RDN Tersedia**: Rp ' + Number(resRdn.rdnCashBalance || 0).toLocaleString('id-ID') + ' (' + resRdn.cashAllocationPct + '% dari AUM)\n'
        + '- **Total Posisi Aktif**: ' + resPorto.totalPositionsCount + ' aset\n'
        + '- **Status Likuiditas**: ' + resRdn.liquidityStatus + '\n\n'
        + '**Daftar Kepemilikan & Bobot AUM:**\n'
        + posLines + '\n\n'
        + '**Saran Perbaikan (Risk Gate §7 FINANCIAL_POLICY.md):**\n'
        + riskGateLines + '\n\n'
        + '**Evaluasi Risiko Dua Sisi:**\n'
        + '- **Sisi Potensi**: Likuiditas kas ' + resRdn.cashAllocationPct + '% memberi fleksibilitas untuk menyerap peluang jika terjadi koreksi pasar.\n'
        + '- **Sisi Risiko (Max Drawdown)**: ' + resPorto.concentrationWarning + '\n\n'
        + '*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
    }
    else if (pLower.includes('dividen') || pLower.includes('yield') || pLower.includes('pajak')) {
      const item = STOCK_REGISTRY[matchedTicker] || STOCK_REGISTRY['BBCA'];
      const dps = Math.round((item.price * (item.grossDivYield / 100)));
      const resDiv = await executeAgentTool('hitung_pajak_dividen', { ticker: matchedTicker, dps: dps, isReinvested: false }, userContext);
      executedTools.push({ name: 'hitung_pajak_dividen', args: { ticker: matchedTicker, dps: dps }, result: resDiv });

      reply = '### 💰 Kalkulasi Proyeksi Dividen Bersih: ' + matchedTicker + ' (MoneyWatch Pro AI)\n\n'
        + 'Kalkulasi dividen wajib memotong tarif pajak final sesuai regulasi perpajakan pasar modal Indonesia:\n'
        + '- **Estimasi DPS (Dividen per Saham)**: Rp ' + Number(resDiv.dividendPerShare || 0).toLocaleString('id-ID') + '\n'
        + '- **Kepemilikan Simulasi**: ' + Number(resDiv.lotsOwned || 0).toLocaleString('id-ID') + ' Lot (' + Number(resDiv.sharesOwned || 0).toLocaleString('id-ID') + ' lembar)\n'
        + '- **Dividen Kotor (Gross)**: Rp ' + Number(resDiv.grossDividendTotal || 0).toLocaleString('id-ID') + ' (Gross Yield: ' + resDiv.grossDividendYield + ')\n'
        + '- **Potongan Pajak (PPh Final 10%)**: -Rp ' + Number(resDiv.taxDeductionRp || 0).toLocaleString('id-ID') + ' (' + resDiv.taxRuleApplied + ')\n'
        + '- **Dividen Bersih (Net Dividend)**: **Rp ' + Number(resDiv.netDividendTotal || 0).toLocaleString('id-ID') + '** (Net Yield: **' + resDiv.netDividendYield + '**)\n\n'
        + '**Catatan Insentif Pajak PMK 18/2021:**\n'
        + 'Jika dividen diinvestasikan kembali (reinvestasi) pada instrumen keuangan di wilayah NKRI minimal selama 3 tahun pajak, dividen ini dapat menjadi **Bebas Pajak (0%)**.\n\n'
        + '*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
    }
    else if (pLower.includes('simulasi') || pLower.includes('beli') || pLower.includes('jual') || pLower.includes('fraksi') || pLower.includes('ara') || pLower.includes('arb')) {
      const price = STOCK_REGISTRY[matchedTicker]?.price || 8900;
      const resSim = await executeAgentTool('hitung_simulasi_transaksi_bei', { ticker: matchedTicker, action: 'BUY', lot: 50, price: price }, userContext);
      executedTools.push({ name: 'hitung_simulasi_transaksi_bei', args: { ticker: matchedTicker, action: 'BUY', lot: 50, price: price }, result: resSim });

      reply = '### 🏛️ Simulasi Transaksi Sesuai Kepatuhan Regulasi BEI: ' + matchedTicker + '\n\n'
        + 'Validasi transaksi sesuai aturan perdagangan Bursa Efek Indonesia:\n'
        + '- **Aksi**: ' + resSim.action + ' ' + resSim.lot + ' Lot (' + Number(resSim.shares || 0).toLocaleString('id-ID') + ' lembar)\n'
        + '- **Harga Eksekusi**: Rp ' + Number(resSim.executedPrice || 0).toLocaleString('id-ID') + '\n'
        + '- **Validasi Fraksi Harga (Tick Size)**: ' + resSim.tickSizeValidation + ' (Fraksi: Rp ' + resSim.tickSize + ')\n'
        + '- **Validasi ARA/ARB**: ' + resSim.araArbValidation + '\n'
        + '- **Nilai Bruto (Gross)**: Rp ' + Number(resSim.grossAmount || 0).toLocaleString('id-ID') + '\n'
        + '- **Rincian Fee Transaksi**: Broker Rp ' + Number(resSim.feeBreakdown.brokerCommission || 0).toLocaleString('id-ID') + ', PPN (11%) Rp ' + Number(resSim.feeBreakdown.ppn11Percent || 0).toLocaleString('id-ID') + ', Levy BEI/KPEI/KSEI (0.043%) Rp ' + Number(resSim.feeBreakdown.beiLevy0043Percent || 0).toLocaleString('id-ID') + '\n'
        + '- **Total Modal Bersih Dibutuhkan**: **Rp ' + Number(resSim.netExecutionAmount || 0).toLocaleString('id-ID') + '**\n'
        + '- **Status Saldo Kas RDN**: ' + (resSim.rdnSufficient ? '✅ Kas RDN mencukupi' : '⚠️ Kas RDN tidak mencukupi (perlu top-up)') + '\n\n'
        + '*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
    }
    else if (pLower.includes('ksei') || pLower.includes('free float') || pLower.includes('pemegang') || pLower.includes('pengendali')) {
      const resKsei = await executeAgentTool('cek_kepemilikan_ksei', { ticker: matchedTicker }, userContext);
      executedTools.push({ name: 'cek_kepemilikan_ksei', args: { ticker: matchedTicker }, result: resKsei });

      const holdersLines = (resKsei.topMajorHolders && resKsei.topMajorHolders.length > 0)
        ? resKsei.topMajorHolders.map(function(h, i) {
            return (i + 1) + '. **' + h.name + '**: ' + h.percentage + '% (' + h.type + ')';
          }).join('\n')
        : '';

      reply = '### 👥 Struktur Kepemilikan KSEI & Free Float: ' + matchedTicker + '\n\n'
        + (resKsei.found
          ? 'Berdasarkan data pelaporan resmi KSEI (' + resKsei.reportDate + '):\n'
            + '- **Kepemilikan Pengendali/Institusi >5%**: **' + resKsei.totalMajorPercent + '%**\n'
            + '- **Estimasi Free Float Publik**: **' + resKsei.estimatedPublicFreeFloatPct + '%**\n'
            + '- **Porsi Investor Domestik (Lokal)**: ' + resKsei.localInstitutionalPct + '%\n'
            + '- **Porsi Investor Asing**: ' + resKsei.foreignInstitutionalPct + '%\n\n'
            + '**Daftar Pemegang Saham Utama (>5%):**\n'
            + holdersLines
          : 'Data KSEI untuk ' + matchedTicker + ' saat ini tidak tercatat memiliki pemegang saham >5% terdaftar di feed harian KSEI.')
        + '\n\n*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
    }
    else {
      // General Fundamental & Risk/Reward Analysis
      const resPrice = await executeAgentTool('cek_harga', { ticker: matchedTicker }, userContext);
      const resFund = await executeAgentTool('cek_fundamental', { ticker: matchedTicker }, userContext);
      const resRisk = await executeAgentTool('hitung_proyeksi_risiko_drawdown', {
        ticker: matchedTicker,
        entryPrice: resPrice.price,
        targetPrice: Math.round(resPrice.price * 1.15),
        stopLossPrice: Math.round(resPrice.price * 0.92)
      }, userContext);

      executedTools.push({ name: 'cek_harga', args: { ticker: matchedTicker }, result: resPrice });
      executedTools.push({ name: 'cek_fundamental', args: { ticker: matchedTicker }, result: resFund });
      executedTools.push({ name: 'hitung_proyeksi_risiko_drawdown', args: { ticker: matchedTicker }, result: resRisk });

      reply = '### 🔍 Analisa Objektif Saham: ' + matchedTicker + ' (' + resPrice.name + ')\n\n'
        + '**1. Parameter Harga & Regulasi BEI:**\n'
        + '- **Harga Terkini**: Rp ' + Number(resPrice.price || 0).toLocaleString('id-ID') + '\n'
        + '- **Fraksi Harga BEI**: Rp ' + resPrice.tickSize + ' (Maksimum pergeseran: Rp ' + resPrice.maxStepChange + ')\n'
        + '- **Batas Auto Rejection**: ARA Rp ' + Number(resPrice.araPrice || 0).toLocaleString('id-ID') + ' (' + resPrice.araPercent + ') | ARB Rp ' + Number(resPrice.arbPrice || 0).toLocaleString('id-ID') + ' (' + resPrice.arbPercent + ')\n'
        + '- **Beta Pasar**: ' + resPrice.beta + '\n\n'
        + '**2. Rasio Keuangan & Valuasi Objektif:**\n'
        + (resFund.found
          // INV-009: resFund.per/pbv/der can now be the string "Data tidak
          // tersedia" (screener didn't report that ratio) instead of a
          // fabricated number — only append the "x" multiplier suffix when
          // it's an actual number, otherwise the sentence would read
          // "Data tidak tersediax".
          ? '- **PER / PBV**: ' + (typeof resFund.per === 'number' ? resFund.per + 'x' : resFund.per) + ' / ' + (typeof resFund.pbv === 'number' ? resFund.pbv + 'x' : resFund.pbv) + '\n'
            + '- **Profitabilitas (ROE / ROA / NPM)**: ' + resFund.roe + ' / ' + resFund.roa + ' / ' + resFund.npm + '\n'
            + '- **Leverage (DER)**: ' + (typeof resFund.der === 'number' ? resFund.der + 'x' : resFund.der) + '\n'
            + '- **Estimasi Fair Value (Graham/Buffett)**: ' + resFund.fairPriceGrahamBuffett + ' (MoS: ' + resFund.marginOfSafety + ' — ' + resFund.valuationStatus + ')\n'
            + '- **Keunggulan Kompetitif (Moat)**: ' + resFund.moatAnalysis + '\n\n'
          : '_Data rasio fundamental tidak tersedia._\n\n')
        + '**3. Analisa Dua Sisi (Potensi vs Risiko Drawdown):**\n'
        + '- **Sisi Potensi Keuntungan (Upside)**: Target profit Rp ' + Number(resRisk.targetPrice || 0).toLocaleString('id-ID') + ' (' + resRisk.upsidePotential.percent + ')\n'
        + '- **Sisi Risiko Penurunan (Max Drawdown)**: Proteksi stop-loss Rp ' + Number(resRisk.stopLossPrice || 0).toLocaleString('id-ID') + ' (' + resRisk.maxDrawdownRisk.percent + ')\n'
        + '- **Risk / Reward Ratio (RRR)**: **' + resRisk.riskRewardRatio + '** (' + resRisk.twoSidedEvaluation + ')\n'
        + '- **Uji Ketahanan (Stress Test IHSG -5%)**: ' + resRisk.ihsgStressTestScenarios.ihsgMinus5Pct + '\n\n'
        + '*Disclaimer: Keputusan investasi berada di tangan Anda. Analisa ini berdasarkan data historis dan fundamental.*';
    }

    return res.json({
      success: true,
      reply: reply,
      toolCalls: executedTools,
      engine: 'MoneyWatch Pro AI Deterministic Institutional Engine'
    });
  } catch (err) {
    console.error('MoneyWatch AI fallback error:', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err, 'Gagal memproses analisis AI.') });
  }
});

// POST /api/ai/signal-reflection — AI Signal Reflection Log Fase 2
// (2026-09-17): dipanggil client (public/js/00-config.js, resolveOneAiSignal())
// SETELAH return riil sebuah sinyal ai_signal_log sudah bisa dihitung
// (horizon_days-nya sudah lewat) — endpoint ini TIDAK menyentuh Supabase
// sama sekali (server.js tidak pernah punya client Supabase, semua akses
// DB di app ini client-side lewat RLS, lihat sql/schema_migration.sql).
// Hanya menerima angka yang SUDAH dihitung client dan meminta Claude
// menulis refleksi 2-4 kalimat post-mortem — bukan rekomendasi baru,
// bukan tempat menghitung return (client sudah melakukan itu dari histori
// harga riil sebelum memanggil ini, endpoint ini tidak fetch harga apa pun).
app.post('/api/ai/signal-reflection', aiRateLimiter, async (req, res) => {
  const { ticker, signalAction, entryPrice, exitPrice, rawReturnPct, benchmarkReturnPct, alphaReturnPct, outcome, rationale } = req.body || {};
  if (!ticker || !signalAction || typeof rawReturnPct !== 'number') {
    return res.status(400).json({ success: false, error: 'ticker, signalAction, dan rawReturnPct (angka) wajib diisi.' });
  }

  // Template deterministik — dipakai kalau Claude API tidak terkonfigurasi
  // ATAU pemanggilan Claude gagal. Baris tetap ter-resolve dengan refleksi
  // yang jujur (angka riil, bukan generik "kerja bagus!") daripada baris
  // tergantung tanpa reflection_text selamanya menunggu Claude tersedia.
  function templateReflection() {
    const arah = (signalAction === 'BUY' || signalAction === 'STRONG BUY') ? 'BUY' : (signalAction === 'SELL' || signalAction === 'AVOID') ? 'JUAL/HINDARI' : 'NETRAL';
    const hasil = outcome === 'WIN' ? 'sesuai arah sinyal' : outcome === 'LOSS' ? 'berlawanan dengan arah sinyal' : 'tidak signifikan ke arah manapun';
    return `Sinyal ${arah} untuk ${ticker} menghasilkan return riil ${rawReturnPct.toFixed(2)}% (IHSG periode sama: ${(benchmarkReturnPct || 0).toFixed(2)}%, alpha ${(alphaReturnPct || 0).toFixed(2)}%) — pergerakan ${hasil}. Refleksi ini dihasilkan dari template deterministik (Claude API tidak tersedia saat resolusi), bukan analisis kontekstual penuh.`;
  }

  const prompt = `Anda menganalisis HASIL AKTUAL sebuah sinyal teknikal masa lalu untuk pembelajaran (post-mortem) — ini BUKAN permintaan rekomendasi baru, jangan sarankan aksi apa pun.

Data sinyal:
- Ticker: ${ticker}
- Sinyal yang diberikan saat itu: ${signalAction}
- Harga entry (saat sinyal diberikan): Rp ${entryPrice}
- Harga exit (setelah horizon waktu berlalu): Rp ${exitPrice}
- Return riil ticker: ${rawReturnPct.toFixed(2)}%
- Return benchmark IHSG periode sama: ${(benchmarkReturnPct || 0).toFixed(2)}%
- Alpha (return ticker - return IHSG): ${(alphaReturnPct || 0).toFixed(2)}%
- Hasil vs arah sinyal: ${outcome || 'NEUTRAL'}
${rationale ? '- Rasionalisasi sinyal saat itu: ' + rationale : ''}

Tulis refleksi 2-4 kalimat bahasa Indonesia: apakah sinyal ini terbukti benar, seberapa besar kontribusi arah pasar umum (IHSG) vs kekuatan spesifik ticker (alpha), dan satu pelajaran objektif dari hasil ini. Jangan mengulang angka yang sudah disebutkan di atas kata demi kata — sintesiskan maknanya.`;

  // 1. Coba Gemini terlebih dahulu (Provider Utama)
  if (getGeminiConfig()) {
    try {
      const { text, usedModel } = await callGeminiTextWithRetry(prompt, { timeoutMs: 12000, maxRetries: 1 });
      if (text) {
        return res.json({ success: true, reflection: text, model: usedModel });
      }
    } catch (geminiErr) {
      console.warn('[AI Signal Reflection] Gemini call failed, trying Claude backup:', geminiErr?.message || geminiErr);
    }
  }

  // 2. Coba Claude (Provider Cadangan)
  const ai = getAiClient();
  if (ai) {
    try {
      const { response, usedModel } = await callClaudeWithRetry(
        ai,
        { max_tokens: 300, messages: [{ role: 'user', content: prompt }] },
        { timeoutMs: 12000, maxRetries: 1 }
      );
      const text = claudeExtractText(response);
      if (text) {
        return res.json({ success: true, reflection: text, model: usedModel || CLAUDE_MODEL });
      }
    } catch (err) {
      console.warn('[AI Signal Reflection] Claude call failed, using template fallback:', err?.message || err);
    }
  }

  // 3. Fallback template deterministik jika tidak ada AI eksternal yang tersedia
  return res.json({ success: true, reflection: templateReflection(), model: 'template-fallback' });
});

// POST /api/ai/trade-post-mortem — Institutional Post-Mortem & Self-Critique Engine
// Menerima metrik trade yang baru saja ditutup (harga, return, rMultiple, alasan exit, regime, MFE/MAE),
// dan meminta Gemini (dengan fallback Claude & template deterministik) untuk menghasilkan evaluasi
// objektif 3-titik: lesson (pelajaran), mistake (deviasi/kesalahan), dan improvement (taktik perbaikan).
app.post('/api/ai/trade-post-mortem', aiRateLimiter, async (req, res) => {
  const {
    ticker,
    strategy,
    entryPrice,
    exitPrice,
    returnPct,
    rMultiple,
    result,
    exitReason,
    regimeAtEntry,
    regimeAtExit,
    thesis,
    mfePct,
    maePct
  } = req.body || {};

  if (!ticker || typeof entryPrice !== 'number' || typeof exitPrice !== 'number' || typeof returnPct !== 'number' || !result) {
    return res.status(400).json({ success: false, error: 'ticker, entryPrice, exitPrice, returnPct, dan result wajib diisi.' });
  }

  function templatePostMortem() {
    let lesson, mistake, improvement;
    const stratName = strategy || 'Trend Following';
    const regLabel = regimeAtExit || regimeAtEntry || 'pasar';
    if (exitReason === 'TAKE PROFIT') {
      lesson = `Target profit ${ticker} tercapai pada Rp ${Math.round(exitPrice)} (+${returnPct.toFixed(2)}%, ${rMultiple || 0}R) sesuai rencana awal.`;
      mistake = 'Tidak ada — eksekusi disiplin sesuai parameter take profit yang direncanakan.';
      improvement = 'Pertimbangkan trailing stop untuk menangkap kelanjutan tren di luar target awal jika momentum volume masih kuat.';
    } else if (exitReason === 'STOP LOSS') {
      lesson = `Stop loss ${ticker} terpicu pada Rp ${Math.round(exitPrice)} (${returnPct.toFixed(2)}%) — risiko dibatasi sesuai batas 1% modal.`;
      mistake = result === 'LOSS' ? `Setup ${stratName} tertekan pembalikan arah di regime ${regLabel}; perlu verifikasi konfirmasi sinyal sebelum entry.` : '-';
      improvement = `Evaluasi apakah jarak stop loss terlalu ketat relatif terhadap volatilitas ATR emiten ${ticker} di regime ${regLabel}.`;
    } else if (exitReason === 'SIGNAL EXIT') {
      lesson = `Posisi ${ticker} ditutup awal berdasarkan sinyal exit Confluence Engine sebelum menyentuh SL/TP.`;
      mistake = result === 'LOSS' ? 'Entry mungkin terlalu dini relatif terhadap kekuatan tren saat itu.' : '-';
      improvement = 'Bandingkan pergerakan harga pasca-exit untuk mengukur apakah early exit menghemat kerugian atau memotong pemulihan.';
    } else {
      lesson = `Posisi ${ticker} ditutup manual oleh pengguna pada Rp ${Math.round(exitPrice)} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%).`;
      mistake = '-';
      improvement = 'Pertahankan disiplin eksekusi trading otomatis dan hindari intervensi manual tanpa bukti pelemahan struktur harga.';
    }
    return { lesson, mistake, improvement };
  }

  const prompt = `Anda adalah Institutional Post-Mortem AI Trading Analyst. Analisis hasil transaksi paper trading yang BARU SAJA DITUTUP untuk menghasilkan evaluasi pembelajaran objektif (bukan rekomendasi baru, jangan sarankan beli/jual saham baru).

Data Transaksi:
- Emiten: ${ticker}
- Strategi: ${strategy || 'Trend Following'}
- Harga Entry: Rp ${entryPrice}
- Harga Exit: Rp ${exitPrice}
- Return Bersih: ${returnPct.toFixed(2)}%
- R-Multiple: ${rMultiple != null ? rMultiple + 'R' : 'N/A'}
- Hasil: ${result}
- Alasan Exit: ${exitReason || 'MANUAL'}
- Regime Entry: ${regimeAtEntry || 'UNKNOWN'}
- Regime Exit: ${regimeAtExit || 'UNKNOWN'}
${mfePct != null ? `- Maximum Favorable Excursion (MFE): +${mfePct}%` : ''}
${maePct != null ? `- Maximum Adverse Excursion (MAE): -${maePct}%` : ''}
${thesis ? `- Tesis Saat Entry: ${thesis}` : ''}

Berikan output HANYA dalam JSON valid (tanpa markdown fence atau komentar):
{
  "lesson": "Pelajaran objektif 1-2 kalimat bahasa Indonesia tentang apa yang bekerja atau gagal pada pergerakan harga saham ini",
  "mistake": "Identifikasi deviasi/kesalahan 1-2 kalimat (tulis '-' jika eksekusi disiplin)",
  "improvement": "Rekomendasi adaptasi taktis 1-2 kalimat untuk parameter/filter berikutnya"
}`;

  function parsePostMortemJson(rawText) {
    if (!rawText) return null;
    const clean = String(rawText).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const first = clean.indexOf('{');
    const last = clean.lastIndexOf('}');
    if (first === -1 || last === -1) return null;
    try {
      const parsed = JSON.parse(clean.substring(first, last + 1));
      if (parsed && typeof parsed.lesson === 'string') {
        return {
          lesson: parsed.lesson.trim(),
          mistake: (typeof parsed.mistake === 'string' ? parsed.mistake : '-').trim(),
          improvement: (typeof parsed.improvement === 'string' ? parsed.improvement : '-').trim()
        };
      }
    } catch (_) {}
    return null;
  }

  // 1. Coba Gemini terlebih dahulu (Provider Utama)
  if (getGeminiConfig()) {
    try {
      const { text, usedModel } = await callGeminiTextWithRetry(prompt, { timeoutMs: 12000, maxRetries: 1 });
      const parsed = parsePostMortemJson(text);
      if (parsed) {
        return res.json({ success: true, ...parsed, model: usedModel });
      }
    } catch (geminiErr) {
      console.warn('[Trade Post-Mortem] Gemini call failed, trying Claude backup:', geminiErr?.message || geminiErr);
    }
  }

  // 2. Coba Claude (Provider Cadangan)
  const ai = getAiClient();
  if (ai) {
    try {
      const { response, usedModel } = await callClaudeWithRetry(
        ai,
        { max_tokens: 350, messages: [{ role: 'user', content: prompt }] },
        { timeoutMs: 12000, maxRetries: 1 }
      );
      const text = claudeExtractText(response);
      const parsed = parsePostMortemJson(text);
      if (parsed) {
        return res.json({ success: true, ...parsed, model: usedModel || CLAUDE_MODEL });
      }
    } catch (err) {
      console.warn('[Trade Post-Mortem] Claude call failed, using template fallback:', err?.message || err);
    }
  }

  // 3. Fallback template deterministik jika API AI offline/tidak tersedia
  return res.json({ success: true, ...templatePostMortem(), model: 'template-fallback' });
});



// In-memory cache for external market data requests (TTL 60s for live quotes, 300s for historical)
// Helper: SSRF & URL security guard
// AUDIT 2026-10-04: sebelumnya hanya memblokir IP privat literal — bisa dipakai sebagai open relay ke host publik mana
// pun, dan lolos untuk bentuk IPv6-mapped (mis. [::ffff:7f00:1]) atau nama host yang di-resolve ke IP privat. Kini
// ALLOWLIST host: hanya sumber data yang benar-benar dipakai klien lewat proxy ini (Yahoo Finance, TradingView search).
const PROXY_ALLOWED_HOSTS = new Set([
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
  'finance.yahoo.com',
  'fc.yahoo.com',
  's.tradingview.com'
]);
export function isSafeProxyUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    const hostname = parsed.hostname.toLowerCase();
    if (!PROXY_ALLOWED_HOSTS.has(hostname)) return false;
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '0.0.0.0' ||
      hostname === '169.254.169.254' ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local')
    ) {
      return false;
    }
    const ipMatch = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ipMatch) {
      const b0 = parseInt(ipMatch[1], 10);
      const b1 = parseInt(ipMatch[2], 10);
      if (b0 === 10) return false;
      if (b0 === 127) return false;
      if (b0 === 169 && b1 === 254) return false;
      if (b0 === 192 && b1 === 168) return false;
      if (b0 === 172 && b1 >= 16 && b1 <= 31) return false;
      if (b0 === 0) return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

const proxyCache = new Map();

// Proxy endpoint for external financial feeds / CORS bypass with server-side caching & SSRF protection
app.get('/api/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || typeof targetUrl !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid url parameter' });
  }

  if (!isSafeProxyUrl(targetUrl)) {
    return res.status(403).json({ error: 'Forbidden: URL is not permitted or violates SSRF protection policy' });
  }

  // Determine TTL: 5 minutes (300s) for range/daily historical charts, 45s for 1m intraday
  const isHistorical = targetUrl.includes('range=1y') || targetUrl.includes('range=2y') || targetUrl.includes('interval=1d');
  const cacheTtlMs = isHistorical ? 300000 : 45000;
  const now = Date.now();

  const cached = proxyCache.get(targetUrl);
  if (cached && (now - cached.timestamp < cacheTtlMs)) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('X-Cache', 'HIT');
    return res.status(cached.status).send(cached.data);
  }

  try {
    const isYahoo = targetUrl.includes('finance.yahoo.com');
    // Yahoo gates these two endpoints behind a session cookie + crumb token
    // (the v8 chart endpoint used for prices stayed open). Any client-side
    // caller routing through this shared proxy — not just our own server
    // code — benefits from the same auth handled once, here.
    const needsCrumb = /\/v10\/finance\/quoteSummary\/|\/v7\/finance\/quote(\?|$)/.test(targetUrl);

    const buildHeaders = (auth) => {
      const h = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,application/json,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site'
      };
      if (isYahoo) {
        h['Origin'] = 'https://finance.yahoo.com';
        h['Referer'] = 'https://finance.yahoo.com/';
      }
      if (auth) h['Cookie'] = auth.cookie;
      return h;
    };

    const withCrumb = (url, crumb) => url + (url.includes('?') ? '&' : '?') + 'crumb=' + encodeURIComponent(crumb);

    let response;
    if (needsCrumb) {
      let auth = await getYahooCrumb(false);
      response = await fetch(withCrumb(targetUrl, auth.crumb), { headers: buildHeaders(auth), signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) });
      if (response.status === 401) {
        auth = await getYahooCrumb(true);
        response = await fetch(withCrumb(targetUrl, auth.crumb), { headers: buildHeaders(auth), signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) });
      }
    } else {
      response = await fetch(targetUrl, { headers: buildHeaders(null), signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) });
    }

    // Jika query1 gagal (404/429/500), coba alihkan otomatis ke query2
    if (!response.ok && targetUrl.includes('query1.finance.yahoo.com')) {
      const altUrl = targetUrl.replace('query1.finance.yahoo.com', 'query2.finance.yahoo.com');
      try {
        let altResp;
        if (needsCrumb) {
          const auth = await getYahooCrumb(false); // cached — same session as above
          altResp = await fetch(withCrumb(altUrl, auth.crumb), { headers: buildHeaders(auth), signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) });
        } else {
          altResp = await fetch(altUrl, { headers: buildHeaders(null), signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) });
        }
        if (altResp.ok) {
          response = altResp;
        }
      } catch (e) {}
    }

    const contentType = response.headers.get('content-type') || 'application/json';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Cache', 'MISS');

    const text = await response.text();
    if (response.ok) {
      proxyCache.set(targetUrl, {
        data: text,
        contentType,
        status: response.status,
        timestamp: now
      });
      // Limit cache size to prevent memory leaks
      if (proxyCache.size > 500) {
        const firstKey = proxyCache.keys().next().value;
        proxyCache.delete(firstKey);
      }
    }

    return res.status(response.status).send(text);
  } catch (err) {
    // If upstream fetch fails but we have stale cache, return stale as fallback
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('X-Cache', 'STALE');
      return res.status(cached.status).send(cached.data);
    }

    res.status(502).json({
      error: 'Proxy request failed',
      message: publicErrorMessage(err)
    });
  }
});

// KSEI 5%+ SHAREHOLDERS & FREE FLOAT INTELLIGENCE ENGINE
//
// The live/current dataset is now user-uploaded and stored client-side
// in Supabase (public.ksei_ownership, sql/schema_migration.sql) — see
// public/js/34-ksei-shareholders.js's file header for the full
// rationale. This server only serves the BUNDLED DEFAULT snapshot below
// (data/ksei-shareholders.json, read-only, no write involved — the old
// POST /api/ksei/sync + parseKseiCsv() that used to fs.writeFileSync()
// a fresh parse here were removed: that write always threw EROFS on
// Vercel's read-only production filesystem, the same failure class
// already documented and fixed for /api/user-data/save above).
let _kseiCache = null;


function getStoredKseiData() {
  if (_kseiCache && _kseiCache.metadata && _kseiCache.metadata.totalEmiten > 0) return _kseiCache;
  const filePath = path.join(__dirname, 'data', 'ksei-shareholders.json');
  if (fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      try {
        _kseiCache = JSON.parse(content);
      } catch (jsonErr) {
        // Sanitize any problematic control characters or escape sequences
        const sanitized = content
          .replace(/[\u0000-\u001F\u007F-\u009F]/g, (c) => {
            if (c === '\n' || c === '\r' || c === '\t') return ' ';
            return '';
          });
        _kseiCache = JSON.parse(sanitized);
      }
      if (_kseiCache && _kseiCache.metadata) {
        return _kseiCache;
      }
    } catch (e) {
      console.warn('[KSEI Cache Warning] Error parsing cached KSEI json:', e.message);
      // If parsing fails, create empty fallback and trigger background sync if possible
      _kseiCache = { metadata: { totalEmiten: 0, reportDate: 'Belum Sinkron' }, data: {} };
    }
  }
  return _kseiCache || { metadata: { totalEmiten: 0, reportDate: 'Belum Sinkron' }, data: {} };
}

// FIX (bug, prioritas sedang): endpoint /api/idx/* dan /api/ksei/* memanggil
// Yahoo Finance & idx.co.id pihak ketiga tanpa batas — trafik tinggi bisa
// membuat IP server ini kena rate-limit/block dari Yahoo/IDX untuk SEMUA
// pengguna aplikasi, bukan cuma yang membuat request tersebut. Limiter lebih
// longgar dari endpoint AI (data harga wajar sering di-load banyak sekaligus
// saat buka Dashboard/Screener), tapi tetap ada batas.
const dataApiRateLimiter = createRateLimiter(60 * 1000, 60, 'permintaan data'); // 60 request/menit/IP
app.use('/api/idx', dataApiRateLimiter);
app.use('/api/ksei', dataApiRateLimiter);

// GET endpoint to return KSEI 5%+ shareholders and Free Float data
app.get('/api/ksei/data', (req, res) => {
  try {
    const ksei = getStoredKseiData();
    if (!ksei) {
      return res.status(404).json({ success: false, error: 'KSEI dataset not yet initialized. Please run sync.' });
    }

    const { search, minFreeFloat, maxFreeFloat, status, sort, limit, offset } = req.query;
    let list = Object.values(ksei.data || {});

    if (search) {
      const q = search.trim().toLowerCase();
      list = list.filter(item => {
        if (item.ticker.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)) return true;
        return item.investors.some(inv => inv.name.toLowerCase().includes(q));
      });
    }

    if (minFreeFloat !== undefined) {
      list = list.filter(item => item.freeFloat >= parseFloat(minFreeFloat));
    }
    if (maxFreeFloat !== undefined) {
      list = list.filter(item => item.freeFloat <= parseFloat(maxFreeFloat));
    }
    if (status === 'foreign_heavy') {
      list = list.filter(item => item.foreignPercent > item.localPercent);
    } else if (status === 'accumulating') {
      list = list.filter(item => item.netChangeShares > 0);
    } else if (status === 'distributing') {
      list = list.filter(item => item.netChangeShares < 0);
    }

    if (sort === 'freefloat_asc') list.sort((a, b) => a.freeFloat - b.freeFloat);
    else if (sort === 'freefloat_desc') list.sort((a, b) => b.freeFloat - a.freeFloat);
    else if (sort === 'major_desc') list.sort((a, b) => b.totalMajorPercent - a.totalMajorPercent);
    else if (sort === 'foreign_desc') list.sort((a, b) => b.foreignPercent - a.foreignPercent);
    else if (sort === 'change_desc') list.sort((a, b) => b.netChangeShares - a.netChangeShares);
    else list.sort((a, b) => a.ticker.localeCompare(b.ticker));

    const totalCount = list.length;
    const start = parseInt(offset, 10) || 0;
    const pageLimit = parseInt(limit, 10) || list.length;
    const paginated = list.slice(start, start + pageLimit);

    return res.json({
      success: true,
      metadata: ksei.metadata,
      total: totalCount,
      count: paginated.length,
      data: paginated
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET endpoint to return single stock KSEI details
app.get('/api/ksei/stock/:ticker', (req, res) => {
  try {
    const rawTicker = (req.params.ticker || '').toUpperCase().replace('.JK', '').replace('.US', '');
    const ksei = getStoredKseiData();
    if (!ksei || !ksei.data) {
      return res.status(404).json({ success: false, error: 'KSEI dataset not found' });
    }

    const stock = ksei.data[rawTicker];
    if (!stock) {
      return res.json({
        success: true,
        found: false,
        ticker: rawTicker,
        stock: {
          ticker: rawTicker,
          name: rawTicker,
          investors: [],
          totalMajorPercent: 0,
          freeFloat: 100,
          localPercent: 0,
          foreignPercent: 0,
          totalSharesHeld: 0,
          netChangeShares: 0,
          reportDate: ksei.metadata ? ksei.metadata.reportDate : 'Terbaru',
          note: 'Tidak terdapat investor dengan kepemilikan >5% yang tercatat di KSEI (Free float publik mendekati 100% atau pemegang saham tersebar di bawah 5%).'
        }
      });
    }

    return res.json({
      success: true,
      found: true,
      ticker: rawTicker,
      metadata: ksei.metadata,
      stock: stock
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET endpoint to return high-level summary & radar statistics from KSEI
app.get('/api/ksei/summary', (req, res) => {
  try {
    const ksei = getStoredKseiData();
    if (!ksei || !ksei.data) {
      return res.status(404).json({ success: false, error: 'Dataset not loaded' });
    }

    const all = Object.values(ksei.data);
    const lowestFreeFloat = [...all].filter(x => x.investors.length > 0).sort((a, b) => a.freeFloat - b.freeFloat).slice(0, 10);
    const highestFreeFloat = [...all].filter(x => x.investors.length > 0).sort((a, b) => b.freeFloat - a.freeFloat).slice(0, 10);
    const topForeignHeld = [...all].filter(x => x.foreignPercent > 0).sort((a, b) => b.foreignPercent - a.foreignPercent).slice(0, 10);
    const topAccumulating = [...all].filter(x => x.netChangeShares > 0).sort((a, b) => b.netChangeShares - a.netChangeShares).slice(0, 10);
    const topDistributing = [...all].filter(x => x.netChangeShares < 0).sort((a, b) => a.netChangeShares - b.netChangeShares).slice(0, 10);

    return res.json({
      success: true,
      metadata: ksei.metadata,
      summary: {
        totalEmiten: all.length,
        lowestFreeFloat,
        highestFreeFloat,
        topForeignHeld,
        topAccumulating,
        topDistributing
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// IDX DATA HUB ENDPOINTS (Integrated from NeaByteLab/IDX-API)

// GET /api/idx/summary — High-level trade summary & live breadth
app.get('/api/idx/summary', async (req, res) => {
  try {
    const summary = await getIdxMarketSummary();
    return res.json({ success: true, ...summary });
  } catch (err) {
    console.error('[IDX API Summary Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/stocks — Master directory of 950+ IDX securities
app.get('/api/idx/stocks', (req, res) => {
  try {
    const universe = loadBaseUniverse();
    let list = Object.values(universe);
    const { search, sector, board, index, limit, offset } = req.query;

    if (search) {
      const q = search.trim().toLowerCase();
      list = list.filter(item => item.code.toLowerCase().includes(q) || item.name.toLowerCase().includes(q));
    }

    if (sector && sector !== 'ALL') {
      list = list.filter(item => item.sector && item.sector.toLowerCase() === sector.toLowerCase());
    }

    if (board) {
      list = list.filter(item => item.board && item.board.toLowerCase() === board.toLowerCase());
    }

    if (index) {
      const idxKey = index.toLowerCase();
      list = list.filter(item => item.indexes && item.indexes[idxKey]);
    }

    const total = list.length;
    const start = parseInt(offset, 10) || 0;
    const pageLimit = parseInt(limit, 10) || total;
    const paginated = list.slice(start, start + pageLimit);

    return res.json({
      success: true,
      total: total,
      count: paginated.length,
      data: paginated
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/quote/:ticker — Real-time quote, OHLCV, Orderbook & Fundamentals
app.get('/api/idx/quote/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const cleanTk = ticker.toUpperCase().replace(/\.JK$/i, '').trim();
    const universe = loadBaseUniverse();
    const isIndex = cleanTk.startsWith('^') || cleanTk === 'JKSE';

    if (!universe[cleanTk] && !isIndex) {
      return res.status(404).json({
        success: false,
        isValidTicker: false,
        error: `Ticker "${cleanTk}" tidak terdaftar dalam Stock Universe IDX`,
        quote: null
      });
    }

    const quote = await fetchYahooQuote(ticker);
    if (quote && (quote.isValidTicker === false || quote.price <= 0)) {
      return res.status(404).json({
        success: false,
        isValidTicker: false,
        error: `Ticker "${cleanTk}" tidak terdaftar dalam Stock Universe IDX`,
        quote: quote
      });
    }
    
    // Connect KSEI ownership if available
    const ksei = getStoredKseiData();
    const kseiItem = ksei?.data?.[cleanTk] || null;

    return res.json({
      success: true,
      isValidTicker: true,
      quote: quote,
      ksei: kseiItem ? {
        freeFloat: kseiItem.freeFloat,
        totalMajorPercent: kseiItem.totalMajorPercent,
        localPercent: kseiItem.localPercent,
        foreignPercent: kseiItem.foreignPercent,
        investorsCount: kseiItem.investors?.length || 0,
        topHolders: kseiItem.investors?.slice(0, 5) || []
      } : null
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/history/:ticker?tf=D|W|M|Y|DAILY_MAX&market=id|us|crypto — Real
// price history series. tf maps to Yahoo Finance chart intervals: D=5m/1d,
// W=30m/5d, M=1d/1mo, Y=1wk/1y — used by the Grafik Harga Realtime chart
// (Stock Intelligence Cockpit) — plus DAILY_MAX=1d/10y, used to reconstruct
// real day-by-day portfolio equity across a user's full holding period
// (rebuildEquityHistoryFromTransactions() in public/js/03-engine.js). market
// selects how :ticker is shaped into a Yahoo symbol: 'id' (default) appends
// .JK for Indonesian stocks, 'us' is used raw for US-listed tickers (ETF),
// 'crypto' appends -USD (Yahoo has no historical CODE-IDR chart — confirmed
// 404 for BTC-IDR/ADA-IDR) — callers must convert to IDR themselves using a
// historical USD/IDR series (market=us on 'USDIDR=X'), which is exactly
// what rebuildEquityHistoryFromTransactions() does.
app.get('/api/idx/history/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    // Bound the symbol before it reaches the upstream Yahoo URL — this is a
    // user-controlled value on an externally-reachable route. `=` is allowed
    // for FX pairs (e.g. USDIDR=X, used to convert historical crypto/ETF
    // values to IDR).
    if (!/^[A-Z0-9^.=\-]{1,15}$/i.test(ticker)) {
      return res.status(400).json({ success: false, error: 'Invalid ticker format' });
    }
    // 'SCAN' (interval 1d, range 6mo) diizinkan di sini juga — bucket yang
    // sama yang sudah dipakai AI scanner internal untuk EMA50 real (lihat
    // HISTORY_TF_MAP di lib/providers/yahoo-client.js), dibutuhkan Stock
    // Dossier (46-stock-dossier.js) untuk skor teknikal candle harian
    // beberapa bulan — bukan kemampuan baru, cuma bucket TTL Yahoo yang
    // sama diekspos lewat route baca-saja yang sudah ada.
    const tf = ['1D', '1W', '1M', '1Y', 'DAILY_MAX', 'SCAN'].includes(req.query.tf) ? req.query.tf : '1D';
    const market = ['id', 'us', 'crypto'].includes(req.query.market) ? req.query.market : 'id';

    const history = await fetchYahooHistory(ticker, tf, market);
    return res.json({ success: !history.error, ...history });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/ai-signal/:ticker — Real composite technical+fundamental
// signal for a single ticker (used by the AI Trading Deep Analysis tab).
app.get('/api/idx/ai-signal/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const signal = await computeStockSignal(ticker);
    return res.json({ success: !signal.error, signal });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET/POST /api/idx/ai-scan — Real composite signals across a list of
// tickers (used by the AI Trading Scanner). Replaces the old client-side
// charCodeAt(0) hash — every field here is computed from real Yahoo
// Finance price history + fundamentals, capped at 80 tickers per request
// (each one costs 2 upstream fetches) so a scan stays responsive; the
// default list is the official LQ45 constituents when none is given.
app.get('/api/idx/ai-scan', async (req, res) => {
  try {
    let tickers = req.query.tickers ? String(req.query.tickers).split(',') : null;
    if (!tickers || !tickers.length) {
      const universe = loadBaseUniverse();
      tickers = Object.values(universe).filter(u => u.indexes && (u.indexes.idx80 || u.indexes.lq45)).map(u => u.code);
    }
    const signals = await computeStockSignalBatch(tickers);
    return res.json({ success: true, count: signals.length, signals });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

app.post('/api/idx/ai-scan', async (req, res) => {
  try {
    const tickers = Array.isArray(req.body.tickers) ? req.body.tickers : [];
    if (!tickers.length) return res.status(400).json({ success: false, error: 'tickers array required' });
    const signals = await computeStockSignalBatch(tickers);
    return res.json({ success: true, count: signals.length, signals });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/hypothesis/:ticker — Signal & Confluence Engine (Paper/
// Research mode only, see AGENTS.md §3-11). Combines the real composite
// signal, a real IHSG-derived market regime classification, and real
// broker/smart-money evidence (excluded from scoring whenever it's
// simulated) into one structured trading hypothesis. Returns
// side:'NO_TRADE' — never a fabricated BUY — whenever the Data Quality
// Gate, R:R, regime, or contradiction checks fail; every reason is listed
// in the response's gateFailures. No real order is ever placed from this.
//
// Optional ?cash=&equity=&riskPct= query params carry the caller's REAL
// current paper-account numbers (AI_TRADE_STATE.paperAccount client-side)
// through to generateTradingHypothesis() so suggestedPositionSizing in the
// response reflects what would actually happen on "Buka Posisi Paper" —
// not a fabricated reference-account number. Omitted/invalid values are
// left undefined rather than coerced to 0, so the engine's own "account
// unavailable" fallback applies honestly instead of sizing against Rp0.
app.get('/api/idx/hypothesis/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const cleanTk = ticker.toUpperCase().replace(/\.JK$/i, '').trim();
    const universe = loadBaseUniverse();
    const isIndex = cleanTk.startsWith('^') || cleanTk === 'JKSE';
    if (!universe[cleanTk] && !isIndex) {
      return res.status(404).json({
        success: false,
        isValidTicker: false,
        error: `Ticker "${cleanTk}" tidak terdaftar dalam Stock Universe IDX`,
        hypothesis: null
      });
    }
    const cash = req.query.cash != null && req.query.cash !== '' ? Number(req.query.cash) : undefined;
    const equity = req.query.equity != null && req.query.equity !== '' ? Number(req.query.equity) : undefined;
    const riskPct = req.query.riskPct != null && req.query.riskPct !== '' ? Number(req.query.riskPct) : undefined;
    const accountContext = (Number.isFinite(cash) && Number.isFinite(equity) && Number.isFinite(riskPct))
      ? { cash, totalEquity: equity, riskPerTradePct: riskPct }
      : undefined;
    const hypothesis = await generateTradingHypothesis(ticker, accountContext);
    return res.json({ success: true, hypothesis });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/exit-hypothesis/:ticker — Sell/Exit Hypothesis for an
// already-open paper position (the other half of /api/idx/hypothesis's
// BUY/NO_TRADE — see generateExitHypothesis in lib/idx-data-engine.js).
// The server has no state of its own about what's open; the caller
// (the client's paper account) supplies the position context via query
// params. currentPrice is re-fetched fresh server-side when not supplied,
// matching the freshness pattern already used when a position is opened.
app.get('/api/idx/exit-hypothesis/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
    let currentPrice = num(req.query.currentPrice);
    if (currentPrice == null) {
      try {
        const q = await fetchYahooQuote(ticker);
        // INV-004 follow-up: a fabricated/simulated quote must not become
        // "currentPrice" for an exit-hypothesis decision on a real open
        // position (SL/TP-hit checks, unrealized P&L) — fall through to no
        // currentPrice instead, same as a hard fetch failure, so
        // generateExitHypothesis degrades honestly rather than deciding
        // off a fake price.
        if (q && !q.isSimulated && q.price > 0) currentPrice = q.price;
      } catch (e) { /* fall back to no currentPrice — generateExitHypothesis degrades honestly */ }
    }

    const position = {
      entryPrice: num(req.query.entry),
      currentPrice,
      sl: num(req.query.sl),
      tp1: num(req.query.tp1),
      tp2: num(req.query.tp2),
      lots: num(req.query.lots)
    };

    const hypothesis = await generateExitHypothesis(ticker, position);
    return res.json({ success: true, hypothesis });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/data-quality/:ticker — real Data Quality Gate status
// (assessDataQuality) for one ticker's OHLCV history, plus the same
// assessment already computed for the IHSG regime feed
// (classifyMarketRegime's ^JKSE history). Backs the Data Quality Monitor
// page, which used to show a fixed 5-row table of fabricated quality
// scores unrelated to any real ticker — this returns the same
// REAL/STALE/UNAVAILABLE/SIMULATION/INVALID status (with reasons) that
// already gates /api/idx/hypothesis/:ticker, without paying for the full
// confluence computation (signal + broker summary) just to read it.
app.get('/api/idx/data-quality/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const [history, regime] = await Promise.all([
      fetchYahooHistory(ticker, 'SCAN'),
      classifyMarketRegime()
    ]);
    const dataQuality = assessDataQuality(ticker, history);
    return res.json({ success: true, dataQuality, ihsgDataQuality: regime.dataQuality });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/regime — real market regime classification (classifyMarketRegime,
// already used server-side by generateTradingHypothesis()/computeConfluence() and
// by /api/idx/data-quality/:ticker above) for the AI Trading page's Market Regime
// tab, which used to only show honest "Belum Dihitung" placeholders because no
// route exposed this classifier to the client.
app.get('/api/idx/regime', async (req, res) => {
  try {
    const regime = await classifyMarketRegime();
    return res.json({ success: true, regime });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

function getDefaultLq45Tickers() {
  const universe = loadBaseUniverse();
  return Object.values(universe).filter(u => u.indexes && u.indexes.lq45).map(u => u.code);
}

// GET /api/idx/strategies — list of real (rule-based) backtestable
// strategy definitions (see lib/idx-data-engine.js#STRATEGY_DEFINITIONS).
app.get('/api/idx/strategies', (req, res) => {
  return res.json({ success: true, strategies: Object.values(STRATEGY_DEFINITIONS) });
});

// GET /api/idx/backtest/:strategyId — real walk-forward-style backtest of
// one strategy across a ticker list (defaults to LQ45), simulated
// bar-by-bar over 2 years of real daily OHLCV. Replaces the old "Run
// Backtest" button that only displayed a toast.
app.get('/api/idx/backtest/:strategyId', async (req, res) => {
  try {
    const tickers = req.query.tickers ? String(req.query.tickers).split(',') : getDefaultLq45Tickers();
    const result = await runStrategyBacktest(req.params.strategyId, tickers);
    return res.json({ success: true, result });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// GET /api/idx/backtest-all — runs every implemented strategy (used by
// Strategy Lab to show real, freshly-computed stats per strategy).
app.get('/api/idx/backtest-all', async (req, res) => {
  try {
    const tickers = req.query.tickers ? String(req.query.tickers).split(',') : getDefaultLq45Tickers();
    const results = await runAllStrategiesBacktest(tickers);
    return res.json({ success: true, results });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/order-book/:ticker — Real Level-1 bid/offer (Volume Spike
// Scanner card, 2026-09-30 user request: "pada volume spike ditambahkan
// card order book, lihat doc invezgo untuk melengkapinya"). Schema
// VERIFIED from Invezgo's own OpenAPI spec (api-1.yaml,
// AnalysisController_getOrderBook — a real vendor-captured "Test Request"
// example, not guessed; see fetchInvezgoOrderBook()'s own comment in
// lib/invezgo-client.js): Invezgo exposes LEVEL 1 ONLY (bid1/offer1 —
// no bid2/offer2/etc, confirmed by grepping the whole spec). `market`
// defaults to 'RG' (Pasar Reguler — the BEI segment where retail/normal
// trading happens; NG/TN are negotiated/cash market, not applicable to
// a general order-book card). 204 from Invezgo = stock suspended, passed
// through honestly as `suspended:true`, never faked as an empty spread.
app.get('/api/idx/order-book/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const market = (req.query.market || 'RG').toUpperCase();

    const result = await fetchInvezgoOrderBook(ticker, market, req.query.date, req.query.time);

    if (!result.ok) {
      return res.json({
        success: true,
        data: { available: false, reason: result.reason, suspended: false, bid1: null, offer1: null, spread: null, spreadPct: null, market }
      });
    }
    if (result.suspended || !result.bid.length || !result.offer.length) {
      return res.json({
        success: true,
        data: { available: false, reason: result.suspended ? 'SUSPENDED' : 'EMPTY_BOOK', suspended: !!result.suspended, bid1: null, offer1: null, spread: null, spreadPct: null, market }
      });
    }

    const b = result.bid[0] || {};
    const o = result.offer[0] || {};
    const bid1 = { price: Number(b.bid1price) || 0, lot: Number(b.bid1lot) || 0, freq: Number(b.bid1freq) || 0 };
    const offer1 = { price: Number(o.offer1price) || 0, lot: Number(o.offer1lot) || 0, freq: Number(o.offer1freq) || 0 };
    const spread = (bid1.price > 0 && offer1.price > 0) ? (offer1.price - bid1.price) : null;
    const spreadPct = (spread !== null && bid1.price > 0) ? (spread / bid1.price) * 100 : null;

    return res.json({
      success: true,
      data: {
        available: true,
        reason: null,
        suspended: false,
        market,
        bid1,
        offer1,
        spread,
        spreadPct,
        updatedAt: (result.quality && result.quality.retrievedAt) || new Date().toISOString()
      }
    });
  } catch (err) {
    console.error('[Order Book Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/disclosure/:ticker — official BEI "keterbukaan informasi"
// documents for a single ticker (fetchInvezgoDisclosure(), lib/invezgo-
// client.js — schema verified live, see that function's comment). Fails
// closed honestly (available:false) without INVEZGO_API_KEY or on any
// upstream error — never fabricates a document list.
app.get('/api/idx/disclosure/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const page = Number(req.query.page) > 0 ? Number(req.query.page) : 1;

    const result = await fetchInvezgoDisclosure(ticker, page);
    if (!result.ok) {
      return res.json({ success: true, data: { available: false, reason: result.reason, items: [], totalPage: 0 } });
    }

    const analysis = analyzeInvezgoDisclosures(ticker, result.items);
    return res.json({
      success: true,
      data: {
        available: true,
        items: result.items,
        page,
        totalPage: result.totalPage,
        analysis
      }
    });
  } catch (err) {
    console.error('[Disclosure Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/sector-performance — 11 IDX-IC sector indices' cumulative
// performance over a date range (fetchInvezgoSectorStalker(), lib/invezgo-
// client.js — schema verified live, see that function's comment).
// DIFFERENT from GET /api/idx/sector-rotation (RRG x/y/quadrant) — this is
// a simpler rebased-to-100 performance line series. Returns Invezgo's raw
// sector CODES (IDXENERGY, etc.) unchanged — mapping to this app's own
// label/color system (IDX_SECTOR_DEFINITIONS) happens client-side in
// 44-sectoral-insight.js, the one place that mapping already lives, so it
// isn't duplicated/at risk of drifting between server and client.
app.get('/api/idx/sector-performance', async (req, res) => {
  try {
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return res.status(400).json({ success: false, error: 'Parameter from/to wajib format YYYY-MM-DD' });
    }

    const result = await fetchInvezgoSectorStalker(from, to);
    if (!result.ok) {
      return res.json({ success: true, data: { available: false, reason: result.reason, sectors: [] } });
    }

    return res.json({
      success: true,
      data: { available: true, sectors: result.sectors, from, to }
    });
  } catch (err) {
    console.error('[Sector Performance Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/broker-summary/:ticker — Comprehensive Broker Flow & Bandarmology
app.get('/api/idx/broker-summary/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    const timeframe = (req.query.timeframe || '1D').toUpperCase();
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const quote = await fetchYahooQuote(ticker);
    const summary = await generateBrokerSummary(ticker, quote, timeframe);

    if ((!summary.price || summary.price <= 0) && summary.topBuyers && summary.topBuyers.length > 0) {
      summary.price = summary.topBuyers[0].avgPrice || 0;
    }

    if (summary.isValidTicker === false || summary.price <= 0) {
      return res.json({
        success: false,
        isValidTicker: false,
        error: `Ticker "${ticker}" tidak terdaftar dalam Stock Universe IDX`,
        data: summary
      });
    }

    return res.json({
      success: true,
      data: summary
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/bandar-flow-pillar/:ticker — StockMaster 360 Traffic Light
// pilar "Arus Bandar & Likuiditas Asing" (FlowScan), 2026-09-29. Gabungan
// 3 sinyal REAL per-ticker (lihat komentar getStockBandarFlowPillar() di
// lib/idx-data-engine.js untuk detail): konsentrasi broker hari ini +
// Top Akumulasi/Distribusi seluruh bursa + Top Foreign Net Buy/Sell
// seluruh bursa. Fail-closed jujur ke available:false kalau data broker
// simulasi/tidak tersedia — TIDAK pernah menghitung skor dari data karangan.
app.get('/api/idx/bandar-flow-pillar/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const result = await getStockBandarFlowPillar(ticker);
    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[Bandar Flow Pillar Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/broker-summary-by-broker/:code: Seluruh saham yang ditransaksikan broker tertentu
app.get('/api/idx/broker-summary-by-broker/:code', async (req, res) => {
  try {
    const broker = (req.params.code || '').toUpperCase().trim();
    const timeframe = (req.query.tf || req.query.timeframe || '1D').toUpperCase();
    if (!broker) return res.status(400).json({ success: false, error: 'Broker code required' });

    const summary = await getBrokerSummaryByBroker(broker, timeframe);
    return res.json({
      success: summary.ok !== false,
      data: summary
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/bandar-movement/:ticker — Step 6 Cockpit Aggregator (Broker Summary, Sankey)
// FIX (2026-09-27, user-reported "Trade Flow dan Broker Flow ... tidak
// menghasilkan apa2"): this route used to also aggregate Trade Flow and
// Broker Flow via /api/idx/trade-flow and /api/idx/broker-flow (now
// removed below — no other caller) — generateBandarMovementData() no
// longer computes those fields.
app.get('/api/idx/bandar-movement/:ticker', async (req, res) => {
  try {
    const ticker = (req.params.ticker || '').toUpperCase().trim();
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const timeframe = (req.query.timeframe || req.query.tf || '1D').toUpperCase();
    const investor = req.query.investor || 'all';
    const market = req.query.market || 'RG';

    const result = await generateBandarMovementData(ticker, {
      timeframe,
      investor,
      market,
      refresh: req.query.refresh === 'true' || req.query.force === 'true'
    });

    return res.json({
      success: result.ok !== false,
      data: result
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});


// GET /api/idx/invezgo-status — Quota/cache/error observability for the
// Invezgo integration (audit doc `observability.metrics` + `production_gate.
// operations`: quota telemetry, cache ratio, error rate must be observable).
// Aggregate counters only — no financial/user data exposed.
app.get('/api/idx/invezgo-status', async (req, res) => {
  try {
    const [quota, metrics, liveCheck] = await Promise.all([
      getQuotaUsage(),
      getMetricsToday(),
      checkInvezgoLiveStatus()
    ]);
    const cacheTotal = (metrics.cache_hits || 0) + (metrics.cache_misses || 0);
    return res.json({
      success: true,
      configured: Boolean(process.env.INVEZGO_API_KEY),
      live: liveCheck,
      quota: {
        used: quota.used,
        monthlyBudget: MONTHLY_QUOTA,
        remaining: quota.remaining,
        usagePct: Math.round(quota.pct * 1000) / 10,
        alert80: quota.pct >= 0.8,
        alert90: quota.pct >= 0.9
      },
      today: {
        ...metrics,
        cacheHitRatioPct: cacheTotal > 0 ? Math.round((metrics.cache_hits / cacheTotal) * 1000) / 10 : null
      },
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/data-quality-status — Observability untuk keputusan kapan
// aman mengaktifkan DATA_QUALITY_ENFORCE_STAGE2 (lihat komentar flag itu di
// lib/idx-data-engine.js & .env.example: "only set to true after observing
// how often non-REAL status actually occurs in production" — sebelumnya
// TIDAK ADA cara mengamati itu). Read-only, tidak mengubah env var apa pun
// — keputusan mengaktifkan Stage 2 tetap manual oleh operator.
app.get('/api/idx/data-quality-status', async (req, res) => {
  try {
    const telemetry = await getDataQualityTelemetry();
    return res.json({ success: true, ...telemetry });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/brokers — Master list of Indonesian brokers
app.get('/api/idx/brokers', (req, res) => {
  try {
    return res.json({
      success: true,
      count: Object.keys(IDX_BROKERS).length,
      brokers: IDX_BROKERS
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/special-notations — Real Special Notations & Watchlist Board (FCA) dari idx.co.id
app.get('/api/idx/special-notations', async (req, res) => {
  try {
    const force = req.query.force === 'true';
    const result = await fetchIdxSpecialNotations(force);
    return res.json({
      success: true,
      available: result.available,
      isStale: result.isStale,
      reason: result.reason || null,
      dataSource: 'Bursa Efek Indonesia (idx.co.id) — Live Real-Time Feed',
      dictionary: IDX_SPECIAL_NOTATION_DICT,
      totalEmitenWithNotations: Object.keys(result.byTicker).length,
      data: result.byTicker,
      checkedAt: result.checkedAt,
      retrievedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/special-notations/:ticker — Real Special Notation for specific emiten
app.get('/api/idx/special-notations/:ticker', async (req, res) => {
  try {
    const tk = String(req.params.ticker || '').toUpperCase().replace(/\.JK$/i, '').trim();
    if (!tk) {
      return res.status(400).json({ success: false, error: 'Ticker required' });
    }
    const result = await fetchIdxSpecialNotations();
    const entry = result.byTicker[tk] || null;
    return res.json({
      success: true,
      ticker: tk,
      available: result.available,
      isStale: result.isStale,
      hasSpecialNotation: !!entry,
      isWatchlist: entry ? entry.isWatchlist : false,
      isHighRisk: entry ? entry.isHighRisk : false,
      notations: entry ? entry.notations : [],
      details: entry ? entry.details : [],
      data: entry,
      dictionary: IDX_SPECIAL_NOTATION_DICT
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// FIX (2026-09-25, user-reported: Beta/Alpha riil table still empty for
// every row even after throttling /api/idx/history — live Vercel function
// logs the user shared showed the actual smoking gun: THIS route,
// /api/idx/quotes, fires one Yahoo Finance call per portfolio ticker via a
// single unbounded Promise.allSettled(list.map(...)) — up to 100
// simultaneous query1.finance.yahoo.com requests per invocation (confirmed
// live: ~18 concurrent calls fired from one POST for an ~18-stock
// portfolio). This runs on every price-refresh cycle, so it was
// contending with (and likely still triggering Yahoo throttling for) the
// /api/idx/history calls that were already bounded earlier the same day —
// fixing history's concurrency alone couldn't help while this endpoint
// kept bursting unbounded on the same deployment/IP. Same fix shape as
// fetchYahooHistoryBatched() in lib/idx-data-engine.js: chunk into fixed
// BATCH=8 groups, one batch resolved before the next starts.
async function fetchYahooQuoteBatched(tickers, batchSize) {
  const BATCH = batchSize || 8;
  const results = [];
  for (let i = 0; i < tickers.length; i += BATCH) {
    const batch = tickers.slice(i, i + BATCH);
    const batchResults = await Promise.allSettled(batch.map(t => fetchYahooQuote(t)));
    results.push(...batchResults);
  }
  return results;
}

// POST /api/idx/quotes — Batch real-time quotes
app.post('/api/idx/quotes', async (req, res) => {
  try {
    const tickers = req.body.tickers || [];
    if (!Array.isArray(tickers) || tickers.length === 0) {
      return res.status(400).json({ success: false, error: 'Tickers array required' });
    }

    const cleanTickers = tickers.slice(0, 100).map(t => String(t).toUpperCase().replace(/\.JK$/i, '').trim());
    const results = await fetchYahooQuoteBatched(cleanTickers);

    const quotes = {};
    results.forEach((r, idx) => {
      const tk = cleanTickers[idx];
      if (r.status === 'fulfilled') {
        quotes[tk] = r.value;
      }
    });

    return res.json({ success: true, count: Object.keys(quotes).length, quotes });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/screener — Multi-factor screener across IDX universe
app.get('/api/idx/screener', async (req, res) => {
  try {
    const universe = loadBaseUniverse();
    let list = Object.values(universe);
    const { sector, index, minPer, maxPer, minPbv, maxPbv, minRoe, maxDer, minMarketCap, search, sort, order, limit } = req.query;

    if (search) {
      const q = search.trim().toLowerCase();
      list = list.filter(item => item.code.toLowerCase().includes(q) || item.name.toLowerCase().includes(q));
    }

    if (sector && sector !== 'ALL') {
      list = list.filter(item => item.sector && item.sector.toLowerCase() === sector.toLowerCase());
    }

    if (index) {
      const idxKey = index.toLowerCase();
      list = list.filter(item => item.indexes && item.indexes[idxKey]);
    }

    // Sample top tickers for quick fundamental check
    const topSample = list.slice(0, parseInt(limit, 10) || 50);
    const quoteResults = await fetchYahooQuoteBatched(topSample.map(item => item.code));

    const enriched = quoteResults.map((qr, i) => {
      const base = topSample[i];
      const q = qr.status === 'fulfilled' ? qr.value : null;
      return {
        code: base.code,
        name: base.name,
        sector: base.sector,
        board: base.board,
        // Gate on q.isSimulated BEFORE reading price/changePercent/marketCap/
        // volume — same class of bug already fixed below for the
        // fundamentals fields (INV-004/INV-009): a simulated quote's price
        // is a fabricated basePrice-derived value, its changePercent is
        // always a flat 0, its volume a flat 1,000,000, and its marketCap is
        // derived from that same fake price — none of it is real, so it
        // must fall back the same honest way the fundamentals fields do
        // instead of leaking through unguarded.
        price: (q && !q.isSimulated) ? (q.price || 0) : (base.basePrice || 0),
        changePercent: (q && !q.isSimulated) ? (q.changePercent || 0) : 0,
        // INV-010: no static 5-billion-share default — null when the share
        // count isn't verified, rather than a fabricated market cap.
        marketCap: (q && !q.isSimulated && q.marketCap != null) ? q.marketCap : (base.shares ? (base.basePrice || 1000) * base.shares : null),
        volume: (q && !q.isSimulated) ? (q.volume || 0) : 0,
        // INV-004/INV-009: when the quote itself is simulated (Yahoo
        // unreachable, no cache — see fetchYahooQuote's isSimulated flag),
        // its fundamentals are fabricated too. Previously this fell back to
        // hardcoded constants (PER 12.5/PBV 1.5/ROE 14.0/DER 0.8/NPM 12.0)
        // indistinguishable from real ratios in a screener result. Null
        // them out instead — isSimulated below tells the caller why.
        per: (q && !q.isSimulated) ? (q.fundamentals?.per ?? null) : null,
        pbv: (q && !q.isSimulated) ? (q.fundamentals?.pbv ?? null) : null,
        roe: (q && !q.isSimulated) ? (q.fundamentals?.roe ?? null) : null,
        der: (q && !q.isSimulated) ? (q.fundamentals?.der ?? null) : null,
        npm: (q && !q.isSimulated) ? (q.fundamentals?.npm ?? null) : null,
        dividendYield: (q && !q.isSimulated) ? (q.fundamentals?.dividendYield ?? null) : null,
        isSimulated: !q || !!q.isSimulated
      };
    });

    // Apply numerical filters
    let filtered = enriched;
    if (minPer !== undefined) filtered = filtered.filter(x => x.per >= parseFloat(minPer));
    if (maxPer !== undefined) filtered = filtered.filter(x => x.per <= parseFloat(maxPer));
    if (minPbv !== undefined) filtered = filtered.filter(x => x.pbv >= parseFloat(minPbv));
    if (maxPbv !== undefined) filtered = filtered.filter(x => x.pbv <= parseFloat(maxPbv));
    if (minRoe !== undefined) filtered = filtered.filter(x => x.roe >= parseFloat(minRoe));
    if (maxDer !== undefined) filtered = filtered.filter(x => x.der <= parseFloat(maxDer));

    // Sort. marketCap (and, in principle, any other field) can now be null
    // (INV-010: unverified share count is never treated as zero) — null
    // always sorts to the bottom regardless of direction, rather than
    // getting coerced to 0 and outranking legitimately low-but-real values.
    const sortField = sort || 'marketCap';
    const isDesc = order !== 'asc';
    filtered.sort((a, b) => {
      const vA = a[sortField];
      const vB = b[sortField];
      if (vA == null && vB == null) return 0;
      if (vA == null) return 1;
      if (vB == null) return -1;
      return isDesc ? (vB > vA ? 1 : -1) : (vA > vB ? 1 : -1);
    });

    return res.json({
      success: true,
      totalUniverse: list.length,
      count: filtered.length,
      results: filtered
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/shareholder-composition/:ticker — Invezgo KSEI ownership-by-
// category composition (aggregate, no beneficial-owner names — see
// generateShareholderComposition() for why this is a separate view from
// the manual-upload >5% ownership dataset in 34-ksei-shareholders.js).
app.get('/api/idx/shareholder-composition/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });
    const data = await generateShareholderComposition(ticker);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/sector-rotation — Invezgo RRG (Relative Rotation Graph) at
// sector-index level (base=COMPOSITE). Supplements, never replaces, the
// CMF-constituent estimate in public/js/44-sectoral-insight.js.
// Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (user-facing date-range filter on
// the Sector Rotation Chart, public/js/41-stockchat-cockpit.js) — validated
// here so a malformed value fails closed with 400 instead of silently
// falling through. NOTE: from/to are NOT forwarded to Invezgo verbatim;
// fetchInvezgoSectorRotation() (lib/invezgo-client.js) translates the range
// into the spec's own `tail` param (how many weekly points to show) while
// keeping the actual Invezgo request window wide enough for the smoothing
// calculation — see that function's comment for why (an earlier version
// forwarded from/to as-is and a narrow user range starved the calculation,
// causing an honest but confusing NO_DATA for anything but the default).
const IDX_DATE_QUERY_RE = /^\d{4}-\d{2}-\d{2}$/;
app.get('/api/idx/sector-rotation', async (req, res) => {
  try {
    const { from, to } = req.query;
    if (from !== undefined && !IDX_DATE_QUERY_RE.test(from)) {
      return res.status(400).json({ success: false, error: 'Parameter from harus berformat YYYY-MM-DD' });
    }
    if (to !== undefined && !IDX_DATE_QUERY_RE.test(to)) {
      return res.status(400).json({ success: false, error: 'Parameter to harus berformat YYYY-MM-DD' });
    }
    if (from !== undefined && to !== undefined && from > to) {
      return res.status(400).json({ success: false, error: 'Parameter from tidak boleh setelah to' });
    }
    const data = await generateSectorRotation({ from, to });
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// POST /api/idx/master-screener — Fase 1: Invezgo /screener/screen whole-
// market formula scan (1 kuota = seluruh BEI). Formula hanya boleh memakai
// field yang sudah terverifikasi live (lihat INVEZGO_SCREENER_ALLOWED_FIELDS
// di lib/invezgo-client.js) — field lain ditolak di lib/invezgo-client.js
// sebelum kuota terpakai. Body: { formula: "per > 0 AND per < 15 AND roe > 15" }.
app.post('/api/idx/master-screener', async (req, res) => {
  try {
    const formula = req.body && req.body.formula;
    if (!formula || typeof formula !== 'string') {
      return res.status(400).json({ success: false, error: 'formula (string) wajib diisi' });
    }
    const data = await generateMasterScreener(formula);
    if (!data.available) {
      return res.json({ success: false, data });
    }
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/top-movers — Live Top Gainers, Losers, and Active Stocks
app.get('/api/idx/top-movers', async (req, res) => {
  try {
    const summary = await getIdxMarketSummary();
    return res.json({
      success: true,
      topGainers: summary.topGainers || [],
      topLosers: summary.topLosers || [],
      mostActive: summary.mostActive || [],
      updatedAt: summary.updatedAt
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/tv-scan — Screener teknikal+fundamental seluruh BEI dari
// TradingView Scanner (1 panggilan HTTP). PROTOTIPE: sumber tidak resmi,
// data tertunda ±10 menit. Kode universe yang tidak ada di scanner
// dikembalikan di coverage.notCovered (bukan diisi tebakan).
const TV_SCAN_SOURCE = 'TradingView Scanner (endpoint tidak resmi, data tertunda)';

app.get('/api/idx/tv-scan', async (req, res) => {
  try {
    const scan = await getMarketScan();
    const { rows, coverage } = reconcileWithUniverse(scan.rows, loadBaseUniverse());
    return res.json({
      success: true,
      source: TV_SCAN_SOURCE,
      fetchedAt: new Date(scan.fetchedAt).toISOString(),
      stale: scan.stale,
      ...(scan.error ? { refreshError: scan.error } : {}),
      coverage,
      rows
    });
  } catch (err) {
    console.error('[tv-scan] gagal:', err.message);
    return res.status(502).json({ success: false, source: TV_SCAN_SOURCE, error: 'Sumber TradingView tidak tersedia saat ini' });
  }
});

// GET /api/idx/tv-scan/:ticker — satu emiten. Emiten di universe tapi tidak
// tercakup scanner => 404 jujur dengan available:false.
app.get('/api/idx/tv-scan/:ticker', async (req, res) => {
  const code = String(req.params.ticker || '').toUpperCase();
  if (!/^[A-Z0-9-]{2,8}$/.test(code)) {
    return res.status(400).json({ success: false, error: 'Kode emiten tidak valid' });
  }
  try {
    const scan = await getMarketScan();
    const row = scan.rows.find(r => r.code === code);
    if (row) {
      return res.json({ success: true, source: TV_SCAN_SOURCE, fetchedAt: new Date(scan.fetchedAt).toISOString(), stale: scan.stale, available: true, row });
    }
    const inUniverse = Boolean(loadBaseUniverse()[code]);
    return res.status(404).json({
      success: false,
      source: TV_SCAN_SOURCE,
      available: false,
      reason: inUniverse ? 'NOT_IN_TRADINGVIEW_SCANNER' : 'UNKNOWN_TICKER',
      error: inUniverse
        ? 'Emiten ada di universe aplikasi tetapi tidak tercakup scanner TradingView — gunakan sumber lain (Yahoo/Invezgo)'
        : 'Kode emiten tidak dikenal'
    });
  } catch (err) {
    console.error('[tv-scan] gagal:', err.message);
    return res.status(502).json({ success: false, source: TV_SCAN_SOURCE, error: 'Sumber TradingView tidak tersedia saat ini' });
  }
});

// GET /api/idx/indices — Major IDX Indices and Sectoral Performance
app.get('/api/idx/indices', async (req, res) => {
  try {
    const [summary, lq45Quote, jiiQuote] = await Promise.all([getIdxMarketSummary(), getIdxIndexQuote('^JKLQ45'), getIdxIndexQuote('^JKII')]);
    // FIX (2026-09-24, bug audit): LQ45/IDX30/KOMPAS100/SRI-KEHATI/ISSI
    // prices and all 11 sector change% rows used to be hardcoded literal
    // constants that never changed (the exact same "+2.01%" for both LQ45
    // and IDX30 forever) — served as if real by a live endpoint, with no
    // disclosure. No real index/sector-rotation feed for these is
    // currently integrated (sector rotation exists for a different feature
    // via Invezgo /analysis/sector/rotation, but that's weekly-interval
    // COMPOSITE-based data, not a same-shape daily index/sector list — do
    // not repurpose it here without verifying the shape matches). Per
    // CLAUDE.md Aturan #1/#3: only IHSG (real, from getIdxMarketSummary())
    // is returned with values; every other index/sector is returned with
    // null values and an explicit unavailable flag instead of invented
    // numbers.
    const indices = [
      { code: 'IHSG', name: 'Indeks Harga Saham Gabungan', price: summary.ihsg.price, change: summary.ihsg.change, changePercent: summary.ihsg.changePercent, available: true },
      // 2026-10-05: LQ45 dan JII kini real dari Yahoo Finance (^JKLQ45, ^JKII); selebihnya tetap tidak tersedia.
      { code: 'LQ45', name: 'Indeks LQ45 Terlikuid', ...lq45Quote },
      { code: 'IDX30', name: 'Indeks IDX30 Bluechip', price: null, change: null, changePercent: null, available: false },
      { code: 'KOMPAS100', name: 'Indeks Kompas 100', price: null, change: null, changePercent: null, available: false },
      { code: 'SRI-KEHATI', name: 'Indeks SRI-KEHATI ESG', price: null, change: null, changePercent: null, available: false },
      { code: 'ISSI', name: 'Indeks Saham Syariah Indonesia', price: null, change: null, changePercent: null, available: false },
      { code: 'JII', name: 'Jakarta Islamic Index (30 saham syariah; bukan ISSI)', ...jiiQuote }
    ];

    return res.json({
      success: true,
      indices: indices,
      sectors: [],
      sectorsAvailable: false,
      dataNote: 'Hanya IHSG, LQ45, dan JII yang real (Yahoo Finance). Indeks lain (IDX30/KOMPAS100/SRI-KEHATI/ISSI) dan performa sektoral belum punya sumber data real yang terintegrasi — sebelumnya endpoint ini mengembalikan angka statis karangan, sekarang jujur dilabeli unavailable daripada dikarang.',
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/opportunity-radar — Dynamic Opportunity Radar across 950+ IDX Universe
app.get('/api/idx/opportunity-radar', async (req, res) => {
  try {
    const data = await getUniverseOpportunityRadar(req.query);
    return res.json(data);
  } catch (err) {
    console.error('[IDX Opportunity Radar Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/cron/warm-radar-fundamentals — Vercel Cron target (2026-09-18,
// user-requested: "Redis-backed fundamentals cache + cron warming 950
// saham"). Vercel Cron Jobs invoke the configured path with a GET request
// and, when CRON_SECRET is set in the project's env vars, an
// `Authorization: Bearer <CRON_SECRET>` header — verified below so this
// endpoint can't be triggered publicly to rack up Yahoo calls. Fails
// closed (403) if CRON_SECRET isn't configured at all, never runs
// unauthenticated. See warmRadarFundamentalsRotating() (lib/idx-data-engine.js)
// for the rotating-cursor design (Vercel Hobby only allows 1 cron run/day
// and a 30s function budget, so full 950-ticker coverage happens
// progressively over ~3 days, not in one run).
app.get('/api/cron/warm-radar-fundamentals', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  try {
    const result = await warmRadarFundamentalsRotating(25000);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Radar Fundamentals Cron Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/cron/warm-technical-indicators — Vercel Cron target for the
// Unified Screener's technical-indicator cache (2026-09-18). Same fail-
// closed CRON_SECRET guard and rotating-cursor design as
// warm-radar-fundamentals above — see warmTechnicalRotating() (lib/idx-
// data-engine.js) for the rationale (Vercel Hobby: 1 cron/day, 30s budget,
// full ~958-ticker coverage reached progressively).
// FIX (2026-09-18, user-requested win-rate validation, "keduanya
// sekaligus"): also logs today's Unified Screener "confirmed" signals for
// the forward paper-trading log (Track B) — piggybacked on this cron
// rather than a 3rd one, since Vercel Hobby caps at 2 cron jobs (both
// already used). Budget for warmTechnicalRotating() trimmed from 25s to
// 20s to leave headroom for the signal-logging step (a whole-market
// generateUnifiedScreener() pass — cache-only reads, no live Yahoo
// fetches, should be fast, but never assume "fast enough" without a
// margin on a 30s function).
// FIX (2026-10-01, user-requested: "lakukan uji kebenaran [konsensus
// screener]... hari ke 1, 2, dan 3"): also logs today's Konsensus
// Screener rows for a SEPARATE forward-validation log (Track D — see
// logTodaysConsensusSignals()/lib/idx-data-engine.js), same piggyback
// reasoning as Track B above. generateScreenerConsensus() itself is a
// whole-market pass too (cache-only reads given warmTechnicalRotating()
// just ran, same cost class as Track B's own generateUnifiedScreener()
// call) — budget trimmed again, 20s -> 15s, to keep headroom for BOTH
// logging steps combined on a 30s function.
app.get('/api/cron/warm-technical-indicators', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  try {
    const result = await warmTechnicalRotating(15000);
    let signalLog = null;
    try {
      signalLog = await logTodaysUnifiedScreenerSignals();
    } catch (logErr) {
      console.error('[Screener Signal Log Cron Error]', logErr);
      signalLog = { added: 0, error: logErr.message };
    }
    let consensusLog = null;
    try {
      consensusLog = await logTodaysConsensusSignals();
    } catch (logErr) {
      console.error('[Consensus Signal Log Cron Error]', logErr);
      consensusLog = { added: 0, error: logErr.message };
    }
    return res.json({ success: true, ...result, signalLog, consensusLog });
  } catch (err) {
    console.error('[Technical Indicators Cron Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/unified-screener — Skema Screener Terpadu (2026-09-18),
// menggabungkan Opportunity Radar + Market Radar + Smart Money Screener +
// Screener lama menjadi 1 endpoint filterable. Lihat komentar
// generateUnifiedScreener() (lib/idx-data-engine.js) untuk rincian formula
// skor Whale/Uptrend dan sumber data whole-market yang dipakai.
app.get('/api/idx/unified-screener', async (req, res) => {
  try {
    const data = await generateUnifiedScreener(req.query);
    return res.json(data);
  } catch (err) {
    console.error('[Unified Screener Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/screener-consensus — Screener Consensus (2026-09-27,
// user-requested: "mempertajam kesimpulan beli" — user was confused by
// this app's 6 separate screening features each surfacing different
// tickers with nothing cross-checking between them). Only surfaces a
// ticker when `minAgree` (default 3) of 5 independent screening systems
// agree it looks bullish today — see generateScreenerConsensus() (lib/
// idx-data-engine.js) for exactly which 5 systems, their pre-existing
// qualifying thresholds, and why Radar Akumulasi/Distribusi was
// deliberately excluded as a 6th (already folded into Unified Screener's
// own whaleScore — counting it again would double-count one signal as
// two independent votes).
app.get('/api/idx/screener-consensus', async (req, res) => {
  try {
    const data = await generateScreenerConsensus(req.query);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[Screener Consensus Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/strategies — list Strategy Engine V1 definitions
// (id/name/version/weights/mandatoryConditions/scoreBands), so the UI can
// build a strategy picker without hardcoding the 4 strategies client-side.
app.get('/api/strategy-engine/strategies', async (req, res) => {
  try {
    return res.json({ success: true, strategies: listStrategies() });
  } catch (err) {
    console.error('[Strategy Engine List Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/scan?strategy=swing-flow&tickers=BBCA,BBRI&date=YYYY-MM-DD
// Strategy Engine V1 (2026-09-24). `tickers` is REQUIRED and user-supplied
// — this deliberately does NOT default to scanning the whole ~958-ticker
// universe on every request (that would burn Invezgo quota on an
// unauthenticated GET). Whole-universe scanning belongs in a scheduled
// cron job (see warmTechnicalRotating()/warmRadarFundamentalsRotating()
// for the established pattern this app already uses for other whole-
// market Invezgo scans) — not yet wired for the Strategy Engine as of this
// commit; run it manually with an explicit ticker list until that cron
// exists. Every ticker is passed through the Regulatory Health Gate before
// any indicator is computed (lib/regulatory-gate.js) — a FLAGGED/UNKNOWN/
// DATA_ERROR ticker returns DATA_INSUFFICIENT with zero Invezgo calls.
app.get('/api/strategy-engine/scan', async (req, res) => {
  try {
    const strategyId = String(req.query.strategy || '').trim();
    if (!strategyId) return res.status(400).json({ success: false, error: 'Parameter "strategy" wajib diisi (lihat GET /api/strategy-engine/strategies)' });
    const tickersRaw = String(req.query.tickers || '').trim();
    if (!tickersRaw) return res.status(400).json({ success: false, error: 'Parameter "tickers" wajib diisi (pisahkan dengan koma), mis. ?tickers=BBCA,BBRI' });
    const tickers = tickersRaw.split(',').map(t => t.trim()).filter(Boolean);
    if (tickers.length > 50) return res.status(400).json({ success: false, error: 'Maksimal 50 ticker per request (proteksi kuota Invezgo) — jadwalkan scan whole-market lewat cron, bukan endpoint on-demand ini' });

    const date = req.query.date ? String(req.query.date) : null;
    const data = await runStrategyForUniverse(tickers, strategyId, { date });
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[Strategy Engine Scan Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/latest?strategy=swing-flow&date=YYYY-MM-DD
// Reads today's (or a given day's) persisted STRONG/QUALIFIED signals
// accumulated so far by warmStrategyEngineRotating() — a cheap Redis read,
// no Invezgo calls. Empty array is honest ("nothing found yet today"),
// not an error.
app.get('/api/strategy-engine/latest', async (req, res) => {
  try {
    const strategyId = String(req.query.strategy || '').trim();
    if (!strategyId) return res.status(400).json({ success: false, error: 'Parameter "strategy" wajib diisi' });
    const data = await getLatestStrategyEngineSignals(strategyId, req.query.date ? String(req.query.date) : null);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[Strategy Engine Latest Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/daily-stats?strategy=hidden-accumulation&days=14
// Read-only trend view: {processed, STRONG, QUALIFIED, WATCH, REJECT,
// DATA_INSUFFICIENT, qualifyingRate} per day, oldest first. Built
// specifically to watch whether removing FOREIGN from
// hidden-accumulation/momentum-candidate's mandatoryConditions (see
// foreignFlow.js's header comment) actually raises their qualifying rate
// going forward — no historical backtest is possible here (order-book/
// intraday data has no confirmed historical retention at Invezgo), so
// this is the only honest way to validate the fix. See
// getStrategyEngineDailyStats() (lib/engine/strategy/StrategyEngine.js).
app.get('/api/strategy-engine/daily-stats', async (req, res) => {
  try {
    const strategyId = String(req.query.strategy || '').trim();
    if (!strategyId) return res.status(400).json({ success: false, error: 'Parameter "strategy" wajib diisi' });
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 30);
    const data = await getStrategyEngineDailyStats(strategyId, days);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[Strategy Engine Daily Stats Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/conglomerates
// Serves canonical conglomerate seed list (data/conglomerates.json) for universe filtering
let _conglomeratesCache = null;
app.get('/api/strategy-engine/conglomerates', (req, res) => {
  try {
    if (!_conglomeratesCache) {
      const filePath = path.join(__dirname, 'data', 'conglomerates.json');
      if (fs.existsSync(filePath)) {
        _conglomeratesCache = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    }
    if (!_conglomeratesCache) {
      return res.status(404).json({ success: false, error: 'Data konglomerasi tidak ditemukan' });
    }
    return res.json({ success: true, ..._conglomeratesCache });
  } catch (err) {
    console.error('[Strategy Engine Conglomerates Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/strategy-engine/conglomerate-matrix
// Aggregates real-time performance, intra-group breadth, leader vs laggard,
// and catch-up opportunities across all 11 IDX conglomerate groups. Cached for 3 mins.
let _conglomerateMatrixCache = null;
let _conglomerateMatrixCacheTime = 0;
const CONGLOMERATE_MATRIX_TTL_MS = 3 * 60 * 1000;

app.get('/api/strategy-engine/conglomerate-matrix', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === 'true';
    if (!forceRefresh && _conglomerateMatrixCache && (Date.now() - _conglomerateMatrixCacheTime < CONGLOMERATE_MATRIX_TTL_MS)) {
      return res.json({ success: true, cached: true, ..._conglomerateMatrixCache });
    }

    const filePath = path.join(__dirname, 'data', 'conglomerates.json');
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'Data konglomerasi tidak ditemukan' });
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const groups = Array.isArray(raw.groups) ? raw.groups : [];
    const relations = Array.isArray(raw.relations) ? raw.relations : [];

    const activeRelations = relations.filter(r => r.ticker && (r.status === 'VERIFIED' || r.status === 'REVIEW'));
    const uniqueTickers = [...new Set(activeRelations.map(r => String(r.ticker).toUpperCase().replace(/\.JK$/i, '').trim()))];

    const quoteResults = await fetchYahooQuoteBatched(uniqueTickers, 10);
    const quotes = {};
    quoteResults.forEach((r, idx) => {
      const tk = uniqueTickers[idx];
      if (r.status === 'fulfilled' && r.value) {
        quotes[tk] = r.value;
      }
    });

    const processedGroups = groups.map(g => {
      const rels = activeRelations.filter(r => r.group_id === g.group_id);
      const members = rels.map(r => {
        const tk = String(r.ticker).toUpperCase().replace(/\.JK$/i, '').trim();
        const q = quotes[tk] || null;
        const price = (q && typeof q.price === 'number') ? q.price : null;
        const changePct = (q && typeof q.changePercent === 'number') ? q.changePercent : 0;
        const volume = (q && typeof q.volume === 'number') ? q.volume : 0;
        const isSimulated = !!(q && q.isSimulated);
        return {
          ticker: tk,
          relationType: r.relation_type,
          ownershipPct: r.ownership_pct || null,
          price,
          changePercent: Math.round(changePct * 100) / 100,
          volume,
          isSimulated
        };
      });

      const validMembers = members.filter(m => m.price != null && !m.isSimulated);
      const advancers = validMembers.filter(m => m.changePercent > 0).length;
      const decliners = validMembers.filter(m => m.changePercent < 0).length;
      const unchanged = validMembers.filter(m => m.changePercent === 0).length;
      const avgChange = validMembers.length > 0
        ? Math.round((validMembers.reduce((sum, m) => sum + m.changePercent, 0) / validMembers.length) * 100) / 100
        : 0;
      const breadthPct = validMembers.length > 0 ? Math.round((advancers / validMembers.length) * 100) : 0;

      const sorted = [...validMembers].sort((a, b) => b.changePercent - a.changePercent);
      const leader = sorted.length > 0 ? sorted[0] : null;
      const laggard = sorted.length > 1 ? sorted[sorted.length - 1] : null;

      let catchUpOpportunity = null;
      if (leader && laggard && leader.changePercent >= 2.0 && (leader.changePercent - laggard.changePercent >= 2.5)) {
        catchUpOpportunity = {
          leaderTicker: leader.ticker,
          leaderChangePct: leader.changePercent,
          laggardTicker: laggard.ticker,
          laggardChangePct: laggard.changePercent,
          spreadPct: Math.round((leader.changePercent - laggard.changePercent) * 100) / 100,
          note: `${laggard.ticker} (${laggard.changePercent >= 0 ? '+' : ''}${laggard.changePercent}%) tertinggal ${Math.round((leader.changePercent - laggard.changePercent) * 10) / 10}% di belakang ${leader.ticker} (+${leader.changePercent}%) dalam satu grup konglomerasi ${g.group_name}.`
        };
      }

      return {
        groupId: g.group_id,
        groupName: g.group_name,
        anchorPerson: g.anchor_person,
        sector: g.sector,
        memberCount: members.length,
        avgChangePct: avgChange,
        breadthPct,
        advancers,
        decliners,
        unchanged,
        leader,
        laggard,
        catchUpOpportunity,
        members: sorted
      };
    });

    processedGroups.sort((a, b) => b.avgChangePct - a.avgChangePct);

    const payload = {
      timestamp: Date.now(),
      totalGroups: processedGroups.length,
      totalTickersMonitored: uniqueTickers.length,
      groups: processedGroups
    };

    _conglomerateMatrixCache = payload;
    _conglomerateMatrixCacheTime = Date.now();

    return res.json({ success: true, cached: false, ...payload });
  } catch (err) {
    console.error('[Strategy Engine Conglomerate Matrix Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});


// GET /api/strategy-engine/daily-picks?limit=10 — sidebar widget source.
// Read-only: merges the day's (or most recent trading day's) already-
// persisted STRONG/QUALIFIED signals across all 4 strategies, re-runs the
// winning strategy for just the top `limit` tickers to attach a real
// explanation, and caches the result 10 min. Never fabricates picks —
// returns fewer than `limit` (with `note` explaining why) if the day's
// rotating scan hasn't found enough yet. See getDailyTopPicks() for the
// full reasoning (lib/engine/strategy/StrategyEngine.js).
app.get('/api/strategy-engine/daily-picks', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 25);
    const forceRefresh = req.query.refresh === 'true' || req.query.force === '1' || req.query.force === 'true';
    const data = await getDailyTopPicks(limit, forceRefresh);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[Strategy Engine Daily Picks Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/cron/warm-strategy-engine — CRON_SECRET-guarded rotating
// whole-universe warmer for the Strategy Engine (see
// warmStrategyEngineRotating()'s header comment, lib/engine/strategy/
// StrategyEngine.js, for why this is NOT in vercel.json's `crons` array:
// Vercel Hobby caps a project at 2 scheduled cron jobs and both slots are
// already used by warm-radar-fundamentals/warm-technical-indicators).
// Point an external scheduler (cron-job.org, a GitHub Actions scheduled
// workflow, etc.) at this URL with `Authorization: Bearer <CRON_SECRET>`
// to actually automate it — or swap out one of the 2 existing slots.
// ?strategy= defaults to swing-flow (the strategy with no mandatory
// conditions, so it makes the most progress per run even on tickers
// missing one data point).
app.get('/api/cron/warm-strategy-engine', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  try {
    const strategyId = String(req.query.strategy || 'swing-flow').trim();
    // Anggaran 16 dtk + batas per-emiten 11 dtk < maxDuration fungsi (30 dtk, vercel.json).
    const result = await warmStrategyEngineRotating(16000, strategyId);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Strategy Engine Cron Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/cron/warm-daily-picks — CRON_SECRET-guarded: hitung ulang & simpan cache Rekomendasi Harian.
// Dipanggil workflow SETELAH scan (langkah terpisah): scan (~16 dtk) + validasi ulang picks (~15-20 dtk)
// tidak muat dalam satu invokasi fungsi (maxDuration 30 dtk), dan cache kosong membuat widget (timeout
// klien 15 dtk) gagal untuk pengunjung pertama. limit=10 sama dengan yang diminta widget.
app.get('/api/cron/warm-daily-picks', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  try {
    const startedAt = Date.now();
    const data = await getDailyTopPicks(10, true);
    return res.json({
      success: true,
      date: data.date,
      count: data.count,
      revalidationUnverified: data.revalidationUnverified,
      cacheTtlSec: data.cacheTtlSec,
      durationMs: Date.now() - startedAt
    });
  } catch (err) {
    console.error('[Daily Picks Warm Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/cron/autonomous-cycle — CRON_SECRET-guarded: siklus eksekusi Autonomous AI Trading Engine.
// Memeriksa jam bursa IDX, mengevaluasi exit (SL/TP/Trailing Stop), menghitung sizing 1% risk & cash buffer 20%,
// dan mengkalibrasi bobot adaptif otomatis di sisi server.
app.get('/api/cron/autonomous-cycle', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  try {
    const force = req.query.force === 'true';
    const result = await runAutonomousMarketCycle({ force });
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Autonomous Cycle Cron Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// POST /api/ai/autonomous-cycle — trigger siklus autonomous on-demand (CRON_SECRET atau verified user session)
app.post('/api/ai/autonomous-cycle', aiRateLimiter, async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  const isCronAuth = secret && authHeader === `Bearer ${secret}`;
  if (!isCronAuth) {
    const session = await verifySupabaseSession(req);
    if (!session.verified) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Sesi valid atau CRON_SECRET diperlukan' });
    }
  }
  try {
    const force = Boolean(req.body?.force || req.query?.force === 'true');
    const result = await runAutonomousMarketCycle({ force });
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Autonomous Cycle Execution Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/ai/autonomous-state — membaca state virtual paper portfolio & riwayat kalibrasi dari server
app.get('/api/ai/autonomous-state', (req, res) => {
  try {
    const state = loadAutonomousAccountState();
    return res.json({ success: true, data: state });
  } catch (err) {
    console.error('[Autonomous State Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/ai/market-schedule — status jam buka/tutup bursa IDX terkini (WIB)
app.get('/api/ai/market-schedule', (req, res) => {
  try {
    const schedule = isIdxMarketOpen();
    return res.json({ success: true, data: schedule });
  } catch (err) {
    console.error('[Market Schedule Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/ai/hypotheses — mengambil katalog hipotesis kuantitatif beserta metrik & status pengujiannya
app.get('/api/ai/hypotheses', (req, res) => {
  try {
    const catalog = getHypothesisCatalog();
    return res.json({ success: true, count: catalog.length, data: catalog });
  } catch (err) {
    console.error('[Hypotheses Fetch Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// FAB-01 (audit 2026-11-04): the old POST handler accepted `returnSamples`
// straight from the client — any caller could POST fabricated numbers and
// have the SHARED catalog persist status ACCEPTED / "EDGE TERBUKTI" for every
// user (evidence poisoning) — and its server-derived path mapped fields that
// closed trades do not carry (`realizedPnLPct`/`returnPct`), silently turning
// every sample into 0%. Samples now come ONLY from the real autonomous paper
// account's closed trades: pct = realizedPnL (rupiah) / totalCost (rupiah) *
// 100. Trades whose numbers cannot produce an honest percentage are skipped,
// never defaulted to 0.
function hypothesisReturnSamplesFromClosedTrades(closedTrades) {
  const trades = Array.isArray(closedTrades) ? closedTrades : [];
  const samples = [];
  for (const t of trades) {
    if (!t || typeof t !== 'object') continue;
    const realizedPnL = Number(t.realizedPnL);
    const totalCost = Number(t.totalCost);
    if (!Number.isFinite(realizedPnL) || !Number.isFinite(totalCost) || totalCost <= 0) continue;
    const pct = (realizedPnL / totalCost) * 100;
    if (!Number.isFinite(pct)) continue;
    samples.push(Number(pct.toFixed(4)));
  }
  return samples;
}

// POST /api/ai/hypotheses/test — menjalankan evaluasi statistik hipotesis kuantitatif berbasis data empiris riil
//
// FAB-01: this endpoint writes the shared hypothesis catalog, so it now
// requires a verified Supabase session (demo/guest is not sufficient) — it
// used to be completely unauthenticated. Client-supplied samples are
// rejected outright (400 CLIENT_SAMPLES_NOT_ACCEPTED); the only sample
// source is the autonomous account's real closed trades. A result that
// cannot be computed honestly (DATA_INSUFFICIENT) is returned to the caller
// but never persisted.
app.post('/api/ai/hypotheses/test', aiRateLimiter, async (req, res) => {
  try {
    const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
    const headerToken = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
    if (!headerToken) {
      return res.status(401).json({
        success: false,
        error: 'Sesi login diperlukan untuk menguji hipotesis.',
        code: 'AUTH_TOKEN_MISSING'
      });
    }
    const session = await verifySupabaseToken(headerToken);
    if (session.transient) {
      return res.status(503).json({
        success: false,
        error: 'Layanan verifikasi sesi sedang tidak tersedia. Coba lagi sebentar lagi.',
        code: 'AUTH_VERIFICATION_UNAVAILABLE',
        retryable: true
      });
    }
    if (!session.verified) {
      return res.status(401).json({
        success: false,
        error: 'Sesi login tidak valid atau sudah kedaluwarsa. Silakan login ulang.',
        code: 'AUTH_TOKEN_INVALID'
      });
    }

    const body = req.body || {};
    // Evidence poisoning guard (AGENTS.md Aturan #1 & #28): samples are
    // measured server-side from real trades only, never supplied by a caller.
    if (Object.prototype.hasOwnProperty.call(body, 'returnSamples')) {
      return res.status(400).json({
        success: false,
        error: 'Sampel return tidak boleh dikirim klien; evaluation memakai closed trade riil akun autonomous.',
        code: 'CLIENT_SAMPLES_NOT_ACCEPTED'
      });
    }

    const { hypothesisId, benchmarkReturnPct } = body;
    if (!hypothesisId) {
      return res.status(400).json({ success: false, error: 'hypothesisId wajib diberikan' });
    }
    const catalog = getHypothesisCatalog();
    const idx = catalog.findIndex(h => h.id === hypothesisId);
    if (idx === -1) {
      return res.status(404).json({ success: false, error: `Hipotesis ${hypothesisId} tidak ditemukan` });
    }

    const hypo = catalog[idx];
    const state = loadAutonomousAccountState();
    const samples = hypothesisReturnSamplesFromClosedTrades(state && state.closedTrades);

    // benchmarkReturnPct is the caller's market benchmark choice (not sample
    // data), but an absurd value could still force a fake "EDGE TERBUKTI"
    // verdict through meanExcessReturnPct — bound it to a sane return range.
    const benchmark = benchmarkReturnPct == null || benchmarkReturnPct === '' ? 0 : Number(benchmarkReturnPct);
    if (!Number.isFinite(benchmark) || benchmark < -100 || benchmark > 100) {
      return res.status(400).json({ success: false, error: 'benchmarkReturnPct harus angka antara -100 dan 100', code: 'INVALID_BENCHMARK_RETURN' });
    }

    const evaluated = evaluateHypothesisStatistically(hypo, samples, benchmark);

    // AGENTS.md Aturan #1 & #28: if the real sample count is < 10, report
    // DATA_INSUFFICIENT honestly and do NOT overwrite the shared catalog
    // with it (the old code persisted it unconditionally).
    if (evaluated.status === 'DATA_INSUFFICIENT') {
      return res.json({
        success: true,
        hypothesis: evaluated,
        persisted: false,
        sampleSource: 'autonomous_closed_trades',
        reason: 'DATA_INSUFFICIENT'
      });
    }

    catalog[idx] = evaluated;
    saveHypothesisCatalog(catalog);

    return res.json({
      success: true,
      hypothesis: evaluated,
      persisted: true,
      sampleSource: 'autonomous_closed_trades'
    });
  } catch (err) {
    console.error('[Hypothesis Test Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/accumulation-backtest — hasil backtest akumulasi 2 tahun (dihitung OFFLINE oleh
// scripts/backtest/run-accumulation-backtest.mjs lalu disimpan ke data/backtests/accumulation-backtest.json;
// terlalu berat untuk fungsi serverless: ±500 tanggal Invezgo + riwayat harga ±950 emiten). Hanya MEMBACA file;
// bila belum ada, available:false (bukan angka karangan). Lihat lib/backtest/accumulation-backtest.js.
app.get('/api/idx/accumulation-backtest', (req, res) => {
  try {
    const file = path.join(__dirname, 'data', 'backtests', 'accumulation-backtest.json');
    if (!fs.existsSync(file)) {
      return res.json({ success: true, available: false, reason: 'Backtest belum dijalankan (scripts/backtest/run-accumulation-backtest.mjs).' });
    }
    return res.json({ success: true, available: true, ...JSON.parse(fs.readFileSync(file, 'utf8')) });
  } catch (err) {
    console.error('[Accumulation Backtest Read Error]', err);
    return res.status(500).json({ success: false, error: 'Gagal membaca hasil backtest akumulasi' });
  }
});

// GET /api/idx/unified-screener-backtest — Track A win-rate validation
// (2026-09-18, user-requested: "bagaimana agar saya bisa menguji apakah
// screener benar atau salah"). See runUnifiedScreenerBacktest()'s header
// comment (lib/idx-data-engine.js) for the full methodology and why the
// valuation component is deliberately excluded from this backtest.
// ?lookbackDays=10-90 (default 45), ?forwardDays=5-60 (default 20).
// ?variants=true compares 4 formula tweaks (baseline/whale4/noDoubleCount/
// techScore80) from the SAME fetched data in one response — see
// runUnifiedScreenerBacktest()'s variants comment for what each tests.
app.get('/api/idx/unified-screener-backtest', async (req, res) => {
  try {
    const data = await runUnifiedScreenerBacktest(req.query);
    return res.json(data);
  } catch (err) {
    console.error('[Unified Screener Backtest Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/screener-signal-log — Track B win-rate validation: the
// forward paper-trading log's current state (pending + resolved entries),
// resolving any newly-matured entries on read. See
// getScreenerSignalLogSummary()/resolveScreenerSignalLog() (lib/idx-data-
// engine.js).
app.get('/api/idx/screener-signal-log', async (req, res) => {
  try {
    const data = await getScreenerSignalLogSummary();
    return res.json(data);
  } catch (err) {
    console.error('[Screener Signal Log Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/screener-calibration-report — Track C: kalibrasi bobot dari
// Track B (forward log) yang sudah terkumpul (2026-09-30, user-requested:
// "bagaimana membuat trading engine semakin lama semakin pintar dari data
// yang sudah dibaca"). Laporan pecah win-rate/alpha per whaleScore &
// rentang uptrendScore — TIDAK mengubah bobot formula otomatis (lihat
// komentar getScreenerCalibrationReport() untuk alasan: ml/README.md
// sudah mendokumentasikan percobaan ML otomatis yang gagal karena
// overfitting pada sampel kecil).
app.get('/api/idx/screener-calibration-report', async (req, res) => {
  try {
    const data = await getScreenerCalibrationReport();
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[Screener Calibration Report Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/consensus-signal-log — Track D win-rate validation
// (2026-10-01, user-requested: "lakukan uji kebenaran pada konsensus
// screener... hari ke 1, 2 dan 3 apakah benar naik atau turun, sehingga
// screener bisa dipercaya kebenaran dan prediksinya"). Returns the
// Konsensus Screener forward-validation log's current state (per-horizon
// d1/d2/d3 win-rate & avg return, broken down by how many systems
// agreed), resolving any newly-matured horizon on read. See
// getConsensusSignalLogSummary()/resolveConsensusSignalLog() (lib/idx-
// data-engine.js) — this is a SEPARATE log from Track B/C above (those
// forward-test Unified Screener's own "confirmed" signals over 20 days;
// this one specifically tests Konsensus Screener membership over 1/2/3
// days, the exact question the user asked).
app.get('/api/idx/consensus-signal-log', async (req, res) => {
  try {
    const data = await getConsensusSignalLogSummary();
    return res.json(data);
  } catch (err) {
    console.error('[Consensus Signal Log Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/accumulation-distribution — Accumulation & Distribution Scanner
// (LQ45 default when no ?tickers= is given — pass one to scan any other
// slice, e.g. a batch of the full ~900+ IDX universe).
app.get('/api/idx/accumulation-distribution', async (req, res) => {
  try {
    const data = await getUniverseAccumulationDistribution(req.query);
    return res.json(data);
  } catch (err) {
    console.error('[IDX Acc/Dist Scanner Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/accumulation-distribution-range — Net Akumulasi/Distribusi
// seluruh BEI dijumlahkan lintas 2-30 hari bursa (user-requested 2026-09-28:
// "saya belum bisa menganalisis saham yang diakumulasi oleh bandar selama
// 2 sampai 30 hari secara nett"). ?days=N (default 10, clamp 2-30).
app.get('/api/idx/accumulation-distribution-range', async (req, res) => {
  try {
    const data = await getUniverseAccumulationDistributionRange({ days: req.query.days });
    return res.json(data);
  } catch (err) {
    console.error('[IDX Net Acc/Dist Range Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// POST /api/idx/accumulation-distribution — same as GET but takes a JSON
// `tickers` array in the body (same pattern as POST /api/idx/ai-scan),
// for scanning larger batches than comfortably fits a query string when
// the client is paging through the full IDX universe.
app.post('/api/idx/accumulation-distribution', async (req, res) => {
  try {
    const data = await getUniverseAccumulationDistribution({
      timeframe: req.body.timeframe,
      tickers: Array.isArray(req.body.tickers) ? req.body.tickers : undefined
    });
    return res.json(data);
  } catch (err) {
    console.error('[IDX Acc/Dist Scanner Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/foreign-flow — REMOVED (2026-09-26, user-reported: "TOP 5
// FOREIGN NET BUY/SELL" widget menampilkan data menyesatkan). Endpoint ini
// hanya dikonsumsi oleh widget yang sudah dihapus di public/js/41-
// stockchat-cockpit.js. getUniverseForeignFlow() sendiri TETAP ADA di
// lib/idx-data-engine.js karena masih dipakai internal oleh Unified
// Screener (bukan lewat HTTP) — lihat komentar di sana.

// GET /api/idx/flow-trail/:ticker — Interactive Transaction Flow Visualizer per Ticker
app.get('/api/idx/flow-trail/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    const timeframe = (req.query.timeframe || '1D').toUpperCase();
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const data = await getTransactionFlowVisualizer(ticker, timeframe);
    return res.json(data);
  } catch (err) {
    console.error('[IDX Flow Trail Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/calendar — Corporate Actions (Dividends, Splits, Rights Issues, RUPS)
// FIX (2026-09-18): dulu sinkron (data hardcoded fiksi); sekarang async
// karena memanggil Invezgo real (lihat getIdxCalendarData() di idx-client.js).
app.get('/api/idx/calendar', async (req, res) => {
  try {
    const cal = await getIdxCalendarData(req.query);
    return res.json({ success: true, ...cal });
  } catch (err) {
    console.error('[IDX Calendar Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/idx/financial-statement/:ticker — Ringkasan Laporan Keuangan Real
// (Invezgo) untuk auto-fill Harga Wajar/MoS. Lihat komentar
// generateFinancialStatementSummary() di idx-data-engine.js untuk disclosure
// faktor skala EPS dan metodologi derived-shares.
app.get('/api/idx/financial-statement/:ticker', async (req, res) => {
  try {
    const ticker = req.params.ticker;
    if (!ticker) return res.status(400).json({ success: false, error: 'Ticker required' });

    const data = await generateFinancialStatementSummary(ticker);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[IDX Financial Statement Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// Indonesia Economic Data Engine (BI + BPS)
// STATUS (2026-09-28): scaffolding — see lib/economic-data-engine.js and
// lib/providers/bi-client.js/bps-client.js for the full explanation.
// No indicator data (inflasi/PDB/ekspor-impor/JISDOR/Kurs Transaksi) is
// verified yet: this sandbox's egress proxy blocks both bi.go.id and
// webapi.bps.go.id, and there is no BPS_API_KEY configured. These routes
// intentionally return honest NOT_CONFIGURED/UNAVAILABLE/not_verified
// states — per CLAUDE.md Aturan #1, never a fabricated number.

// GET /api/economic/health — combined BI + BPS reachability/config status.
app.get('/api/economic/health', async (req, res) => {
  try {
    const health = await getEconomicHealth();
    return res.json(health);
  } catch (err) {
    console.error('[Economic Health Error]', err);
    return res.status(500).json({ error: publicErrorMessage(err) });
  }
});

// GET /api/economic/bps/datasets — BPS dataset discovery (spec §7). Requires
// BPS_API_KEY; returns { ok:false, reason:'NOT_CONFIGURED' } honestly
// without it. ?model=data|subject|unit|var (default 'data'), ?domain=
// (default '0000' = nasional).
app.get('/api/economic/bps/datasets', async (req, res) => {
  try {
    const result = await discoverBpsDatasets(req.query.model, req.query.domain);
    return res.json({
      success: result.ok,
      provider: 'BPS',
      source: { name: 'Badan Pusat Statistik', type: 'official_api', url: 'https://webapi.bps.go.id/developer' },
      data: result.ok ? result.raw : null,
      meta: { status: result.ok ? 'VERIFIED' : result.reason, schemaVerified: result.schemaVerified === true }
    });
  } catch (err) {
    console.error('[BPS Discovery Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/economic/bps/indicators — Strategic Indicators (spec `model=indicators`,
// skema SUDAH terverifikasi dari dokumentasi resmi — lihat
// fetchBpsStrategicIndicators() di lib/providers/bps-client.js). Requires
// BPS_API_KEY dan ?domain= (WAJIB — kode wilayah nasional/pusat BELUM
// terverifikasi, jadi tidak ada default di sini; lihat catatan di
// bps-client.js). Optional: ?var=, ?page=, ?lang= (default 'ind').
app.get('/api/economic/bps/indicators', async (req, res) => {
  try {
    const result = await getBpsStrategicIndicators({
      domain: req.query.domain,
      lang: req.query.lang,
      varId: req.query.var,
      page: req.query.page
    });
    return res.json({
      success: result.ok,
      provider: 'BPS',
      source: { name: 'Badan Pusat Statistik', type: 'official_api', url: 'https://webapi.bps.go.id/documentation/' },
      data: result.ok ? result.records : [],
      pagination: result.ok ? result.pagination : null,
      meta: { status: result.ok ? 'VERIFIED' : result.reason, message: result.message || null }
    });
  } catch (err) {
    console.error('[BPS Strategic Indicators Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/economic/bi/jisdor — NOT yet implemented (SOAP schema
// unverified, see bi-client.js). Returns access:'not_verified' honestly.
app.get('/api/economic/bi/jisdor', async (req, res) => {
  try {
    const result = await fetchBiJisdor();
    return res.json({
      success: false,
      provider: 'BI',
      source: { name: 'Bank Indonesia', type: 'official_api', url: 'https://www.bi.go.id/biwebservice/wskursbi.asmx' },
      data: [],
      meta: { status: result.access === 'not_verified' ? 'UNAVAILABLE' : 'ERROR', message: result.message }
    });
  } catch (err) {
    console.error('[BI JISDOR Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// GET /api/economic/bi/exchange-rate — NOT yet implemented (same reason as
// /bi/jisdor above).
app.get('/api/economic/bi/exchange-rate', async (req, res) => {
  try {
    const result = await fetchBiKursTransaksi(req.query.currency, req.query.date);
    return res.json({
      success: false,
      provider: 'BI',
      source: { name: 'Bank Indonesia', type: 'official_api', url: 'https://www.bi.go.id/biwebservice/wskursbi.asmx' },
      data: [],
      meta: { status: result.access === 'not_verified' ? 'UNAVAILABLE' : 'ERROR', message: result.message }
    });
  } catch (err) {
    console.error('[BI Exchange Rate Error]', err);
    return res.status(500).json({ success: false, error: publicErrorMessage(err) });
  }
});

// Serve static assets from the public/ directory (client-facing files only —
// keeps data/, lib/, server.js, etc. out of reach when running as a plain
// Node server, matching Vercel's static/function split)
const PUBLIC_DIR = path.join(__dirname, 'public');
app.use(express.static(PUBLIC_DIR, {
  extensions: ['html', 'htm']
}));

// Route fallback for primary app entry point
app.get('/app', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Fallback for HTML5 client-side routing
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Start HTTP server on 0.0.0.0:3000 (when not managed by Vercel serverless runtime)
// NOTE (2026-10-02, audit "cek konfigurasi Vercel production" — jangan
// ditanyakan ulang): Vercel TIDAK PERNAH menjalankan `npm start`/`node
// server.js` — api/index.js meng-import `app` langsung dari sini sebagai
// handler serverless (lihat vercel.json: functions."api/index.js"), jadi
// guard `!process.env.VERCEL` di atas sudah cukup untuk mencegah
// app.listen() berjalan dua kali di production. Env var Vercel di-inject
// langsung ke process.env dari dashboard — tidak pernah lewat file .env
// sama sekali (file itu memang tidak pernah ikut deploy, lihat
// .gitignore). KARENA ITU: jangan tambahkan flag `--env-file=.env` ke
// script start/dev di package.json — selain tidak relevan untuk Vercel,
// itu akan membuat `npm start` CRASH (`node: .env: not found`) di mesin
// manapun yang belum bikin `.env` lokal (clone baru, CI, dst). Untuk
// testing lokal dengan key real, jalankan manual:
// `node --env-file=.env server.js`.
if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('Money Watch Pro server running on http://0.0.0.0:' + PORT);
  });
}

export default app;
