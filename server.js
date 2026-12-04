
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v27.0";

const FRONTEND_URL = "https://facebook-commenni.onrender.com/";

const REDIRECT_URI =
  process.env.FACEBOOK_REDIRECT_URI ||
  "https://facebook-commenni.onrender.com/auth/facebook/callback";

// Temporary storage
const loginStates = new Map();
const connectedPages = new Map();

// JSON parser with raw body for Meta signature verification
app.use(express.json({
  limit: "5mb",
  verify: (req, res, buf) => {
    req.rawBody = Buffer.from(buf);
  }
}));

// CORS
app.use((req, res, next) => {
  const allowedOrigins = [
    "https://odoc6944-crypto.github.io",
    "https://facebook-commenni.onrender.com"
  ];

  const origin = req.headers.origin;

  if (!origin || allowedOrigins.includes(origin)) {
    res.setHeader(
      "Access-Control-Allow-Origin",
      origin || allowedOrigins[1]
    );
  }

  res.setHeader("Vary", "Origin");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// HOME - DISPLAY WEBSITE DASHBOARD
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// HEALTH CHECK
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    status: "online",
    app: "Commenn Messenger",
    server: "running"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    status: "online",
    app: "Commenn Messenger",
    server: "running"
  });
});

// START FACEBOOK LOGIN
app.get("/auth/facebook", (req, res) => {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;

  if (!appId || !appSecret) {
    return res.status(500).send(
      "Facebook login is not configured. Check Render environment variables."
    );
  }

  const state = crypto.randomBytes(24).toString("hex");
  loginStates.set(state, Date.now());

  // Corrected permissions: removed pages_manage_engagement
  const permissions = [
    "public_profile",
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_metadata",
    "pages_messaging"
  ].join(",");

  const loginUrl = new URL(
    `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`
  );

  loginUrl.searchParams.set("client_id", appId);
  loginUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  loginUrl.searchParams.set("state", state);
  loginUrl.searchParams.set("scope", permissions);
  loginUrl.searchParams.set("response_type", "code");

  res.redirect(loginUrl.toString());
});

// FACEBOOK LOGIN CALLBACK
app.get("/auth/facebook/callback", async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.redirect(
      FRONTEND_URL + "?facebook_error=" +
      encodeURIComponent(String(error))
    );
  }

  if (!code || !state || !loginStates.has(state)) {
    return res.status(400).send(
      "Login failed. Return to Commenn Messenger and try again."
    );
  }

  const stateTime = loginStates.get(state);
  loginStates.delete(state);

  if (Date.now() - stateTime > 10 * 60 * 1000) {
    return res.status(400).send("Login expired. Please try again.");
  }

  try {
    const tokenUrl = new URL(
      `https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`
    );

    tokenUrl.searchParams.set("client_id", process.env.META_APP_ID);
    tokenUrl.searchParams.set("client_secret", process.env.META_APP_SECRET);
    tokenUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    tokenUrl.searchParams.set("code", code);

    const tokenResponse = await fetch(tokenUrl);
    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error("Token exchange failed:", tokenData);
      return res.status(400).send(
        "Facebook authorization failed. Check your Meta settings."
      );
    }

    // GET FACEBOOK PAGES
    const pagesUrl = new URL(
      `https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`
    );

    pagesUrl.searchParams.set(
      "fields",
      "id,name,access_token,tasks"
    );

    pagesUrl.searchParams.set(
      "access_token",
      tokenData.access_token
    );

    const pagesResponse = await fetch(pagesUrl);
    const pagesData = await pagesResponse.json();

    if (!pagesResponse.ok) {
      console.error("Page list error:", pagesData);
      return res.status(400).send(
        "Facebook login succeeded, but Pages could not be loaded. Check your permissions."
      );
    }

    // SAVE CONNECTED PAGES
    for (const page of pagesData.data || []) {
      if (!page.id || !page.access_token) continue;

      connectedPages.set(String(page.id), {
        id: String(page.id),
        name: page.name || "Facebook Page",
        accessToken: page.access_token
      });

      // SUBSCRIBE PAGE TO WEBHOOK
      const subscribeUrl =
        `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/subscribed_apps`;

      const subscribeBody = new URLSearchParams({
        subscribed_fields: "feed",
        access_token: page.access_token
      });

      const subscribeResponse = await fetch(subscribeUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: subscribeBody
      });

      const subscribeResult = await subscribeResponse.json();

      if (!subscribeResponse.ok) {
        console.error("Webhook subscription error:", subscribeResult);
      } else {
        console.log("Page webhook subscribed:", page.name);
      }
    }

    console.log(
      "Facebook Pages found:",
      pagesData.data?.length || 0
    );

    res.redirect(FRONTEND_URL + "?facebook_connected=1");

  } catch (error) {
    console.error("Facebook callback error:", error.message);
    res.status(500).send(
      "Facebook connection failed. Please try again."
    );
  }
});

// GET CONNECTED PAGES
app.get("/api/pages", (req, res) => {
  const pages = Array.from(connectedPages.values()).map(page => ({
    id: page.id,
    name: page.name
  }));

  res.json({
    ok: true,
    pages
  });
});

// DISCONNECT PAGE
app.post("/api/pages/:pageId/disconnect", (req, res) => {
  const pageId = String(req.params.pageId);

  if (!connectedPages.has(pageId)) {
    return res.status(404).json({
      ok: false,
      error: "Page not found"
    });
  }

  connectedPages.delete(pageId);

  res.json({
    ok: true,
    message: "Page disconnected"
  });
});

// META WEBHOOK VERIFICATION
app.get("/webhook", (req, res) => {
  const verifyToken = process.env.VERIFY_TOKEN;

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    verifyToken &&
    token === verifyToken
  ) {
    console.log("Meta webhook verified");
    return res.status(200).send(challenge);
  }

  res.sendStatus(403);
});

// VERIFY META WEBHOOK SIGNATURE
function verifySignature(req) {
  const appSecret = process.env.META_APP_SECRET;
  const signature = req.headers["x-hub-signature-256"];

  if (!appSecret || !signature || !req.rawBody) {
    return false;
  }

  const expected =
    "sha256=" +
    crypto
      .createHmac("sha256", appSecret)
      .update(req.rawBody)
      .digest("hex");

  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

// SEND PRIVATE COMMENT REPLY
async function sendPrivateReply(pageId, commentId, message) {
  const page = connectedPages.get(String(pageId));

  const token =
    page?.accessToken ||
    process.env.PAGE_ACCESS_TOKEN;

  if (!token) {
    console.log("No Page access token available:", pageId);
    return;
  }

  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${commentId}/private_replies`;

  const body = new URLSearchParams({
    message,
    access_token: token
  });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const result = await response.json();

  if (!response.ok) {
    console.error("Private reply failed:", result);
    return;
  }

  console.log("Private reply sent:", commentId);
}

// PROCESS FACEBOOK EVENTS
async function processWebhook(data) {
  if (!data || data.object !== "page") return;

  for (const entry of data.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};

      if (
        change.field === "feed" &&
        value.item === "comment" &&
        value.verb === "add"
      ) {
        const commentId = value.comment_id;
        const pageId = entry.id;

        if (!commentId || !pageId) continue;

        console.log("New Facebook comment:", commentId);

        if (process.env.AUTO_REPLY_ENABLED !== "true") {
          console.log("Automatic replies are disabled.");
          continue;
        }

        const message =
          process.env.AUTO_REPLY_MESSAGE ||
          "Hello! Thank you for commenting. How can we help you?";

        await sendPrivateReply(pageId, commentId, message);
      }
    }
  }
}

// RECEIVE WEBHOOK EVENTS
app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) {
    console.log("Invalid webhook signature");
    return res.sendStatus(403);
  }

  res.sendStatus(200);

  setImmediate(() => {
    processWebhook(req.body).catch(error => {
      console.error("Webhook error:", error.message);
    });
  });
});

// ERROR HANDLER
app.use((err, req, res, next) => {
  console.error("Server error:", err.message);

  if (res.headersSent) return next(err);

  res.status(500).json({
    ok: false,
    error: "Internal server error"
  });
});

// START SERVER
app.listen(PORT, () => {
  console.log(
    `Commenn Messenger running on port ${PORT}`
  );
});
