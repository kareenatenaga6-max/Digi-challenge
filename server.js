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
