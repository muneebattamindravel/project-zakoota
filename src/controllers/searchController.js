const Device = require('../models/device');
const User = require('../models/user');
const ActivityChunk = require('../models/activityChunk');
const Command = require('../models/command');
const DeviceError = require('../models/deviceError');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildRegex(q) {
  const keywords = q.trim().split(/\s+/).filter(Boolean);
  const pattern = keywords.map(escapeRegex).join('|');
  return { regex: new RegExp(pattern, 'i'), keywords };
}

/**
 * Build a MongoDB date range filter for a given field.
 * If caller passed a plain date (no time), treat `to` as end-of-day.
 * If NO date range is given for activity chunks we default to the last 7 days
 * to avoid a full-collection regex scan on nested arrays.
 */
function dateFilter(from, to, field, defaultDays = 0) {
  const range = {};

  if (from) {
    range.$gte = new Date(from);
  } else if (defaultDays > 0) {
    const d = new Date();
    d.setDate(d.getDate() - defaultDays);
    range.$gte = d;
  }

  if (to) {
    const d = new Date(to);
    if (!to.includes('T')) d.setHours(23, 59, 59, 999);
    range.$lte = d;
  }

  return Object.keys(range).length ? { [field]: range } : {};
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

const MAX_PER_COLLECTION = 30;
// Cap individual query time so one slow query can't hang the whole request.
const QUERY_TIMEOUT_MS = 20000;
// Default look-back for activity chunks when no date range is supplied.
const ACTIVITY_DEFAULT_DAYS = 7;

async function globalSearch(req, res) {
  try {
    const { q, from, to } = req.query;

    if (!q || q.trim().length < 2) {
      return res.status(400).json({
        ok: false,
        error: 'Query must be at least 2 characters.',
      });
    }

    const { regex, keywords } = buildRegex(q);

    // ── Run all collection searches in parallel ──────────────────────────────
    const [devices, users, activityChunks, commands, errors] = await Promise.all([

      // Devices — no date filter (small collection, fast)
      Device.find({
        $or: [
          { deviceId: regex },
          { name: regex },
          { username: regex },
          { designation: regex },
        ],
      })
        .maxTimeMS(QUERY_TIMEOUT_MS)
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // Zakoota dashboard users
      User.find({
        $or: [
          { username: regex },
          { email: regex },
          { role: regex },
        ],
      })
        .select('-passwordHash')
        .maxTimeMS(QUERY_TIMEOUT_MS)
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // Activity Chunks — default to last 7 days when no range given to avoid
      // full-collection scans on the nested logDetails array.
      ActivityChunk.find({
        ...dateFilter(from, to, 'startAt', ACTIVITY_DEFAULT_DAYS),
        $or: [
          { deviceId: regex },
          { 'logDetails.appName': regex },
          { 'logDetails.title': regex },
          { 'logDetails.processName': regex },
        ],
      })
        .select('deviceId startAt endAt logTotals logDetails')
        .sort({ startAt: -1 })
        .maxTimeMS(QUERY_TIMEOUT_MS)
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // Commands
      Command.find({
        ...dateFilter(from, to, 'createdAt'),
        $or: [
          { deviceId: regex },
          { type: regex },
          { target: regex },
        ],
      })
        .sort({ createdAt: -1 })
        .maxTimeMS(QUERY_TIMEOUT_MS)
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // Device Errors
      DeviceError.find({
        ...dateFilter(from, to, 'createdAt'),
        $or: [
          { deviceId: regex },
          { errorType: regex },
          { message: regex },
        ],
      })
        .sort({ createdAt: -1 })
        .maxTimeMS(QUERY_TIMEOUT_MS)
        .limit(MAX_PER_COLLECTION)
        .lean(),
    ]);

    // ── Enrich activity chunks ───────────────────────────────────────────────
    // 1. Pull matching logDetails rows so the UI can highlight them.
    const enrichedChunks = activityChunks.map((chunk) => {
      const matchingDetails = (chunk.logDetails || []).filter(
        (d) =>
          regex.test(d.appName || '') ||
          regex.test(d.title || '') ||
          regex.test(d.processName || '')
      );
      // Drop full logDetails from payload — frontend only needs matchingDetails.
      const { logDetails: _dropped, ...rest } = chunk;
      return { ...rest, matchingDetails };
    });

    // 2. Fetch device info for every unique deviceId that appears in chunks
    //    so the frontend can show the device name instead of the raw ID.
    const chunkDeviceIds = [...new Set(enrichedChunks.map((c) => c.deviceId).filter(Boolean))];
    const chunkDevices = chunkDeviceIds.length
      ? await Device.find({ deviceId: { $in: chunkDeviceIds } })
          .select('deviceId name username designation userId')
          .lean()
      : [];
    const deviceByDeviceId = {};
    for (const d of chunkDevices) deviceByDeviceId[d.deviceId] = d;

    // Attach _device to each chunk so the frontend has name/userId readily.
    const finalChunks = enrichedChunks.map((c) => ({
      ...c,
      _device: deviceByDeviceId[c.deviceId] || null,
    }));

    // ── Totals & response ────────────────────────────────────────────────────
    const totals = {
      devices: devices.length,
      users: users.length,
      activityChunks: finalChunks.length,
      commands: commands.length,
      errors: errors.length,
    };
    totals.total = Object.values(totals).reduce((a, b) => a + b, 0);

    const effectiveFrom = from || (() => {
      const d = new Date();
      d.setDate(d.getDate() - ACTIVITY_DEFAULT_DAYS);
      return d.toISOString().split('T')[0];
    })();

    console.log(
      `[search] q="${q.trim()}" from=${effectiveFrom} to=${to || 'now'} → total=${totals.total}`
    );

    return res.json({
      ok: true,
      data: {
        query: q.trim(),
        keywords,
        dateRange: {
          from: from || null,
          to: to || null,
          effectiveFrom,      // let the UI show the actual window used
        },
        results: {
          devices,
          users,
          activityChunks: finalChunks,
          commands,
          errors,
        },
        totals,
      },
    });
  } catch (err) {
    console.error('[search] error:', err);
    return res.status(500).json({ ok: false, error: 'Search failed.' });
  }
}

module.exports = { globalSearch };
