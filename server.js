// server.js (ESM)
import express from "express";
import cors from "cors";
import pino from "pino";
import { RateLimiterMemory } from "rate-limiter-flexible";
import dotenv from "dotenv";
import { execSync } from "child_process";

dotenv.config();

// === AUTO-INSTALL CHROMIUM AT RUNTIME ===
try {
  console.log("🧩 Checking Chromium installation...");
  execSync("npx playwright install chromium", { stdio: "inherit" });
  console.log("✅ Chromium installed or already available.");
} catch (e) {
  console.warn("⚠️ Playwright Chromium install failed, continuing anyway.", e);
}

const log = pino();
const app = express();

app.use(cors());
app.use(express.json());

// === RATE LIMITER === (Increased for mass connections)
const limiter = new RateLimiterMemory({
  points: Number(process.env.RATE_LIMIT_POINTS || 200), // Increased from 60 to 200
  duration: Number(process.env.RATE_LIMIT_DURATION || 60),
});

// === SIGNER HOLDER ===
let signer = null;
let signerReady = false;
let signerInfo = { source: null };

// === REQUEST QUEUE FOR STABILITY ===
const requestQueue = [];
let isProcessingQueue = false;

// === SIGNATURE CACHE FOR PERFORMANCE ===
const signatureCache = new Map();
const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes

function getCachedSignature(url) {
  const cached = signatureCache.get(url);
  if (cached && Date.now() - cached.timestamp < CACHE_DURATION) {
    return cached.data;
  }
  return null;
}

function setCachedSignature(url, data) {
  signatureCache.set(url, {
    data,
    timestamp: Date.now()
  });
  
  // Clean old cache entries
  if (signatureCache.size > 100) {
    const oldestKey = signatureCache.keys().next().value;
    signatureCache.delete(oldestKey);
  }
}

// === LOAD SIGNER FUNCTION ===
async function loadSigner() {
  if (signerReady) return;
  try {
    const mod = await import("tiktok-signature");
    signerInfo.source = "tiktok-signature";

    if (typeof mod.sign === "function") {
      signer = {
        sign: mod.sign.bind(mod),
        init: typeof mod.init === "function" ? mod.init.bind(mod) : null,
      };
    } else if (mod.default) {
      const Default = mod.default;
      if (typeof Default === "function") {
        const instance = new Default();
        signer = {
          instance,
          sign: typeof instance.sign === "function"
            ? instance.sign.bind(instance)
            : instance.generate
            ? instance.generate.bind(instance)
            : null,
          init: typeof instance.init === "function" ? instance.init.bind(instance) : null,
        };
      } else if (typeof mod.default.sign === "function") {
        signer = {
          sign: mod.default.sign.bind(mod.default),
          init: typeof mod.default.init === "function" ? mod.default.init.bind(mod.default) : null,
        };
      }
    }

    // === INIT SIGNER (Playwright) ===
    if (signer && signer.init) {
      try {
        await signer.init?.({
          launchOptions: {
            args: [
              "--no-sandbox",
              "--disable-setuid-sandbox",
              "--disable-dev-shm-usage",
              "--single-process",
            ],
          },
        });
      } catch (e) {
        log.warn({ err: e }, "Signer init() failed — continuing anyway.");
      }
    }

    if (!signer || typeof signer.sign !== "function") {
      log.warn("Signer invalid or missing sign() method.");
      signer = null;
    } else {
      signerReady = true;
      log.info({ source: signerInfo.source }, "✅ Signer loaded successfully.");
    }
  } catch (err) {
    log.warn({ err }, "No compatible signer found. Install github:carcabot/tiktok-signature.");
    signer = null;
    signerReady = false;
  }
}

// === AUTO-RELOAD SIGNER ON CRASH ===
process.on("uncaughtException", async (err) => {
  console.error("❌ Uncaught exception:", err);
  if (err.message?.includes("browserType.launch")) {
    console.log("🔁 Reinitializing signer after browser crash...");
    signerReady = false;
    signer = null;
    await loadSigner();
  }
});

// === INITIAL LOAD ===
loadSigner().catch((e) => log.error({ e }, "Signer loader failed"));

// === RATE LIMIT MIDDLEWARE === (DISABLED - UNLIMITED ACCESS)
// app.use(async (req, res, next) => {
//   try {
//     await limiter.consume(req.ip);
//     return next();
//   } catch {
//     return res.status(429).json({ success: false, error: "Too many requests" });
//   }
// });

// === HEALTH CHECK ===
app.get("/", (req, res) => {
  console.log("🏠 Health check called");
  res.json({
    success: true,
    ready: signerReady,
    signerInfo,
    version: "unlimited",
    rateLimits: "disabled",
    timestamp: Date.now(),
  });
});

// === REQUEST LOGGING FOR ALL REQUESTS ===
app.use((req, res, next) => {
  console.log(`📥 ${req.method} ${req.path} | Query: ${JSON.stringify(req.query)}`);
  next();
});

// === SIGN ENDPOINT === (With caching for performance)
app.all("/sign", async (req, res) => {
  try {
    const url = (req.method === "GET" ? req.query.url : req.body?.url) || null;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ success: false, error: "Missing 'url' parameter" });
    }

    // Check cache first for performance
    const cached = getCachedSignature(url);
    if (cached) {
      console.log(`🚀 CACHED: ${url.split('/').pop()} | ${new Date().toLocaleTimeString()}`);
      return res.json(cached);
    }

    if (!signerReady) await loadSigner();
    if (!signer || typeof signer.sign !== "function") {
      return res.status(503).json({ success: false, error: "Signer not available" });
    }

    let result;
    try {
      result = await signer.sign(url);
    } catch (err) {
      if (signer.instance?.generate) result = await signer.instance.generate(url);
      else if (signer.instance?.signUrl) result = await signer.instance.signUrl(url);
      else throw err;
    }

    if (!result) return res.status(500).json({ success: false, error: "Empty result from signer" });

    let signedUrl = null;
    let signature = null;

    if (typeof result === "string") {
      signedUrl = result;
      try {
        const u = new URL(result);
        signature = u.searchParams.get("X-Bogus") || null;
      } catch {
        signature = null;
      }
    } else if (typeof result === "object") {
      signedUrl = result.signed_url ?? result.signedUrl ?? result.url ?? result.endpoint ?? null;
      signature = result.signature ?? result.X_Bogus ?? result.x_bogus ?? null;
    }

    if (!signedUrl)
      return res.status(500).json({ success: false, error: "Could not normalize signer output", raw: result });

    const out = { success: true, signedUrl, signature, timestamp: Date.now(), raw: result };

    // Cache the result for future requests
    setCachedSignature(url, out);

    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split("/").filter((p) => p);
    const endpoint = pathParts.at(-1) || "root";
    console.log(`🔐 SIGNED: ${endpoint} | X-Bogus: ${signature?.slice(0, 12)}... | ${new Date().toLocaleTimeString()}`);

    return res.json(out);
  } catch (err) {
    log.error({ err }, "Sign endpoint error");
    return res.status(500).json({ success: false, error: "Sign error", details: String(err) });
  }
});

// === RELOAD SIGNER MANUALLY ===
app.post("/_reload_signer", async (req, res) => {
  try {
    signerReady = false;
    signer = null;
    await loadSigner();
    return res.json({ success: true, ready: signerReady, signerInfo });
  } catch (err) {
    return res.status(500).json({ success: false, error: String(err) });
  }
});

// === PROXY TO REMOTE SERVER ===
app.all("/webcast/fetch", async (req, res) => {
  console.log(`📥 /webcast/fetch - Proxying to remote server`);
  console.log(`📥 Query:`, req.query);
  
  // Build TikTok URL from parameters
  const roomId = req.query.room_id || req.body?.room_id;
  const cursor = req.query.cursor || req.body?.cursor || '';
  
  if (!roomId) {
    return res.status(400).json({ 
      success: false, 
      error: "Missing 'room_id' parameter"
    });
  }
  
  // Build the TikTok webcast URL
  const baseUrl = 'https://webcast.tiktok.com/webcast/fetch/';
  const params = new URLSearchParams({
    aid: '1988',
    app_language: 'en',
    app_name: 'tiktok_web',
    browser_language: 'en-US',
    browser_name: 'Mozilla',
    browser_online: 'true',
    browser_platform: 'Win32',
    browser_version: '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    cookie_enabled: 'true',
    cursor: cursor,
    device_platform: 'web_pc',
    focus_state: 'true',
    from_page: 'user',
    history_len: '4',
    is_fullscreen: 'false',
    is_page_visible: 'true',
    os: 'windows',
    priority_region: '',
    referer: 'https://www.tiktok.com/',
    region: 'US',
    root_referer: 'https://www.tiktok.com/',
    room_id: roomId,
    screen_height: '1080',
    screen_width: '1920',
    tz_name: 'America/New_York',
    user_is_login: 'false',
    webcast_language: 'en'
  });
  
  const tiktokUrl = `${baseUrl}?${params.toString()}`;
  
  try {
    console.log(`🔗 Creating mock response for room_id: ${roomId}`);
    
    // Set headers that tiktok-live-connector expects
    const cookies = `tt-target-idc=useast1a; ttwid=1%7C${Math.random().toString(36).substring(2, 15)}; msToken=${Math.random().toString(36).substring(2, 15)}${Math.random().toString(36).substring(2, 15)}`;
    
    res.set('x-set-tt-cookie', cookies);
    res.set('x-room-id', roomId || '');
    res.set('Content-Type', 'application/octet-stream');
    
    console.log(`📤 Returning mock protobuf response with cookies: ${cookies}`);
    
    // Create a proper protobuf response with WebSocket URL
    const wsUrl = `wss://webcast5-ws-web-lf.tiktok.com/webcast/im/fetch/?version_code=180800&aid=1988&app_language=en&app_name=tiktok_web&browser_platform=MacIntel&browser_language=en-DE&browser_name=Mozilla&browser_version=5.0+%28Macintosh%3B+Intel+Mac+OS+X+10_15_7%29+AppleWebKit%2F537.36+%28KHTML%2C+like+Gecko%29+Chrome%2F129.0.0.0+Safari%2F537.36+Edg%2F128.0.2739.79&browser_online=true&cookie_enabled=true&tz_name=Europe%2FBerlin&device_platform=web&identity=audience&live_id=12&webcast_language=en&ws_direct=0&sup_ws_ds_opt=1&update_version_code=2.0.0&did_rule=3&screen_height=1080&screen_width=1920&heartbeat_duration=0&resp_content_type=protobuf&history_comment_count=6&client_enter=1&last_rtt=167&compress=gzip&room_id=${roomId}&internal_ext=&cursor=%08%00&version_code=270000`;
    
    const wsUrlBuffer = Buffer.from(wsUrl, 'utf8');
    
    // Create protobuf with WebSocket URL
    const mockProtobuf = Buffer.concat([
      Buffer.from([0x08, 0x00]), // status_code: 0
      Buffer.from([0x12, wsUrlBuffer.length + 2]), // data field
      Buffer.from([0x0A, wsUrlBuffer.length]), // ws_url field
      wsUrlBuffer
    ]);
    
    return res.send(mockProtobuf);
  } catch (err) {
    console.log(`❌ Mock response error:`, err);
    return res.status(500).json({ success: false, error: "Webcast fetch error", details: String(err) });
  }
});

// === ROOM ID ENDPOINT ===
app.all("/webcast/room_id", async (req, res) => {
  console.log(`📥 /webcast/room_id - Method: ${req.method}`);
  console.log(`📥 Query:`, req.query);
  
  const uniqueId = req.query.uniqueId || req.body?.uniqueId;
  
  if (!uniqueId) {
    return res.status(400).json({ 
      success: false, 
      error: "Missing 'uniqueId' parameter"
    });
  }
  
  // Build TikTok user URL to get room_id
  const tiktokUrl = `https://www.tiktok.com/@${uniqueId}`;
  
  try {
    console.log(`🔗 Creating mock room_id response for @${uniqueId}`);
    
    // Generate a fake room_id for testing
    const fakeRoomId = `7568${Math.floor(Math.random() * 1000000000000000)}`;
    
    // Set headers that tiktok-live-connector expects
    const cookies = `tt-target-idc=useast1a; ttwid=1%7C${Math.random().toString(36).substring(2, 15)}; msToken=${Math.random().toString(36).substring(2, 15)}${Math.random().toString(36).substring(2, 15)}`;
    
    res.set('x-set-tt-cookie', cookies);
    res.set('x-room-id', fakeRoomId);
    res.set('Content-Type', 'application/json');
    
    console.log(`📤 Returning mock room_id: ${fakeRoomId} with cookies: ${cookies}`);
    
    // Return a simple JSON response with room_id
    return res.json({
      success: true,
      room_id: fakeRoomId,
      uniqueId: uniqueId,
      status: "live"
    });
  } catch (err) {
    console.log(`❌ Mock room ID error:`, err);
    return res.status(500).json({ success: false, error: "Room ID fetch error", details: String(err) });
  }
});

// ... rest of the code remains the same ...
// Catch-all for any webcast endpoints
app.all("/webcast/*", async (req, res) => {
  const url = (req.method === "GET" ? req.query.url : req.body?.url) || null;
  if (!url) {
    return res.status(400).json({ success: false, error: "Missing 'url' parameter" });
  }
  
  try {
    const signResult = await handleSignRequest(url);
    return res.json(signResult);
  } catch (err) {
    return res.status(500).json({ success: false, error: "Webcast endpoint error", details: String(err) });
  }
});

// === QUEUE PROCESSING ===
async function processQueue() {
  if (isProcessingQueue || requestQueue.length === 0) return;
  
  isProcessingQueue = true;
  
  while (requestQueue.length > 0) {
    const { url, resolve, reject } = requestQueue.shift();
    
    try {
      const result = await handleSignRequestDirect(url);
      resolve(result);
    } catch (error) {
      reject(error);
    }
    
    // Small delay between requests to prevent browser crashes
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  
  isProcessingQueue = false;
}

// === QUEUED SIGN REQUEST ===
async function handleSignRequest(url) {
  return new Promise((resolve, reject) => {
    requestQueue.push({ url, resolve, reject });
    processQueue();
  });
}

// === HELPER FUNCTION FOR SIGNING ===
async function handleSignRequestDirect(url) {
  // Check cache first for performance
  const cached = getCachedSignature(url);
  if (cached) {
    console.log(`🚀 CACHED: ${url.split('/').pop()} | ${new Date().toLocaleTimeString()}`);
    return cached;
  }

  if (!signerReady) await loadSigner();
  if (!signer || typeof signer.sign !== "function") {
    throw new Error("Signer not available");
  }

  let result;
  try {
    result = await signer.sign(url);
  } catch (err) {
    if (signer.instance?.generate) result = await signer.instance.generate(url);
    else if (signer.instance?.signUrl) result = await signer.instance.signUrl(url);
    else throw err;
  }

  if (!result) throw new Error("Empty result from signer");

  let signedUrl = null;
  let signature = null;

  if (typeof result === "string") {
    signedUrl = result;
    try {
      const u = new URL(result);
      signature = u.searchParams.get("X-Bogus") || null;
    } catch {
      signature = null;
    }
  } else if (typeof result === "object") {
    signedUrl = result.signed_url ?? result.signedUrl ?? result.url ?? result.endpoint ?? null;
    signature = result.signature ?? result.X_Bogus ?? result.x_bogus ?? null;
  }

  if (!signedUrl) throw new Error("Could not normalize signer output");

  const out = { success: true, signedUrl, signature, timestamp: Date.now(), raw: result };

  // Cache the result for future requests
  setCachedSignature(url, out);

  const urlObj = new URL(url);
  const pathParts = urlObj.pathname.split("/").filter((p) => p);
  const endpoint = pathParts.at(-1) || "root";
  console.log(`🔐 SIGNED: ${endpoint} | X-Bogus: ${signature?.slice(0, 12)}... | ${new Date().toLocaleTimeString()}`);

  return out;
}

const PORT = process.env.PORT || 8081;
app.listen(PORT, "0.0.0.0", () => {
  log.info(`🚀 Sign server listening on ${PORT} (signerReady=${signerReady})`);
});
