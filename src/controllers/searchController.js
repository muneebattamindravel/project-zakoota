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

/**
 * Build a case-insensitive OR regex from space-separated keywords.
 * e.g. "chrome slack" → /chrome|slack/i
 */
function buildRegex(q) {
  const keywords = q.trim().split(/\s+/).filter(Boolean);
  const pattern = keywords.map(escapeRegex).join('|');
  return { regex: new RegExp(pattern, 'i'), keywords };
}

/**
 * Build a MongoDB date range filter for a given field.
 * If `to` is a date-only string (no time), treat it as end-of-day.
 */
function dateFilter(from, to, field) {
  if (!from && !to) return {};
  const range = {};
  if (from) range.$gte = new Date(from);
  if (to) {
    const d = new Date(to);
    // If caller passed a plain date (no time component) push to end of day
    if (!to.includes('T')) d.setHours(23, 59, 59, 999);
    range.$lte = d;
  }
  return { [field]: range };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

const MAX_PER_COLLECTION = 30;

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

    // Run all five collection searches in parallel
    const [devices, users, activityChunks, commands, errors] = await Promise.all([

      // ── Devices ────────────────────────────────────────────────────────────
      // No date range (devices don't have meaningful event timestamps)
      Device.find({
        $or: [
          { deviceId: regex },
          { name: regex },
          { username: regex },
          { designation: regex },
        ],
      })
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // ── Dashboard Users (Zakoota admin accounts) ───────────────────────────
      User.find({
        $or: [
          { username: regex },
          { email: regex },
          { role: regex },
        ],
      })
        .select('-passwordHash')
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // ── Activity Chunks ────────────────────────────────────────────────────
      // Searches nested logDetails array (appName, title, processName) + deviceId
      ActivityChunk.find({
        ...dateFilter(from, to, 'startAt'),
        $or: [
          { deviceId: regex },
          { 'logDetails.appName': regex },
          { 'logDetails.title': regex },
          { 'logDetails.processName': regex },
        ],
      })
        .sort({ startAt: -1 })
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // ── Commands ───────────────────────────────────────────────────────────
      Command.find({
        ...dateFilter(from, to, 'createdAt'),
        $or: [
          { deviceId: regex },
          { type: regex },
          { target: regex },
        ],
      })
        .sort({ createdAt: -1 })
        .limit(MAX_PER_COLLECTION)
        .lean(),

      // ── Device Errors ──────────────────────────────────────────────────────
      DeviceError.find({
        ...dateFilter(from, to, 'createdAt'),
        $or: [
          { deviceId: regex },
          { errorType: regex },
          { message: regex },
        ],
      })
        .sort({ createdAt: -1 })
        .limit(MAX_PER_COLLECTION)
        .lean(),
    ]);

    // For activity chunks, attach which logDetails rows actually matched
    // so the frontend can highlight the exact app/title hit.
    const enrichedChunks = activityChunks.map((chunk) => {
      const matchingDetails = (chunk.logDetails || []).filter(
        (d) =>
          regex.test(d.appName || '') ||
          regex.test(d.title || '') ||
          regex.test(d.processName || '')
      );
      return { ...chunk, matchingDetails };
    });

    const totals = {
      devices: devices.length,
      users: users.length,
      activityChunks: activityChunks.length,
      commands: commands.length,
      errors: errors.length,
    };
    totals.total = Object.values(totals).reduce((a, b) => a + b, 0);

    console.log(
      `[search] q="${q.trim()}" from=${from || '-'} to=${to || '-'} → total=${totals.total}`
    );

    return res.json({
      ok: true,
      data: {
        query: q.trim(),
        keywords,
        dateRange: { from: from || null, to: to || null },
        results: {
          devices,
          users,
          activityChunks: enrichedChunks,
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
