const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const rateLimit = require("express-rate-limit");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const app = express();
app.disable("x-powered-by");
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const pairLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Requests වැඩියි. විනාඩි 15කින් නැවත උත්සාහ කරන්න." }
});

const sessions = new Map();
const userReplies = new Map();
const lastReplied = new Map();

function sanitizeId(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9_]/g, "");
}

function canReply(userId, jid) {
  const key = `${userId}:${jid}`;
  const now = Date.now();
  const prev = lastReplied.get(key) || 0;
  if (now - prev < 15000) return false;
  lastReplied.set(key, now);
  return true;
}

async function startSession(userId, phoneNumber, onCode) {
  const safeId = sanitizeId(userId);
  const sessionDir = path.join(__dirname, "sessions", safeId);
  fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state,
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "20.0.04"]
  });

  sessions.set(safeId, { sock, status: "connecting", phoneNumber });
  sock.ev.on("creds.update", saveCreds);

  if (!sock.authState.creds.registered && phoneNumber && onCode) {
    setTimeout(async () => {
      try {
        const cleanNum = phoneNumber.replace(/\D/g, "");
        const code = await sock.requestPairingCode(cleanNum);
        onCode(code);
      } catch (err) {
        onCode(null, err.message);
      }
    }, 2500);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    const current = sessions.get(safeId) || {};
    if (connection === "open") {
      sessions.set(safeId, { ...current, status: "connected" });
    } else if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      sessions.set(safeId, { ...current, status: "disconnected" });
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        sessions.delete(safeId);
      } else {
        startSession(safeId, phoneNumber);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    const msg = messages[0];
    if (!msg?.message || msg.key.fromMe) return;

    const from = msg.key.remoteJid;
    if (!from || from.endsWith("@g.us")) return;
    if (!canReply(safeId, from)) return;

    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ""
    ).trim().toLowerCase();

    if (!text) return;

    const customMsg =
      userReplies.get(safeId) ||
      "ආයුබෝවන්! 🤖 මම ස්වයංක්‍රීය පිළිතුරු සපයන bot කෙනෙක්. 'menu' කියා එවන්න.";

    let reply = customMsg;
    if (text === "menu") {
      reply = "📋 *Auto Menu*\n• hi - සුබ පැතුම්\n• info - සේවා විස්තර";
    } else if (text === "hi" || text === "hello") {
      reply = "Hi! කොහොමද? ඔබට අවශ්‍ය දේ කෙටියෙන් එවන්න.";
    }

    await sock.sendMessage(from, { text: reply });
  });
}

app.post("/api/pair", pairLimiter, async (req, res) => {
  const { phone, replyMessage, acceptedTerms } = req.body || {};
  if (!acceptedTerms) {
    return res.status(400).json({ error: "Privacy Policy සහ Terms වලට එකඟ විය යුතුයි." });
  }

  const cleanPhone = String(phone || "").replace(/\D/g, "");
  if (cleanPhone.length < 9 || cleanPhone.length > 15) {
    return res.status(400).json({ error: "Country code එක්ක නිවැරදි number එකක් දාන්න (උදා: 947XXXXXXXX)." });
  }

  const userId = `u_${cleanPhone}`;
  if (replyMessage && typeof replyMessage === "string") {
    userReplies.set(userId, replyMessage.slice(0, 400));
  }

  let responded = false;
  startSession(userId, cleanPhone, (code, err) => {
    if (responded) return;
    responded = true;
    if (!code) {
      return res.status(500).json({ error: err || "Pairing code ගන්න බැරි වුණා." });
    }
    res.json({ userId, code, status: "pairing_ready" });
  });
});

app.get("/api/status/:userId", (req, res) => {
  const safeId = sanitizeId(req.params.userId);
  const s = sessions.get(safeId);
  res.json({ status: s ? s.status : "unknown" });
});

app.post("/api/logout", async (req, res) => {
  const safeId = sanitizeId(req.body?.userId);
  if (!safeId) return res.status(400).json({ error: "Invalid userId" });

  const s = sessions.get(safeId);
  try {
    if (s?.sock) await s.sock.logout();
  } catch (_) {}

  sessions.delete(safeId);
  userReplies.delete(safeId);
  const sessionDir = path.join(__dirname, "sessions", safeId);
  fs.rmSync(sessionDir, { recursive: true, force: true });

  res.json({ ok: true, message: "Session එක සම්පූර්ණයෙන්ම ඉවත් කළා." });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot server running on port ${PORT}`));
