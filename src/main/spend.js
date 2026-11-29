// A monthly spend limit. GrizzyCode already books an estimated cost per day for models whose provider reports a price
// (OpenRouter and similar); models on this Mac and providers with no price cost nothing here. A limit of 0 means no limit.
const money = (v) => `$${(Number(v) || 0).toFixed(2)}`;

// Estimated dollars so far in the month containing `now`, from the per-day ledger { 'YYYY-MM-DD': { cost } }.
function monthToDate(usage, now = new Date()) {
  const prefix = now.toISOString().slice(0, 7);
  let total = 0;
  for (const [day, v] of Object.entries(usage?.days || {})) if (day.startsWith(prefix)) total += Number(v?.cost) || 0;
  return total;
}

// { state: 'off' | 'ok' | 'nearing' | 'reached', spent, limit }
function status(settings, usage, now = new Date()) {
  const limit = Math.max(0, Number(settings?.monthlyLimitUSD) || 0);
  const spent = monthToDate(usage, now);
  if (!limit) return { state: 'off', spent, limit: 0 };
  return { state: spent >= limit ? 'reached' : spent >= limit * 0.8 ? 'nearing' : 'ok', spent, limit };
}

// The message that replaces a run once the limit is reached, or null.
function block(settings, usage, now = new Date()) {
  const s = status(settings, usage, now);
  return s.state === 'reached'
    ? `Spend limit reached: ${money(s.spent)} of ${money(s.limit)} estimated this month. Raise the limit in Settings → Usage, or pick a model on this Mac.`
    : null;
}

module.exports = { monthToDate, status, block, money };
