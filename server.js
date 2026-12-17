const fs = require("fs");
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
    const savedUser = {
        id: payload.sub,
        email: payload.email,
        name: payload.name || payload.email.split("@")[0],
        picture: payload.picture || ""
      };
      const memberRecord = upsertGmailMember(savedUser);
      return res.json({
        ok: true,
        user: {
          ...savedUser,
          points: memberRecord ? memberRecord.points : 0,
          track: memberRecord ? memberRecord.track : "Open Track"
        }
      });
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    console.error("Google sign-in error:", detail, "Expected aud:", GOOGLE_CLIENT_ID);
    return res.status(401).json({
      ok: false,
      error: "Verification failed: " + detail
    });
  }
});


const LEADERBOARD_FILE = path.join(__dirname, "data", "leaderboard.json");

function ensureLeaderboardStore() {
  const dir = path.dirname(LEADERBOARD_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(LEADERBOARD_FILE)) {
    fs.writeFileSync(LEADERBOARD_FILE, JSON.stringify({ users: [] }, null, 2), "utf8");
  }
}

function readLeaderboardUsers() {
  ensureLeaderboardStore();
  try {
    const raw = fs.readFileSync(LEADERBOARD_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.users) ? parsed.users : [];
  } catch (_) {
    return [];
  }
}

function writeLeaderboardUsers(users) {
  ensureLeaderboardStore();
  fs.writeFileSync(LEADERBOARD_FILE, JSON.stringify({ users }, null, 2), "utf8");
}

function upsertGmailMember(profile) {
  const users = readLeaderboardUsers();
  const emailKey = String(profile.email || "").trim().toLowerCase();
  if (!emailKey) return null;

  const idx = users.findIndex((u) => String(u.email || "").toLowerCase() === emailKey);
  const now = new Date().toISOString();

  if (idx >= 0) {
    users[idx] = {
      ...users[idx],
      id: profile.id || users[idx].id,
      email: profile.email,
      name: users[idx].customName || users[idx].name || profile.name || emailKey.split("@")[0],
      picture: profile.picture || users[idx].picture || "",
      points: typeof users[idx].points === "number" ? users[idx].points : 0,
      track: users[idx].track || "Open Track",
      lastSeenAt: now
    };
    writeLeaderboardUsers(users);
    return users[idx];
  }

  const newMember = {
    id: profile.id || emailKey,
    email: profile.email,
    name: profile.name || emailKey.split("@")[0],
    picture: profile.picture || "",
    points: 0,
    track: "Open Track",
    joinedAt: now,
    lastSeenAt: now
  };
  users.push(newMember);
  writeLeaderboardUsers(users);
  return newMember;
}


app.post("/api/profile/name", (req, res) => {
  try {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase();
    const rawName = String((req.body && req.body.name) || "").trim().replace(/\s+/g, " ");
    if (!email) {
      return res.status(400).json({ ok: false, error: "Account email is required." });
    }
    if (!rawName || rawName.length < 2 || rawName.length > 32) {
      return res.status(400).json({ ok: false, error: "Display name must be between 2 and 32 characters." });
    }

    const users = readLeaderboardUsers();
    const idx = users.findIndex((u) => String(u.email || "").trim().toLowerCase() === email);
    if (idx < 0) {
      return res.status(404).json({ ok: false, error: "Member not found. Sign in with Google first." });
    }

    users[idx] = {
      ...users[idx],
      name: rawName,
      customName: rawName,
      updatedAt: new Date().toISOString()
    };
    writeLeaderboardUsers(users);

    return res.json({
      ok: true,
      user: {
        id: users[idx].id,
        email: users[idx].email,
        name: users[idx].name,
        picture: users[idx].picture || "",
        points: typeof users[idx].points === "number" ? users[idx].points : 0,
        track: users[idx].track || "Open Track"
      }
    });
  } catch (err) {
    console.error("Update display name error:", err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: "Could not update display name." });
  }
});

app.get("/api/leaderboard", (_req, res) => {
  const users = readLeaderboardUsers()
    .slice()
    .sort((a, b) => (b.points || 0) - (a.points || 0) || String(a.name || "").localeCompare(String(b.name || "")))
    .map((u, i) => ({
      rank: i + 1,
      id: u.id,
      name: u.name,
      picture: u.picture || "",
      track: u.track || "Open Track",
      points: typeof u.points === "number" ? u.points : 0,
      joinedAt: u.joinedAt || u.lastSeenAt || null
    }));
  res.json({ ok: true, count: users.length, leaderboard: users });
});

app.get("/leaderboard", (_req, res) => {
  res.sendFile(path.join(__dirname, "leaderboard.html"));
});


app.get("/bug-hunt", (req, res) => {
  res.sendFile(path.join(__dirname, "bug-hunt.html"));
});


app.get("/bug-hunt-win", (req, res) => {
  res.sendFile(path.join(__dirname, "bug-hunt-win.html"));
});


app.post("/api/coins", (req, res) => {
  try {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase();
    const delta = Number((req.body && req.body.delta) || 0);
    if (!email || !Number.isFinite(delta)) {
      return res.status(400).json({ ok: false, error: "Invalid payload" });
    }
    const dbPath = path.join(__dirname, "data", "leaderboard.json");
    let raw = { users: [] };
    if (fs.existsSync(dbPath)) {
      raw = JSON.parse(fs.readFileSync(dbPath, "utf8") || "{}");
    }
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.users) ? raw.users : []);
    let target = list.find((u) => String(u.email || "").toLowerCase() === email);
    if (!target) {
      target = { email, name: email.split("@")[0], track: "Open Track", points: 0 };
      list.push(target);
    }
    const currentPts = Math.max(0, Number(target.points || 0));
    const nextPts = Math.max(0, currentPts + Math.round(delta));
    target.points = nextPts;
    if (Array.isArray(raw)) {
      fs.writeFileSync(dbPath, JSON.stringify(list, null, 2), "utf8");
    } else {
      raw.users = list;
      fs.writeFileSync(dbPath, JSON.stringify(raw, null, 2), "utf8");
    }
    return res.json({ ok: true, points: nextPts, appliedDelta: nextPts - currentPts });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Failed to sync coins" });
  }
});


app.get("/output-oracle", (req, res) => {
  res.sendFile(path.join(__dirname, "output-oracle.html"));
});


app.get("/blitz", (req, res) => {
  res.sendFile(path.join(__dirname, "blitz.html"));
});


app.get("/payload-breaker", (req, res) => {
  res.sendFile(path.join(__dirname, "payload-breaker.html"));
});


app.get("/mini-build", (req, res) => {
  res.sendFile(path.join(__dirname, "mini-build.html"));
});



app.get("/system-blackout", (req, res) => {
  res.sendFile(path.join(__dirname, "system-blackout.html"));
});

app.listen(PORT, () => {
  console.log(`DIGI.LIMITED server running at http://localhost:${PORT}`);
});
