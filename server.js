/*
  VOIDEX CSU — Backend Server
  Node.js + Express

  Endpoints:
    POST /api/clan/create      — register a new clan
    GET  /api/clan/:name       — get clan info
    PUT  /api/clan/:name       — update clan (webhook/players)
    DELETE /api/clan/:name     — delete clan
    POST /api/hatch            — receive hatch from Lua script
    GET  /api/hatches/:clan    — get recent hatches for a clan
    GET  /api/hatches/live     — SSE stream for real-time updates
    POST /api/test/:clan       — send a test Discord notification

  Deploy to: Railway / Render / Vercel (serverless needs adapter)
  Local:     node server.js  (runs on port 3000)
*/

const express  = require('express');
const cors     = require('cors');
const fs       = require('fs');
const path     = require('path');
const fetch    = require('node-fetch');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ─────────────────────────────
app.use(cors({ origin: '*' }));
app.use(express.json());

// Serve frontend static files
app.use(express.static(path.join(__dirname, '../frontend')));

// ── Data persistence (JSON file) ───────────
const DATA_DIR  = path.join(__dirname, 'data');
const CLANS_FILE = path.join(DATA_DIR, 'clans.json');
const HATCHES_FILE = path.join(DATA_DIR, 'hatches.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(CLANS_FILE))   fs.writeFileSync(CLANS_FILE, '{}');
if (!fs.existsSync(HATCHES_FILE)) fs.writeFileSync(HATCHES_FILE, '[]');

function readClans() {
  try { return JSON.parse(fs.readFileSync(CLANS_FILE, 'utf8')); }
  catch { return {}; }
}
function saveClans(data) {
  fs.writeFileSync(CLANS_FILE, JSON.stringify(data, null, 2));
}
function readHatches() {
  try { return JSON.parse(fs.readFileSync(HATCHES_FILE, 'utf8')); }
  catch { return []; }
}
function saveHatches(data) {
  // Keep only last 500 hatches total
  const trimmed = data.slice(-500);
  fs.writeFileSync(HATCHES_FILE, JSON.stringify(trimmed, null, 2));
}

// ── SSE clients ───────────────────────────
const sseClients = new Set();

function broadcastSSE(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(res => {
    try { res.write(payload); }
    catch {}
  });
}

// ══════════════════════════════════════════
//  CLAN ROUTES
// ══════════════════════════════════════════

// POST /api/clan/create
app.post('/api/clan/create', (req, res) => {
  const { clanName, webhook, players, ping } = req.body;

  if (!clanName || !webhook) {
    return res.status(400).json({ error: 'clanName and webhook are required' });
  }
  if (!webhook.includes('discord.com/api/webhooks/')) {
    return res.status(400).json({ error: 'Invalid Discord webhook URL' });
  }

  const clans = readClans();
  const key = clanName.toUpperCase().trim().replace(/\s+/g, '_');

  if (clans[key]) {
    return res.status(409).json({ error: 'Clan name already taken. Choose a different name.' });
  }

  clans[key] = {
    clanName: clanName.trim(),
    key,
    webhook,
    players: players || [],
    ping: ping || '',
    created: new Date().toISOString(),
    hatches: 0,
    active: true,
  };

  saveClans(clans);
  console.log(`[CSU] Clan created: ${key}`);
  res.json({ success: true, key, clanName: clans[key].clanName });
});

// GET /api/clan/:name
app.get('/api/clan/:name', (req, res) => {
  const clans = readClans();
  const key = req.params.name.toUpperCase().replace(/\s+/g, '_');
  const clan = clans[key];
  if (!clan) return res.status(404).json({ error: 'Clan not found' });

  // Don't expose webhook in GET
  const safe = { ...clan };
  delete safe.webhook;
  res.json(safe);
});

// GET /api/clans (all clans — no webhook exposed)
app.get('/api/clans', (req, res) => {
  const clans = readClans();
  const safe = {};
  for (const [k, v] of Object.entries(clans)) {
    safe[k] = { ...v };
    delete safe[k].webhook;
  }
  res.json(safe);
});

// PUT /api/clan/:name
app.put('/api/clan/:name', (req, res) => {
  const clans = readClans();
  const key = req.params.name.toUpperCase().replace(/\s+/g, '_');
  if (!clans[key]) return res.status(404).json({ error: 'Clan not found' });

  const { webhook, players, ping, clanName } = req.body;
  if (webhook) clans[key].webhook = webhook;
  if (players !== undefined) clans[key].players = players;
  if (ping    !== undefined) clans[key].ping    = ping;
  if (clanName) clans[key].clanName = clanName;

  saveClans(clans);
  res.json({ success: true });
});

// DELETE /api/clan/:name
app.delete('/api/clan/:name', (req, res) => {
  const clans = readClans();
  const key = req.params.name.toUpperCase().replace(/\s+/g, '_');
  if (!clans[key]) return res.status(404).json({ error: 'Clan not found' });

  delete clans[key];
  saveClans(clans);
  res.json({ success: true });
});

// ══════════════════════════════════════════
//  HATCH ROUTES
// ══════════════════════════════════════════

// POST /api/hatch  — called by Lua script (no clan_name needed)
app.post('/api/hatch', async (req, res) => {
  const { player, pet, rarity, scope, reporter } = req.body;

  if (!player || !rarity) {
    return res.status(400).json({ error: 'Missing required fields: player, rarity' });
  }

  // Only process Secrets
  if (rarity.toLowerCase() !== 'secret') {
    return res.json({ success: true, skipped: true, reason: 'Not a Secret' });
  }

  const clans   = readClans();
  const hatches = readHatches();
  const notified = [];

  // Loop every clan — send to each one that is watching this player
  for (const [key, clan] of Object.entries(clans)) {
    const watching = (clan.players || []).map(p => p.toLowerCase());
    const playerMatches = watching.length === 0 || watching.includes(player.toLowerCase());

    if (!playerMatches) continue;

    // Build hatch record per clan
    const hatch = {
      id:        Date.now() + Math.random(), // unique per clan
      clanKey:   key,
      clanName:  clan.clanName,
      player,
      pet:       pet || 'Unknown Pet',
      rarity,
      scope:     scope || 'SERVER',
      reporter:  reporter || 'unknown',
      timestamp: new Date().toISOString(),
      time:      new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }),
    };

    hatches.push(hatch);
    clan.hatches = (clan.hatches || 0) + 1;
    notified.push(clan.clanName);

    // Broadcast SSE
    broadcastSSE({ type: 'hatch', hatch });

    // Send Discord
    await sendDiscordWebhook(clan, hatch);
  }

  saveHatches(hatches);
  saveClans(clans);

  console.log(`[CSU] Hatch: ${player} → Secret ${pet} | Notified ${notified.length} clan(s): ${notified.join(', ') || 'none'}`);
  res.json({ success: true, notified });
});

// GET /api/hatches/:clan
app.get('/api/hatches/:clan', (req, res) => {
  const key = req.params.clan.toUpperCase().replace(/\s+/g, '_');
  const allHatches = readHatches();
  const clanHatches = key === 'ALL'
    ? allHatches
    : allHatches.filter(h => h.clanKey === key);
  res.json(clanHatches.slice(-100).reverse()); // last 100, newest first
});

// GET /api/hatches/live — SSE
app.get('/api/hatches/live', (req, res) => {
  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  // Send recent hatches on connect
  const recent = readHatches().slice(-20).reverse();
  res.write(`data: ${JSON.stringify({ type: 'init', hatches: recent })}\n\n`);

  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// POST /api/test/:clan — test notification
app.post('/api/test/:clan', async (req, res) => {
  const clans = readClans();
  const key = req.params.clan.toUpperCase().replace(/\s+/g, '_');
  const clan = clans[key];

  if (!clan) return res.status(404).json({ error: 'Clan not found' });

  const testHatch = {
    player:    'TestPlayer',
    pet:       'Blossom Ninja',
    rarity:    'Secret',
    scope:     'SERVER',
    timestamp: new Date().toISOString(),
    time:      new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }),
    isTest:    true,
  };

  await sendDiscordWebhook(clan, testHatch);
  res.json({ success: true });
});

// ══════════════════════════════════════════
//  DISCORD WEBHOOK SENDER
// ══════════════════════════════════════════
async function sendDiscordWebhook(clan, hatch) {
  if (!clan.webhook) return;

  const embed = {
    title:       `⭐  ${hatch.pet}  ⭐`,
    description: `${clan.ping ? clan.ping + '\n' : ''}**${hatch.player}** just hatched a Secret!${hatch.isTest ? '\n\n*This is a test notification*' : ''}`,
    color:       0xdc2626,  // red
    fields: [
      { name: '⭐ Rarity',  value: `\`Secret\``,           inline: true },
      { name: '👤 Player',  value: `\`${hatch.player}\``,  inline: true },
      { name: '🖥️ Scope',   value: `\`${hatch.scope}\``,   inline: true },
    ],
    footer: {
      text: `Voidex CSU  •  ${clan.clanName}  •  ${hatch.time}`,
    },
    thumbnail: { url: 'https://i.imgur.com/qTPd0RM.png' },
  };

  const payload = {
    username:   'Voidex CSU',
    avatar_url: 'https://i.imgur.com/qTPd0RM.png',
    embeds:     [embed],
  };

  try {
    const response = await fetch(clan.webhook, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload),
    });
    if (!response.ok) {
      console.error(`[CSU] Webhook failed for ${clan.key}: ${response.status}`);
    } else {
      console.log(`[CSU] Discord notified for ${clan.key}`);
    }
  } catch (err) {
    console.error(`[CSU] Webhook error for ${clan.key}:`, err.message);
  }
}

// ── Fallback: serve index.html ─────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

app.listen(PORT, () => {
  console.log(`[CSU] Voidex CSU running on http://localhost:${PORT}`);
});
