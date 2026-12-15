const path = require("path");
const express = require("express");
const qrcode = require("qrcode-terminal");
const { Boom } = require("@hapi/boom");
const P = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(__dirname));

let waSocket = null;
let waReady = false;

function normalizePhoneDigits(phone) {
  return String(phone || "").replace(/\D/g, "");
}

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth_digi_wa");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: P({ level: "silent" })
  });

  waSocket = sock;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("Scan this WhatsApp QR code to link the DIGI.LIMITED sender account:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      waReady = true;
      console.log("WhatsApp connected and ready to send 4-digit login codes.");
    } else if (connection === "close") {
      waReady = false;
      const statusCode =
        lastDisconnect && lastDisconnect.error instanceof Boom
          ? lastDisconnect.error.output && lastDisconnect.error.output.statusCode
          : null;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log("WhatsApp connection closed. Reconnecting:", shouldReconnect);
      if (shouldReconnect) {
        startWhatsApp();
      }
    }
  });
}

async function sendViaWhatsApp(digits, code) {
  if (!waSocket || !waReady) {
    return null;
  }
  const jid = `${digits}@s.whatsapp.net`;
  const text = `DIGI.LIMITED Coding Challenge login code: ${code}\nDo not share this code.`;
  await waSocket.sendMessage(jid, { text });
  return "whatsapp-baileys";
}

app.post("/api/request-code", async (req, res) => {
  const { phone, code } = req.body || {};
  const digits = normalizePhoneDigits(phone);
  const validCode = /^\d{4}$/.test(String(code || ""));

  if (digits.length < 8 || !validCode) {
    return res.status(400).json({
      ok: false,
      error: "Provide a valid phone number with country code and a 4-digit code."
    });
  }

  try {
    const channel = (await sendViaWhatsApp(digits, String(code))) || "console-test";

    if (channel === "console-test") {
      console.log(`[DIGI.LIMITED OTP - WA Not Linked Yet] To: +${digits} | Code: ${code}`);
    }

    return res.json({
      ok: true,
      channel,
      message:
        channel === "whatsapp-baileys"
          ? `4-digit code sent to +${digits} on WhatsApp`
          : `WhatsApp not linked yet; code logged in terminal for +${digits}`
    });
  } catch (err) {
    console.error("Failed to send WhatsApp OTP:", err.message);
    return res.status(502).json({
      ok: false,
      error: "Could not send code over WhatsApp."
    });
  }
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`DIGI.LIMITED server running at http://localhost:${PORT}`);
  startWhatsApp();
});
