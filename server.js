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

// Temporary memory storage.
// Reconnect Facebook and recreate rules after a server restart.
const loginStates = new Map();
const connectedPages = new Map();
const automationRules = new Map();
const processedComments = new Map();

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
    "GET, POST, PATCH, DELETE, OPTIONS"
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

// HOME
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

// FACEBOOK LOGIN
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
        "Facebook login succeeded, but Pages could not be loaded."
      );
    }

    for (const page of pagesData.data || []) {
      if (!page.id || !page.access_token) continue;

      connectedPages.set(String(page.id), {
        id: String(page.id),
        name: page.name || "Facebook Page",
        accessToken: page.access_token
      });

      // Subscribe this Page to feed webhooks.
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

// CONNECTED PAGES
app.get("/api/pages", (req, res) => {
  const pages = Array.from(connectedPages.values()).map(page => ({
    id: page.id,
    name: page.name
  }));

  res.json({ ok: true, pages });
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
  automationRules.delete(pageId);

  res.json({
    ok: true,
    message: "Page disconnected"
  });
});

// GET AUTOMATION RULES
app.get("/api/automations", (req, res) => {
  const pageId = String(req.query.pageId || "");

  if (!pageId) {
    return res.status(400).json({
      ok: false,
      error: "Page ID is required"
    });
  }

  if (!connectedPages.has(pageId)) {
    return res.status(404).json({
      ok: false,
      error: "Facebook Page is not connected"
    });
  }

  res.json({
    ok: true,
    automations: automationRules.get(pageId) || []
  });
});

// CREATE AUTOMATION RULE
app.post("/api/automations", (req, res) => {
  const pageId = String(req.body.pageId || "");
  const keyword = String(req.body.keyword || "").trim();
  const message = String(req.body.message || "").trim();

  if (!pageId || !keyword || !message) {
    return res.status(400).json({
      ok: false,
      error: "Page, keyword and message are required"
    });
  }

  if (!connectedPages.has(pageId)) {
    return res.status(404).json({
      ok: false,
      error: "Connect this Facebook Page first"
    });
  }

  if (keyword.length > 100 || message.length > 2000) {
    return res.status(400).json({
      ok: false,
      error: "Keyword or message is too long"
    });
  }

  const rules = automationRules.get(pageId) || [];

  const rule = {
    id: crypto.randomUUID(),
    pageId,
    keyword,
    message,
    active: true,
    createdAt: new Date().toISOString()
  };

  rules.push(rule);
  automationRules.set(pageId, rules);

  res.json({
    ok: true,
    message: "Automation created",
    automation: rule
  });
});

// TURN RULE ON OR OFF
app.patch("/api/automations/:ruleId", (req, res) => {
  const pageId = String(req.body.pageId || "");
  const ruleId = String(req.params.ruleId);

  if (typeof req.body.active !== "boolean") {
    return res.status(400).json({
      ok: false,
      error: "Active must be true or false"
    });
  }

  const rules = automationRules.get(pageId) || [];
  const rule = rules.find(item => item.id === ruleId);

  if (!rule) {
    return res.status(404).json({
      ok: false,
      error: "Automation not found"
    });
  }

  rule.active = req.body.active;

  res.json({
    ok: true,
    message: "Automation updated",
    automation: rule
  });
});

// DELETE RULE
app.delete("/api/automations/:ruleId", (req, res) => {
  const pageId = String(req.query.pageId || "");
  const ruleId = String(req.params.ruleId);

  const rules = automationRules.get(pageId) || [];
  const updatedRules = rules.filter(item => item.id !== ruleId);

  if (updatedRules.length === rules.length) {
    return res.status(404).json({
      ok: false,
      error: "Automation not found"
    });
  }

  automationRules.set(pageId, updatedRules);

  res.json({
    ok: true,
    message: "Automation deleted"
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

// VERIFY META SIGNATURE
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

// SEND PRIVATE REPLY TO COMMENT
async function sendPrivateReply(pageId, commentId, message) {
  const page = connectedPages.get(String(pageId));

  if (!page || !page.accessToken) {
    console.log("No connected Page token:", pageId);
    return false;
  }

  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${commentId}/private_replies`;

  const body = new URLSearchParams({
    message,
    access_token: page.accessToken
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
    return false;
  }

  console.log("Private reply sent:", commentId);
  return true;
}

// PROCESS COMMENT AUTOMATIONS
async function processWebhook(data) {
  if (!data || data.object !== "page") return;

  for (const entry of data.entry || []) {
    const pageId = String(entry.id || "");

    for (const change of entry.changes || []) {
      const value = change.value || {};

      if (
        change.field !== "feed" ||
        value.item !== "comment" ||
        value.verb !== "add"
      ) {
        continue;
      }

      const commentId = String(value.comment_id || "");
      const commentText = String(value.message || "");

      if (!pageId || !commentId || !commentText) continue;

      console.log("New Facebook comment:", commentId);

      // Avoid replying twice to the same comment.
      if (processedComments.has(commentId)) {
        console.log("Comment already processed:", commentId);
        continue;
      }

      const rules = automationRules.get(pageId) || [];

      const normalizedComment = commentText.toLowerCase();

      const matchedRule = rules.find(rule =>
        rule.active &&
        normalizedComment.includes(rule.keyword.toLowerCase())
      );

      if (!matchedRule) {
        console.log("No active keyword rule matched.");
        continue;
      }

      // Mark before sending to prevent duplicate attempts.
      processedComments.set(commentId, Date.now());

      await sendPrivateReply(
        pageId,
        commentId,
        matchedRule.message
      );
    }
  }
}

// Clean old duplicate records every hour.
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  for (const [id, time] of processedComments.entries()) {
    if (time < cutoff) processedComments.delete(id);
  }
}, 60 * 60 * 1000);

// RECEIVE WEBHOOK EVENTS
app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) {
    console.log("Invalid webhook signature");
    return res.sendStatus(403);
  }

  // Acknowledge Meta before processing.
  res.sendStatus(200);

  setImmediate(() => {
    processWebhook(req.body).catch(error => {
      console.error("Webhook processing error:", error.message);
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
