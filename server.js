const { OAuth2Client } = require("google-auth-library");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const qrcode = require("qrcode-terminal");
const { Boom } = require("@hapi/boom");
const P = require("pino");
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


async function startWhatsApp() { return null; }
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


const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "618834279963-9ka9rt4jf3810vt2n678qoo5dnq4dj8n.apps.googleusercontent.com";
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

app.post("/api/auth/google", async (req, res) => {
  try {
    const credential = req.body && (req.body.credential || req.body.token || req.body.idToken);
    if (!credential) {
      return res.status(400).json({ ok: false, error: "Missing Google credential token." });
    }
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.email) {
      return res.status(401).json({ ok: false, error: "Invalid Google token payload." });
    }
    return res.json({
      ok: true,
      user: {
        id: payload.sub,
        email: payload.email,
        name: payload.name || payload.email.split("@")[0],
        picture: payload.picture || ""
      }
    });
  } catch (err) {
    console.error("Google sign-in error:", err && err.message ? err.message : err);
    return res.status(401).json({ ok: false, error: "Google token verification failed." });
  }
});

app.listen(PORT, () => {
  console.log(`DIGI.LIMITED server running at http://localhost:${PORT}`);
  startWhatsApp();
});
