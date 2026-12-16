const path = require("path");
const crypto = require("crypto");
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

function normalizePhoneDigits(phoneOrObj, maybeCountryCode) {
  if (phoneOrObj && typeof phoneOrObj === "object") {
    const cc = String(phoneOrObj.countryCode || "").replace(/\D/g, "");
    let local = String(phoneOrObj.localPhone || "").replace(/\D/g, "").slice(0, 11);
    if (cc && local) {
      if (local.startsWith("0")) local = local.slice(1);
      return cc + local;
    }
    return normalizePhoneDigits(phoneOrObj.phone || "", cc);
  }

  let digits = String(phoneOrObj || "").replace(/\D/g, "");
  const cc = String(maybeCountryCode || "").replace(/\D/g, "");
  if (cc && digits.startsWith("0")) {
    digits = cc + digits.slice(1);
  } else if (!cc && digits.startsWith("0") && digits.length === 11) {
    digits = "234" + digits.slice(1);
  }
  return digits;
}

let pairingRequested = false;

async function startWhatsApp() {
  if (process.env.WA_AUTH_BUNDLE && !require("fs").existsSync("./auth_digi_wa/creds.json")) {
    require("fs").mkdirSync("./auth_digi_wa", { recursive: true });
    const files = JSON.parse(Buffer.from(process.env.WA_AUTH_BUNDLE, "base64").toString("utf8"));
    for (const [name, content] of Object.entries(files)) {
      require("fs").writeFileSync("./auth_digi_wa/" + name, content, "utf8");
    }
  }
  const { state, saveCreds } = await useMultiFileAuthState("./auth_digi_wa");
  const { version } = await fetchLatestBaileysVersion();
  const pairingPhone = normalizePhoneDigits(process.env.WA_PAIRING_PHONE || "09033641117");

  const sock = makeWASocket({
    version,
    auth: state,
    logger: P({ level: "silent" }),
    browser: ["Ubuntu", "Chrome", "22.04.4"]
  });

  waSocket = sock;
  sock.ev.on("creds.update", saveCreds);

  if (pairingPhone && !state.creds.registered && !pairingRequested && typeof sock.requestPairingCode === "function") {
    pairingRequested = true;
    setTimeout(async () => {
      try {
        const pairCode = await sock.requestPairingCode(pairingPhone);
        console.log("\n==========================================");
        console.log("PAIRING CODE FOR +" + pairingPhone + ":", pairCode);
        console.log("==========================================\n");
      } catch (err) {
        pairingRequested = false;
        console.error("Pairing code error:", err && err.message ? err.message : err);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr && !pairingPhone) {
      console.log("Scan this WhatsApp QR code:");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      waReady = true;
      console.log("WhatsApp connected and ready to send 4-digit login codes.");
    } else if (connection === "close") {
      waReady = false;
      pairingRequested = false;
      const statusCode =
        lastDisconnect && lastDisconnect.error instanceof Boom
          ? lastDisconnect.error.output && lastDisconnect.error.output.statusCode
          : null;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log("WhatsApp connection closed. Reconnecting:", shouldReconnect);
      if (shouldReconnect) startWhatsApp();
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


const otpStore = new Map();
const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function issueOtp(digits) {
  const otp = String(crypto.randomInt(1000, 10000));
  otpStore.set(digits, {
    code: otp,
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0
  });
  return otp;
}

function verifyStoredOtp(digits, candidate) {
  const entry = otpStore.get(digits);
  if (!entry) {
    return { ok: false, error: "No active OTP found. Request a new code." };
  }
  if (Date.now() > entry.expiresAt) {
    otpStore.delete(digits);
    return { ok: false, error: "OTP has expired. Request a new code." };
  }
  if (entry.attempts >= MAX_OTP_ATTEMPTS) {
    otpStore.delete(digits);
    return { ok: false, error: "Too many invalid attempts. Request a new code." };
  }
  if (String(candidate || "").trim() !== entry.code) {
    entry.attempts += 1;
    return { ok: false, error: "Invalid OTP code." };
  }
  otpStore.delete(digits);
  return { ok: true };
}

app.post("/api/request-code", async (req, res) => {
  const body = req.body || {};
  const digits = normalizePhoneDigits(body);

  if (digits.length < 8) {
    return res.status(400).json({
      ok: false,
      error: "Provide a valid phone number with country code."
    });
  }

  const otpCode = issueOtp(digits);

  try {
    const channel = (await sendViaWhatsApp(digits, otpCode)) || "console-test";

    if (channel === "console-test") {
      console.log(`[DIGI.LIMITED OTP - WA Not Linked Yet] To: +${digits} | Code: ${otpCode}`);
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


app.post("/api/verify-code", (req, res) => {
  const body = req.body || {};
  const { code } = body;
  const digits = normalizePhoneDigits(body);
  const validCode = /^\d{4}$/.test(String(code || ""));

  if (digits.length < 8 || !validCode) {
    return res.status(400).json({
      ok: false,
      error: "Provide a valid phone number and 4-digit OTP code."
    });
  }

  const result = verifyStoredOtp(digits, code);
  if (!result.ok) {
    return res.status(400).json(result);
  }

  return res.json({
    ok: true,
    verified: true,
    phone: "+" + digits,
    message: "OTP verified successfully."
  });
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`DIGI.LIMITED server running at http://localhost:${PORT}`);
  startWhatsApp();
});
