require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v27.0";

const FRONTEND_URL = "https://facebook-commenni.onrender.com/";
const REDIRECT_URI =
  process.env.FACEBOOK_REDIRECT_URI ||
  "https://facebook-commenni.onrender.com/auth/facebook/callback";

const PAGE_ID = process.env.FACEBOOK_PAGE_ID || "180190598503910";
const PAGE_NAME = process.env.FACEBOOK_PAGE_NAME || "Ameerah ummi";

// Required environment variables
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing in Render.");
  process.exit(1);
}

if (!process.env.META_APP_ID) {
  console.error("META_APP_ID is missing in Render.");
}

if (!process.env.META_APP_SECRET) {
  console.error("META_APP_SECRET is missing in Render.");
}

if (!process.env.VERIFY_TOKEN) {
  console.error("VERIFY_TOKEN is missing in Render.");
}

// PostgreSQL connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on("error", error => {
  console.error("Unexpected PostgreSQL error:", error.message);
});

// Temporary sessions and Page storage
const loginStates = new Map();
const connectedPages = new Map();
const processedComments = new Set();
const processingComments = new Set();
const processedMessages = new Set();

// PAGE_ACCESS_TOKEN is a fallback. A Page token saved through the latest
// Facebook OAuth connection takes precedence after reconnecting the Page.
if (process.env.PAGE_ACCESS_TOKEN) {
  console.log("Fallback Facebook Page token is configured.");
} else {
  console.error("PAGE_ACCESS_TOKEN fallback is missing in Render.");
}

// Initialize database
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS automation_rules (
      id UUID PRIMARY KEY,
      page_id TEXT NOT NULL,
      keyword VARCHAR(100) NOT NULL,
      message VARCHAR(2000) NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS automation_rules_page_id_idx
    ON automation_rules(page_id)
  `);

  // Keep OAuth-connected Page tokens across Render restarts.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS connected_pages (
      page_id TEXT PRIMARY KEY,
      page_name TEXT NOT NULL,
      access_token TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const savedPages = await pool.query(
    "SELECT page_id, page_name, access_token FROM connected_pages"
  );
  for (const row of savedPages.rows) {
    // The latest OAuth-saved Page token takes precedence over the environment fallback.
    connectedPages.set(String(row.page_id), {
      id: String(row.page_id),
      name: row.page_name,
      accessToken: row.access_token
    });
  }

  // Use the Render environment token only when no OAuth-saved token exists.
  if (!connectedPages.has(String(PAGE_ID)) && process.env.PAGE_ACCESS_TOKEN) {
    connectedPages.set(String(PAGE_ID), {
      id: String(PAGE_ID),
      name: PAGE_NAME,
      accessToken: process.env.PAGE_ACCESS_TOKEN
    });
    console.log("Fallback Facebook Page token loaded:", PAGE_NAME);
  } else if (connectedPages.has(String(PAGE_ID))) {
    console.log("OAuth-saved Facebook Page token loaded:", PAGE_NAME);
  }

  console.log("PostgreSQL connected. Automation and Page storage are ready.");
}

// JSON parser with raw body capture for Meta signatures
app.use(express.json({
  limit: "5mb",
  verify: (req, res, buf) => {
    req.rawBody = Buffer.from(buf);
  }
}));

app.use(express.urlencoded({ extended: true }));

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
async function healthCheck(req, res) {
  let databaseConnected = false;

  try {
    await pool.query("SELECT 1");
    databaseConnected = true;
  } catch (error) {
    console.error("Database health check failed:", error.message);
  }

  res.json({
    ok: databaseConnected,
    status: databaseConnected ? "online" : "database_error",
    app: "Commenn Messenger",
    server: "running",
    databaseConnected,
    pageTokenConfigured: Boolean(process.env.PAGE_ACCESS_TOKEN),
    appSecretConfigured: Boolean(process.env.META_APP_SECRET)
  });
}

app.get("/health", healthCheck);
app.get("/api/health", healthCheck);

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

  // Request only valid permissions required for Page connection and messaging.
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
      console.error("Facebook token exchange failed:", tokenData);
      return res.status(400).send(
        "Facebook authorization failed. Check Meta settings."
      );
    }

    const pagesUrl = new URL(
      `https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`
    );

    pagesUrl.searchParams.set("fields", "id,name,access_token,tasks");
    pagesUrl.searchParams.set("access_token", tokenData.access_token);

    const pagesResponse = await fetch(pagesUrl);
    const pagesData = await pagesResponse.json();

    if (!pagesResponse.ok) {
      console.error("Facebook Page list error:", pagesData);
      return res.status(400).send(
        "Facebook login succeeded, but Pages could not be loaded."
      );
    }

    for (const page of pagesData.data || []) {
      if (!page.id || !page.access_token) continue;

      const pageRecord = {
        id: String(page.id),
        name: page.name || "Facebook Page",
        accessToken: page.access_token
      };
      connectedPages.set(String(page.id), pageRecord);
      await pool.query(
        `INSERT INTO connected_pages (page_id, page_name, access_token)
         VALUES ($1, $2, $3)
         ON CONFLICT (page_id) DO UPDATE
         SET page_name = EXCLUDED.page_name,
             access_token = EXCLUDED.access_token,
             updated_at = NOW()`,
        [pageRecord.id, pageRecord.name, pageRecord.accessToken]
      );

      const subscribeUrl =
        `https://graph.facebook.com/${GRAPH_VERSION}/${page.id}/subscribed_apps`;

      const subscribeBody = new URLSearchParams({
        subscribed_fields: "feed,messages,messaging_postbacks",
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
        console.error("Page webhook subscription error:", subscribeResult);
      } else {
        console.log("Page webhook subscribed:", page.name);
      }
    }

    console.log("Facebook Pages found:", pagesData.data?.length || 0);

    res.redirect(FRONTEND_URL + "?facebook_connected=1");

  } catch (error) {
    console.error("Facebook callback error:", error.message);
    res.status(500).send("Facebook connection failed.");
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
app.post("/api/pages/:pageId/disconnect", async (req, res) => {
  try {
    const pageId = String(req.params.pageId);

    if (!connectedPages.has(pageId)) {
      return res.status(404).json({
        ok: false,
        error: "Page not found"
      });
    }

    connectedPages.delete(pageId);

    await pool.query(
      "DELETE FROM connected_pages WHERE page_id = $1",
      [pageId]
    );
    await pool.query(
      "DELETE FROM automation_rules WHERE page_id = $1",
      [pageId]
    );

    res.json({
      ok: true,
      message: "Page disconnected"
    });
  } catch (error) {
    console.error("Disconnect error:", error.message);
    res.status(500).json({
      ok: false,
      error: "Could not disconnect Page"
    });
  }
});

// GET AUTOMATIONS
app.get("/api/automations", async (req, res) => {
  try {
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

    const result = await pool.query(
      `SELECT id, page_id, keyword, message, active, created_at
       FROM automation_rules
       WHERE page_id = $1
       ORDER BY created_at DESC`,
      [pageId]
    );

    const automations = result.rows.map(row => ({
      id: row.id,
      pageId: row.page_id,
      keyword: row.keyword,
      message: row.message,
      active: row.active,
      createdAt: row.created_at.toISOString()
    }));

    res.json({
      ok: true,
      automations
    });
  } catch (error) {
    console.error("Get automations error:", error.message);
    res.status(500).json({
      ok: false,
      error: "Could not load automations"
    });
  }
});

// CREATE AUTOMATION
app.post("/api/automations", async (req, res) => {
  try {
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

    const id = crypto.randomUUID();

    const result = await pool.query(
      `INSERT INTO automation_rules
       (id, page_id, keyword, message, active)
       VALUES ($1, $2, $3, $4, TRUE)
       RETURNING id, page_id, keyword, message, active, created_at`,
      [id, pageId, keyword, message]
    );

    const row = result.rows[0];

    res.json({
      ok: true,
      message: "Automation created and saved",
      automation: {
        id: row.id,
        pageId: row.page_id,
        keyword: row.keyword,
        message: row.message,
        active: row.active,
        createdAt: row.created_at.toISOString()
      }
    });
  } catch (error) {
    console.error("Create automation error:", error.message);
    res.status(500).json({
      ok: false,
      error: "Could not save automation"
    });
  }
});

// TURN AUTOMATION ON OR OFF
app.patch("/api/automations/:ruleId", async (req, res) => {
  try {
    const pageId = String(req.body.pageId || "");
    const ruleId = String(req.params.ruleId);

    if (typeof req.body.active !== "boolean") {
      return res.status(400).json({
        ok: false,
        error: "Active must be true or false"
      });
    }

    const result = await pool.query(
      `UPDATE automation_rules
       SET active = $1
       WHERE id = $2 AND page_id = $3
       RETURNING id, page_id, keyword, message, active, created_at`,
      [req.body.active, ruleId, pageId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        ok: false,
        error: "Automation not found"
      });
    }

    const row = result.rows[0];

    res.json({
      ok: true,
      message: "Automation updated",
      automation: {
        id: row.id,
        pageId: row.page_id,
        keyword: row.keyword,
        message: row.message,
        active: row.active,
        createdAt: row.created_at.toISOString()
      }
    });
  } catch (error) {
    console.error("Update automation error:", error.message);
    res.status(500).json({
      ok: false,
      error: "Could not update automation"
    });
  }
});

// DELETE AUTOMATION
app.delete("/api/automations/:ruleId", async (req, res) => {
  try {
    const pageId = String(req.query.pageId || "");
    const ruleId = String(req.params.ruleId);

    const result = await pool.query(
      `DELETE FROM automation_rules
       WHERE id = $1 AND page_id = $2
       RETURNING id`,
      [ruleId, pageId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        ok: false,
        error: "Automation not found"
      });
    }

    res.json({
      ok: true,
      message: "Automation deleted"
    });
  } catch (error) {
    console.error("Delete automation error:", error.message);
    res.status(500).json({
      ok: false,
      error: "Could not delete automation"
    });
  }
});

// META WEBHOOK VERIFICATION
app.get("/webhook", (req, res) => {
  const verifyToken = process.env.VERIFY_TOKEN;

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  console.log("Meta webhook verification request received.");

  if (
    mode === "subscribe" &&
    verifyToken &&
    token === verifyToken
  ) {
    console.log("META WEBHOOK VERIFIED");
    return res.status(200).send(challenge);
  }

  console.error("Meta webhook verification failed.");
  return res.sendStatus(403);
});

// VERIFY META SIGNATURE
function verifySignature(req) {
  const appSecret = process.env.META_APP_SECRET;
  const signature = req.headers["x-hub-signature-256"];

  if (!appSecret || !signature || !req.rawBody) {
    console.error("Webhook signature check missing required data:", {
      appSecretConfigured: Boolean(appSecret),
      signatureHeaderPresent: Boolean(signature),
      rawBodyPresent: Boolean(req.rawBody)
    });
    return false;
  }

  if (!/^sha256=[a-f0-9]{64}$/i.test(signature)) {
    console.error("Webhook signature has an invalid format.");
    return false;
  }

  const expected =
    "sha256=" +
    crypto
      .createHmac("sha256", appSecret)
      .update(req.rawBody)
      .digest("hex");

  const receivedBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");

  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

// SEND A PRIVATE MESSENGER REPLY TO THE PERSON WHO COMMENTED
// Meta's Send API supports comment_id as the recipient for a comment private reply.
async function sendPrivateReply(pageId, commentId, message) {
  const page = connectedPages.get(String(pageId));
  if (!page || !page.accessToken) {
    console.error("No Page access token available for private reply:", pageId);
    return false;
  }

  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/messages`);
  url.searchParams.set("access_token", page.accessToken);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: { comment_id: String(commentId) },
        message: { text: String(message) }
      })
    });
    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Private Messenger reply failed:", JSON.stringify(result));
      return false;
    }

    console.log("PRIVATE MESSENGER REPLY ACCEPTED:", {
      commentId,
      messageId: result.message_id || null,
      recipientId: result.recipient_id || null
    });
    return true;
  } catch (error) {
    console.error("Private Messenger reply request failed:", error.message);
    return false;
  }
}

// SEND A MESSENGER TEXT REPLY
async function sendMessengerReply(pageId, recipientId, message) {
  const page = connectedPages.get(String(pageId));
  if (!page || !page.accessToken) {
    console.error("No Page token available for Messenger reply:", pageId);
    return false;
  }

  const url = new URL(
    `https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/messages`
  );
  url.searchParams.set("access_token", page.accessToken);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: { id: recipientId },
        messaging_type: "RESPONSE",
        message: { text: message }
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Messenger reply failed:", result);
      return false;
    }
    console.log("MESSENGER REPLY SENT:", result.message_id || "accepted");
    return true;
  } catch (error) {
    console.error("Messenger send request error:", error.message);
    return false;
  }
}

// PROCESS INCOMING MESSENGER MESSAGES
async function processMessengerEvents(entry) {
  const pageId = String(entry.id || "");
  for (const event of entry.messaging || []) {
    if (!event || event.message?.is_echo || event.message?.is_unsupported) continue;
    const senderId = String(event.sender?.id || "");
    const text = String(event.message?.text || "").trim();
    const messageId = String(event.message?.mid || "");

    if (!pageId || !senderId || !text || senderId === pageId) continue;
    if (messageId && processedMessages.has(messageId)) continue;
    if (messageId) processedMessages.add(messageId);

    console.log("INCOMING MESSENGER MESSAGE:", { pageId, senderId, messageId });
    const page = connectedPages.get(pageId);
    if (!page) {
      console.error("No connected token for Messenger Page:", pageId);
      continue;
    }

    try {
      const result = await pool.query(
        `SELECT keyword, message
         FROM automation_rules
         WHERE page_id = $1 AND active = TRUE
         ORDER BY created_at ASC`,
        [pageId]
      );
      const normalizedText = text.toLocaleLowerCase();
      const matchedRule = result.rows.find(rule =>
        normalizedText.includes(String(rule.keyword).toLocaleLowerCase())
      );
      if (!matchedRule) {
        console.log("No active keyword rule matched this Messenger message.");
        continue;
      }

      console.log("MESSENGER KEYWORD MATCHED:", matchedRule.keyword);
      await sendMessengerReply(pageId, senderId, matchedRule.message);
    } catch (error) {
      console.error("Messenger automation error:", error.message);
    }
  }
}

// PROCESS FACEBOOK COMMENTS
async function processWebhook(data) {
  if (!data || data.object !== "page") {
    console.log("Webhook received for another object.");
    return;
  }

  for (const entry of data.entry || []) {
    const pageId = String(entry.id || "");

    if (Array.isArray(entry.messaging) && entry.messaging.length) {
      await processMessengerEvents(entry);
    }

    for (const change of entry.changes || []) {
      const value = change.value || {};

      console.log("Processing webhook change:", {
        field: change.field,
        item: value.item,
        verb: value.verb
      });

      if (change.field !== "feed") continue;
      if (value.item !== "comment") continue;
      if (value.verb !== "add") continue;

      const commentId = String(
        value.comment_id || value.id || ""
      );

      const commentText = String(value.message || "");
      const senderId = String(value.from?.id || "");

      if (!pageId || !commentId || !commentText) {
        console.log("Comment event missing required information.");
        continue;
      }

      if (senderId && senderId === pageId) {
        console.log("Ignoring Page's own comment.");
        continue;
      }

      console.log("NEW FACEBOOK COMMENT RECEIVED:", commentId);
      console.log("Comment text:", commentText);

      if (!connectedPages.has(pageId)) {
        console.error("No connected token for Page:", pageId);
        continue;
      }

      if (
        processedComments.has(commentId) ||
        processingComments.has(commentId)
      ) {
        console.log("Comment already processed:", commentId);
        continue;
      }

      processingComments.add(commentId);

      try {
        const result = await pool.query(
          `SELECT id, keyword, message
           FROM automation_rules
           WHERE page_id = $1 AND active = TRUE
           ORDER BY created_at ASC`,
          [pageId]
        );

        const normalizedComment = commentText.toLowerCase();

        const matchedRule = result.rows.find(rule =>
          normalizedComment.includes(rule.keyword.toLowerCase())
        );

        // If no keyword rule matches, send a default private reply to every
        // eligible new comment. Override the text with DEFAULT_COMMENT_REPLY.
        const replyMessage = matchedRule
          ? matchedRule.message
          : (process.env.DEFAULT_COMMENT_REPLY ||
             "Assalamu alaikum! Mun gode da sharhinku. Allah ya saka da alheri. Idan kuna da tambaya, ku turo mana da sako a Messenger.");

        console.log(
          matchedRule
            ? "COMMENT KEYWORD MATCHED: " + matchedRule.keyword
            : "No keyword matched; sending the default comment reply."
        );

        const sent = await sendPrivateReply(
          pageId,
          commentId,
          replyMessage
        );

        if (sent) {
          processedComments.add(commentId);
          console.log("AUTOMATION COMPLETED:", commentId);
        } else {
          console.error("Private reply was not sent:", commentId);
        }

      } catch (error) {
        console.error("Comment automation error:", error.message);
      } finally {
        processingComments.delete(commentId);
      }
    }
  }
}

// RECEIVE META WEBHOOK EVENTS
app.post("/webhook", (req, res) => {
  console.log("======================================");
  console.log("META WEBHOOK POST RECEIVED");
  console.log("Time:", new Date().toISOString());
  console.log(
    "Signature header:",
    Boolean(req.headers["x-hub-signature-256"])
  );
  console.log("Raw body received:", Boolean(req.rawBody));
  console.log("Raw body size:", req.rawBody?.length || 0);

  if (!verifySignature(req)) {
    console.error("WEBHOOK REJECTED: Signature verification failed.");
    console.log("Check META_APP_SECRET in Render.");
    console.log("======================================");
    return res.sendStatus(403);
  }

  console.log("WEBHOOK SIGNATURE VALID");
  console.log("Event object:", req.body?.object);
  console.log("Number of entries:", req.body?.entry?.length || 0);

  for (const entry of req.body?.entry || []) {
    console.log(
      "Webhook Page ID:",
      String(entry.id || "missing")
    );

    console.log(
      "Webhook fields:",
      (entry.changes || []).map(change => change.field)
    );
    console.log(
      "Messenger events:",
      Array.isArray(entry.messaging) ? entry.messaging.length : 0
    );
  }

  console.log("Webhook accepted. Processing event.");
  console.log("======================================");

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

// START SERVER AFTER DATABASE IS READY
async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, () => {
      console.log("======================================");
      console.log(`Commenn Messenger running on port ${PORT}`);
      console.log("PostgreSQL automation storage is ready.");
      console.log(
        process.env.PAGE_ACCESS_TOKEN
          ? "Page access token is configured."
          : "WARNING: Page access token is missing."
      );
      console.log(
        process.env.META_APP_SECRET
          ? "Meta App Secret is configured."
          : "WARNING: Meta App Secret is missing."
      );
      console.log("Webhook endpoint: /webhook");
      console.log("======================================");
    });

  } catch (error) {
    console.error("Could not start Commenn Messenger:", error.message);
    process.exit(1);
  }
}

startServer();
