
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");

const app = express();

app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// CORS: allow your GitHub Pages website
app.use((req, res, next) => {
  const allowedOrigin =
    "https://odoc6944-crypto.github.io";

  const origin = req.headers.origin;

  if (!origin || origin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  }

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

// HOME
app.get("/", (req, res) => {
  res.json({
    status: "online",
    app: "Commenn Messenger",
    message: "Facebook automation server is running"
  });
});

// HEALTH CHECK
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    app: "Commenn Messenger",
    server: "online"
  });
});

// VERIFY META WEBHOOK
app.get("/webhook", (req, res) => {
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN;

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    VERIFY_TOKEN &&
    token === VERIFY_TOKEN
  ) {
    console.log("Meta webhook verified");
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

// VERIFY META SIGNATURE
function verifySignature(req) {
  const appSecret = process.env.META_APP_SECRET;

  if (!appSecret) {
    return process.env.NODE_ENV !== "production";
  }

  const signature = req.headers["x-hub-signature-256"];

  if (!signature || !req.rawBody) return false;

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

// SEND FACEBOOK COMMENT PRIVATE REPLY
async function sendPrivateReply(commentId, message) {
  const token = process.env.PAGE_ACCESS_TOKEN;
  const version = process.env.GRAPH_API_VERSION;

  if (!token || !version) {
    console.log("Facebook API credentials not configured");
    return;
  }

  const url =
    `https://graph.facebook.com/${version}/${commentId}/private_replies`;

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
    console.error("Facebook reply failed:", result);
    return;
  }

  console.log("Private reply sent successfully");
}

// PROCESS FACEBOOK EVENTS
async function processWebhook(data) {
  if (!data || data.object !== "page") return;

  for (const entry of data.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};

      // Only process newly added comments
      if (
        change.field === "feed" &&
        value.item === "comment" &&
        value.verb === "add"
      ) {
        const commentId = value.comment_id;

        if (!commentId) continue;

        console.log("New Facebook comment:", commentId);

        if (process.env.AUTO_REPLY_ENABLED !== "true") {
          console.log("Automatic replies are currently disabled");
          continue;
        }

        const message =
          process.env.AUTO_REPLY_MESSAGE ||
          "Hello! Thank you for commenting. How can we help you?";

        await sendPrivateReply(commentId, message);
      }
    }
  }
}

// RECEIVE META WEBHOOK EVENTS
app.post("/webhook", (req, res) => {
  if (!verifySignature(req)) {
    console.log("Invalid webhook signature");
    return res.sendStatus(403);
  }

  // Respond immediately to Meta
  res.sendStatus(200);

  // Process event after responding
  setImmediate(() => {
    processWebhook(req.body).catch(error => {
      console.error("Webhook processing error:", error.message);
    });
  });
});

// START SERVER
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(
    `Commenn Messenger running on port ${PORT}`
  );
});
