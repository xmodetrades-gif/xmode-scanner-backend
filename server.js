import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 3000);
const CG_BASE = process.env.COINGECKO_BASE_URL || 'https://api.coingecko.com/api/v3';
const CG_PAGES = Number(process.env.COINGECKO_PAGES || 2);
const CG_PER_PAGE = Number(process.env.COINGECKO_PER_PAGE || 250);
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const ALERT_MIN_SCORE = Number(process.env.ALERT_MIN_SCORE || 80);
const ALERT_MIN_VOLUME_SPIKE = Number(process.env.ALERT_MIN_VOLUME_SPIKE || 2.5);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

function cgHeaders() {
  const key = process.env.COINGECKO_API_KEY;
  return key ? { 'x-cg-demo-api-key': key } : {};
}

async function cg(path) {
  const res = await fetch(CG_BASE + path, { headers: cgHeaders() });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`CoinGecko ${res.status}: ${body.slice(0, 250)}`);
  }
  return res.json();
}

function calcScore(c, avgVolume30d) {
  const marketCap = Number(c.market_cap || 0);
  const volume = Number(c.total_volume || 0);
  const vmc = marketCap > 0 ? (volume / marketCap) * 100 : 0;
  const ch24 = Number(c.price_change_percentage_24h || 0);
  const ch7 = Number(c.price_change_percentage_7d_in_currency || 0);
  const ch30 = Number(c.price_change_percentage_30d_in_currency || 0);
  const spike = avgVolume30d > 0 ? volume / avgVolume30d : null;

  let s = 0;
  s += Math.min(30, vmc * 2.2);
  s += Math.min(18, Math.log10(volume / 100000 + 1) * 7);
  s += ch24 > 0 ? Math.min(12, ch24 * 0.8) : Math.max(-8, ch24 * 0.25);
  s += ch7 > 0 ? Math.min(10, ch7 * 0.25) : Math.max(-6, ch7 * 0.15);
  s += ch30 > 0 ? Math.min(8, ch30 * 0.08) : Math.max(-5, ch30 * 0.05);

  if (marketCap > 0 && marketCap < 10_000_000) s += 14;
  else if (marketCap < 50_000_000) s += 11;
  else if (marketCap < 100_000_000) s += 8;
  else if (marketCap < 500_000_000) s += 4;
  else if (marketCap > 5_000_000_000) s -= 4;

  if (spike) s += Math.min(18, (spike - 1) * 12);
  return Math.max(0, Math.min(100, Math.round(s)));
}

async function getAverageVolumes(coinIds) {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from('coin_snapshots')
    .select('coin_id, volume_24h')
    .in('coin_id', coinIds)
    .gte('scanned_at', since);

  if (error) throw error;

  const buckets = new Map();
  for (const row of data || []) {
    const v = Number(row.volume_24h || 0);
    if (!buckets.has(row.coin_id)) buckets.set(row.coin_id, []);
    if (v > 0) buckets.get(row.coin_id).push(v);
  }

  const out = new Map();
  for (const [id, values] of buckets.entries()) {
    const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    out.set(id, avg);
  }
  return out;
}

async function sendDiscordAlert(message) {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return false;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: message })
  });

  return res.ok;
}

function alertMessage(row) {
  return [
    '🔥 **xMode Volume Anomaly**',
    `Coin: **${row.name} (${String(row.symbol || '').toUpperCase()})**`,
    `Price: $${Number(row.price || 0).toLocaleString(undefined, { maximumFractionDigits: 8 })}`,
    `Market Cap: $${Number(row.market_cap || 0).toLocaleString()}`,
    `24h Volume: $${Number(row.volume_24h || 0).toLocaleString()}`,
    `Vol/MCap: ${Number(row.volume_mcap_pct || 0).toFixed(2)}%`,
    `30D Volume Spike: ${row.volume_spike_30d ? Number(row.volume_spike_30d).toFixed(2) + 'x' : 'N/A'}`,
    `Score: **${row.score}/100**`,
    '',
    '*Not Financial Advice — Always DYOR.*'
  ].join('\\n');
}

async function runScan() {
  const started = new Date();
  let markets = [];

  for (let page = 1; page <= CG_PAGES; page++) {
    const path = `/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${CG_PER_PAGE}&page=${page}&sparkline=false&price_change_percentage=24h,7d,30d&locale=en`;
    const data = await cg(path);
    markets = markets.concat(data);
    await new Promise(r => setTimeout(r, 350));
  }

  const coinIds = markets.map(c => c.id);
  const avgMap = await getAverageVolumes(coinIds);

  const coins = markets.map(c => ({
    id: c.id,
    symbol: c.symbol,
    name: c.name,
    image: c.image,
    market_cap_rank: c.market_cap_rank,
    updated_at: new Date().toISOString()
  }));

  const { error: coinErr } = await supabase.from('coins').upsert(coins, { onConflict: 'id' });
  if (coinErr) throw coinErr;

  const snapshots = markets.map(c => {
    const avgVol = avgMap.get(c.id) || null;
    const volume = Number(c.total_volume || 0);
    const marketCap = Number(c.market_cap || 0);
    const spike = avgVol ? volume / avgVol : null;
    const score = calcScore(c, avgVol);

    return {
      coin_id: c.id,
      price: c.current_price,
      market_cap: c.market_cap,
      fully_diluted_valuation: c.fully_diluted_valuation,
      volume_24h: c.total_volume,
      circulating_supply: c.circulating_supply,
      total_supply: c.total_supply,
      max_supply: c.max_supply,
      change_24h: c.price_change_percentage_24h,
      change_7d: c.price_change_percentage_7d_in_currency,
      change_30d: c.price_change_percentage_30d_in_currency,
      volume_mcap_pct: marketCap > 0 ? (volume / marketCap) * 100 : null,
      avg_volume_30d: avgVol,
      volume_spike_30d: spike,
      score,
      scanned_at: started.toISOString()
    };
  });

  const { error: snapErr } = await supabase.from('coin_snapshots').insert(snapshots);
  if (snapErr) throw snapErr;

  const hot = snapshots
    .filter(s => s.score >= ALERT_MIN_SCORE || Number(s.volume_spike_30d || 0) >= ALERT_MIN_VOLUME_SPIKE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  let alertsSent = 0;
  for (const s of hot) {
    const coin = coins.find(c => c.id === s.coin_id);
    const row = { ...coin, ...s };
    const message = alertMessage(row);
    const sent = await sendDiscordAlert(message);
    await supabase.from('alerts').insert({
      coin_id: s.coin_id,
      score: s.score,
      volume_spike_30d: s.volume_spike_30d,
      message,
      sent_to_discord: sent
    });
    if (sent) alertsSent++;
  }

  return { scanned: markets.length, alerts: hot.length, discord_sent: alertsSent, started_at: started.toISOString() };
}

app.get('/health', (req, res) => res.json({ ok: true, service: 'xmode-cg-scanner-backend' }));

app.get('/api/coins', async (req, res) => {
  const limit = Math.min(Number(req.query.limit || 500), 1000);
  const sort = req.query.sort || 'score';
  const ascending = false;

  let query = supabase.from('latest_coin_snapshots').select('*').limit(limit);

  if (sort === 'volume_mcap') query = query.order('volume_mcap_pct', { ascending });
  else if (sort === 'volume_spike') query = query.order('volume_spike_30d', { ascending });
  else if (sort === 'market_cap') query = query.order('market_cap', { ascending });
  else query = query.order('score', { ascending });

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ data });
});

app.post('/api/scan', async (req, res) => {
  if (ADMIN_SECRET && req.headers['x-admin-secret'] !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const result = await runScan();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/coin/:id/history', async (req, res) => {
  const { data, error } = await supabase
    .from('coin_snapshots')
    .select('*')
    .eq('coin_id', req.params.id)
    .order('scanned_at', { ascending: false })
    .limit(200);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ data });
});

if (process.env.ENABLE_CRON === 'true') {
  const mins = Number(process.env.SCAN_INTERVAL_MINUTES || 30);
  setInterval(() => {
    runScan().then(r => console.log('scheduled scan', r)).catch(e => console.error('scheduled scan error', e));
  }, mins * 60 * 1000);
}

app.listen(PORT, () => console.log(`xMode backend running on :${PORT}`));

export { runScan };
