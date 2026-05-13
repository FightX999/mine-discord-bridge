// ============================================================
//  Mine-Discord Bridge  —  Standalone Edition
//  Usage: node index.js
// ============================================================

import mineflayer from "mineflayer";
import { Client as DiscordClient, GatewayIntentBits } from "discord.js";
import { SocksClient } from "socks";
import readline from "readline";

// ─── Helpers ─────────────────────────────────────────────────
const rand    = (mn, mx) => Math.random() * (mx - mn) + mn;
const randInt = (mn, mx) => Math.floor(rand(mn, mx + 1));
const sleep   = (ms)     => new Promise(r => setTimeout(r, ms));

const log = (tag, msg) => {
  const ts = new Date().toLocaleTimeString("en-IN", { hour12: false });
  console.log(`[${ts}] [${tag}] ${msg}`);
};

// ─── CLI prompt helpers ───────────────────────────────────────
function ask(rl, question) {
  return new Promise(resolve => rl.question(question, ans => resolve(ans.trim())));
}

async function askSecret(question) {
  return new Promise(resolve => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let input = "";
    stdin.on("data", function handler(ch) {
      ch = ch.toString();
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", handler);
        process.stdout.write("\n");
        resolve(input.trim());
      } else if (ch === "\u0003") {
        process.exit();
      } else if (ch === "\u007f") {
        if (input.length > 0) {
          input = input.slice(0, -1);
          process.stdout.write("\b \b");
        }
      } else {
        input += ch;
        process.stdout.write("*");
      }
    });
  });
}

// ─── Proxy parsing ────────────────────────────────────────────
function parseProxyLine(line) {
  line = line.trim().replace(/^socks[45]:\/\//i, "").replace(/^http:\/\//i, "");
  if (!line || line.startsWith("#")) return null;

  let userId, password, host, port;

  if (line.includes("@")) {
    const atIdx = line.lastIndexOf("@");
    const auth  = line.slice(0, atIdx);
    const hp    = line.slice(atIdx + 1);
    const ci    = hp.lastIndexOf(":");
    if (ci === -1) return null;
    host = hp.slice(0, ci);
    port = parseInt(hp.slice(ci + 1), 10);
    [userId, password] = auth.split(":");
  } else {
    const parts = line.split(":");
    if (parts.length === 2) {
      [host] = parts; port = parseInt(parts[1], 10);
    } else if (parts.length === 4) {
      const p1 = parseInt(parts[1], 10), p3 = parseInt(parts[3], 10);
      if (!isNaN(p1) && p1 > 0 && p1 <= 65535) {
        host = parts[0]; port = p1; userId = parts[2]; password = parts[3];
      } else if (!isNaN(p3) && p3 > 0 && p3 <= 65535) {
        userId = parts[0]; password = parts[1]; host = parts[2]; port = p3;
      } else return null;
    } else return null;
  }

  if (!host || isNaN(port) || port <= 0 || port > 65535) return null;
  return { host, port, userId, password };
}

// ─── State ────────────────────────────────────────────────────
let mcBot           = null;
let discordClient   = null;
let mcConnected     = false;
let discordConnected = false;
let running         = false;
let stopping        = false;
let reconnecting    = false;
let kickCount       = 0;
let behaviorTimer   = null;
let reconnectTimer  = null;
let proxyList       = [];
let proxyIndex      = 0;
let config          = null;

// ─── Anti-AFK movement ───────────────────────────────────────
// Constantly does small random moves so server never idle-kicks the bot.

function stopBehavior() {
  if (behaviorTimer) { clearTimeout(behaviorTimer); behaviorTimer = null; }
}

function scheduleBehavior(bot) {
  if (stopping || mcBot !== bot) return;

  behaviorTimer = setTimeout(async () => {
    if (stopping || mcBot !== bot || !mcConnected) return;
    try {
      const action = randInt(0, 8);
      switch (action) {
        case 0: case 1: {
          // Look around randomly
          const yaw   = rand(-Math.PI, Math.PI);
          const pitch = rand(-0.4, 0.4);
          await bot.look(yaw, pitch, true);
          break;
        }
        case 2: {
          // Small head nudge
          const y = (bot.entity?.yaw ?? 0)   + rand(-0.3, 0.3);
          const p = (bot.entity?.pitch ?? 0) + rand(-0.1, 0.1);
          await bot.look(y, Math.max(-0.5, Math.min(0.5, p)), false);
          break;
        }
        case 3: {
          // Swing arm
          bot.swingArm("right");
          break;
        }
        case 4: {
          // Sneak briefly
          bot.setControlState("sneak", true);
          await sleep(randInt(500, 1500));
          if (mcBot === bot) bot.setControlState("sneak", false);
          break;
        }
        case 5: {
          // Jump
          bot.setControlState("jump", true);
          await sleep(100);
          if (mcBot === bot) bot.setControlState("jump", false);
          break;
        }
        case 6: {
          // Walk forward a bit then stop — AFK shuffle
          bot.setControlState("forward", true);
          await sleep(randInt(400, 1000));
          if (mcBot === bot) bot.setControlState("forward", false);
          break;
        }
        case 7: {
          // Strafe left or right briefly
          const dir = Math.random() > 0.5 ? "left" : "right";
          bot.setControlState(dir, true);
          await sleep(randInt(300, 700));
          if (mcBot === bot) bot.setControlState(dir, false);
          break;
        }
        case 8: {
          // Walk backward a tiny bit
          bot.setControlState("back", true);
          await sleep(randInt(200, 500));
          if (mcBot === bot) bot.setControlState("back", false);
          break;
        }
      }
    } catch { /* ignore movement errors */ }

    // Schedule next action after 4-12 seconds
    scheduleBehavior(bot);
  }, randInt(4000, 12000));
}

// ─── Reconnect logic ─────────────────────────────────────────
const FAST_RECONNECT_KEYWORDS = [
  "reconnect", "re-connect", "connect to", "transfer",
  "hub", "lobby", "redirect", "switching", "moved to",
  "please join", "join us", "rejoin",
];

function isServerRedirect(msg) {
  if (typeof msg !== "string") return false;
  const lower = msg.toLowerCase();
  return FAST_RECONNECT_KEYWORDS.some(kw => lower.includes(kw));
}

function reconnectDelay(isKick) {
  if (isKick) {
    const base = Math.min(15000 * Math.pow(2, kickCount - 1), 120000);
    return base * rand(0.75, 1.25);
  }
  return rand(5000, 12000);
}

function scheduleReconnect(isKick, fast = false) {
  if (reconnecting || !running || stopping || !config) return;
  reconnecting = true;

  if (isKick && !fast && proxyList.length > 0) {
    proxyIndex = (proxyIndex + 1) % proxyList.length;
    const next = proxyList[proxyIndex];
    log("MC", `Rotating proxy → ${next.host}:${next.port} (${proxyIndex + 1}/${proxyList.length})`);
  }

  const delay = fast ? rand(800, 2500) : reconnectDelay(isKick);
  log("MC", `Reconnecting in ${(delay / 1000).toFixed(1)}s...`);

  reconnectTimer = setTimeout(() => {
    reconnecting = false;
    if (!stopping && running && config) connectMinecraft();
  }, delay);
}

// ─── Minecraft connection ─────────────────────────────────────
function destroyMcBot() {
  if (!mcBot) return;
  const bot = mcBot;
  mcBot = null;
  mcConnected = false;
  stopBehavior();
  try { bot.removeAllListeners(); bot.end(); } catch {}
}

function parseMcHost(raw) {
  const ci = raw.lastIndexOf(":");
  if (ci !== -1) {
    const port = parseInt(raw.slice(ci + 1), 10);
    if (!isNaN(port) && port > 0 && port <= 65535)
      return { host: raw.slice(0, ci), port };
  }
  return { host: raw, port: 25565 };
}

async function connectMinecraft() {
  if (stopping) return;

  const { host: mcHost, port: mcPort } = parseMcHost(config.minecraftHost);
  const proxy      = proxyList.length > 0 ? proxyList[proxyIndex] : null;
  const proxyLabel = proxy ? ` via ${proxy.host}:${proxy.port}` : "";

  log("MC", `Connecting to ${mcHost}:${mcPort}${proxyLabel}...`);

  let preConnectedSocket = null;
  if (proxy) {
    try {
      const result = await SocksClient.createConnection({
        proxy: {
          host: proxy.host,
          port: proxy.port,
          type: 5,
          ...(proxy.userId ? { userId: proxy.userId, password: proxy.password ?? "" } : {}),
        },
        command: "connect",
        destination: { host: mcHost, port: mcPort },
      });
      preConnectedSocket = result.socket;
    } catch (err) {
      log("MC", `Proxy tunnel failed (${proxy.host}:${proxy.port}): ${err.message}`);
      scheduleReconnect(false);
      return;
    }
  }

  if (stopping) { preConnectedSocket?.destroy(); return; }

  const botOptions = {
    host:                   mcHost,
    port:                   mcPort,
    username:               config.botUsername,
    version:                config.minecraftVersion,
    auth:                   "offline",
    hideErrors:             true,
    keepAlive:              true,
    checkTimeoutInterval:   30000,
    viewDistance:           "normal",
  };

  if (preConnectedSocket) {
    const sock = preConnectedSocket;
    sock.setNoDelay(true);
    sock.resume();
    botOptions["connect"] = (client) => {
      client.setSocket(sock);
      process.nextTick(() => sock.emit("connect"));
    };
  }

  const bot = mineflayer.createBot(botOptions);
  mcBot = bot;

  // Safety: if spawn never fires in 45s, reconnect
  const spawnTimeout = setTimeout(() => {
    if (mcBot !== bot || mcConnected) return;
    log("MC", "Spawn timeout (45s) — reconnecting...");
    destroyMcBot();
    scheduleReconnect(false);
  }, 45_000);

  bot.once("spawn", async () => {
    clearTimeout(spawnTimeout);
    if (mcBot !== bot) return;
    kickCount   = 0;
    mcConnected = true;
    log("MC", `Spawned as ${config.botUsername}${proxyLabel}`);

    // Run after-join command if set
    if (config.afterJoinCommand?.trim()) {
      await sleep(randInt(1200, 2500));
      if (mcBot === bot && mcConnected) {
        try {
          bot.chat(config.afterJoinCommand.trim());
          log("MC", `After-join cmd: ${config.afterJoinCommand}`);
        } catch (e) { log("MC", `After-join failed: ${e.message}`); }
      }
    }

    // Wait 30s then start moving — gives time for login plugins
    log("MC", "Waiting 30s for login plugins before moving...");
    await sleep(randInt(28000, 32000));
    if (mcBot !== bot || !mcConnected) return;
    log("MC", "Starting anti-AFK movement");
    scheduleBehavior(bot);
  });

  bot.on("death", () => {
    if (mcBot !== bot) return;
    log("MC", "Bot died — respawning...");
    setTimeout(() => {
      if (mcBot === bot && mcConnected) try { bot.respawn(); } catch {}
    }, randInt(800, 2000));
  });

  // ── Chat relay: MC → Discord ─────────────────────────────
  bot.on("chat", (username, message) => {
    if (mcBot !== bot || username === config.botUsername) return;
    const text = `${username}: ${message}`;
    log("MC→DC", text);
    sendToDiscord(text);
  });

  bot.on("error", (err) => {
    if (mcBot !== bot) return;
    clearTimeout(spawnTimeout);
    const isTransient = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE/.test(err.message);
    log(isTransient ? "WARN" : "ERR", `MC error: ${err.message}`);
    if (!mcConnected) { destroyMcBot(); scheduleReconnect(false); }
  });

  bot.once("kicked", (reason) => {
    clearTimeout(spawnTimeout);
    if (mcBot !== bot) return;
    mcConnected = false;

    let readable = typeof reason === "string" ? reason : JSON.stringify(reason) ?? "";
    try {
      const parsed = JSON.parse(readable);
      if (Array.isArray(parsed.extra))
        readable = parsed.extra.map(e => e.text ?? "").join("").trim();
      else
        readable = String(parsed.text || parsed.translate || readable).trim();
    } catch {}

    const fast = isServerRedirect(readable);
    if (!fast) kickCount++;
    log("WARN", `Kicked: ${readable}${fast ? " [fast reconnect]" : ""}`);
    destroyMcBot();
    scheduleReconnect(true, fast);
  });

  bot.once("end", (reason) => {
    clearTimeout(spawnTimeout);
    if (mcBot !== bot) return;
    mcConnected = false;
    log("WARN", `Disconnected: ${reason || "connection closed"}`);
    destroyMcBot();
    scheduleReconnect(false);
  });
}

// ─── Discord connection ───────────────────────────────────────
async function connectDiscord() {
  discordClient = new DiscordClient({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  discordClient.on("ready", () => {
    discordConnected = true;
    log("DC", `Logged in as ${discordClient.user.tag}`);
  });

  // ── Chat relay: Discord → MC ─────────────────────────────
  // Format: .:@username: message
  discordClient.on("messageCreate", (msg) => {
    if (msg.author.bot || msg.channelId !== config.discordChannelId) return;

    // ✅ Fixed format: .:@username: message
    const mcText = `.:@${msg.author.username}: ${msg.content}`;

    log("DC→MC", `${msg.author.username}: ${msg.content}`);

    if (mcBot && mcConnected) {
      try { mcBot.chat(mcText); }
      catch (e) { log("ERR", `Relay to MC failed: ${e.message}`); }
    } else {
      log("WARN", "MC not connected — message not relayed");
    }
  });

  discordClient.on("error", (err) => {
    discordConnected = false;
    log("ERR", `Discord error: ${err.message}`);
  });

  discordClient.on("shardDisconnect", () => {
    discordConnected = false;
    log("WARN", "Discord disconnected");
  });

  await discordClient.login(config.discordToken);
}

function sendToDiscord(text) {
  if (!discordClient || !discordConnected || !config) return;
  const ch = discordClient.channels.cache.get(config.discordChannelId);
  if (!ch) { log("WARN", "Discord channel not found — check channel ID"); return; }
  ch.send(text).catch(e => log("ERR", `Discord send failed: ${e.message}`));
}

// ─── Graceful shutdown ────────────────────────────────────────
async function shutdown() {
  if (stopping) return;
  stopping = true;
  running  = false;

  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  log("SYS", "Shutting down...");
  destroyMcBot();

  if (discordClient) {
    try { await discordClient.destroy(); } catch {}
    discordClient = null;
  }
  log("SYS", "Bye!");
  process.exit(0);
}

process.on("SIGINT",  shutdown);
process.on("SIGTERM", shutdown);

// ─── Startup prompts ──────────────────────────────────────────
async function promptConfig() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log("\n╔══════════════════════════════════════╗");
  console.log("║   Mine-Discord Bridge  —  Setup      ║");
  console.log("╚══════════════════════════════════════╝\n");

  const minecraftHost    = await ask(rl, "Minecraft server IP (host or host:port): ");
  const minecraftVersion = await ask(rl, "Minecraft version (e.g. 1.21.4) [default: 1.21.4]: ") || "1.21.4";
  const botUsername      = await ask(rl, "Bot username (cracked/offline name): ");

  rl.close();

  // Discord token — hide input
  const discordToken     = await askSecret("Discord bot token: ");

  const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });

  const discordChannelId = await ask(rl2, "Discord channel ID: ");
  const afterJoinCommand = await ask(rl2, "After-join command (e.g. /register pass pass) — leave blank to skip: ");

  // Optional SOCKS5 proxies
  console.log("\nSOCKS5 proxies are OPTIONAL.");
  console.log("Formats: host:port  |  user:pass@host:port  |  host:port:user:pass");
  console.log("Enter one per line. Press Enter twice when done (or just Enter to skip):\n");

  let proxies  = "";
  let line     = "";
  do {
    line = await ask(rl2, "");
    if (line) proxies += line + "\n";
  } while (line);

  rl2.close();

  return {
    minecraftHost,
    minecraftVersion,
    botUsername,
    discordToken,
    discordChannelId,
    afterJoinCommand: afterJoinCommand || "",
    proxies: proxies.trim() || null,
  };
}

// ─── Main ─────────────────────────────────────────────────────
async function main() {
  config = await promptConfig();

  // Parse proxy list
  if (config.proxies) {
    proxyList = config.proxies
      .split(/\r?\n/)
      .map(parseProxyLine)
      .filter(Boolean);
    if (proxyList.length > 0)
      log("SYS", `Loaded ${proxyList.length} proxy/proxies — will rotate on kick`);
    else
      log("WARN", "Proxy lines provided but none parsed — connecting directly");
  } else {
    log("SYS", "No proxies — connecting directly");
  }

  proxyIndex  = 0;
  running     = true;
  stopping    = false;
  reconnecting = false;
  kickCount   = 0;

  log("SYS", "Starting bridge...");

  try {
    await connectDiscord();
  } catch (err) {
    log("ERR", `Discord login failed: ${err.message}`);
    process.exit(1);
  }

  await sleep(randInt(800, 2000));
  if (!stopping) connectMinecraft();
}

main();
