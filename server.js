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

// RECEIVE META WEBHOOK EVENTS
app.post("/webhook", (req, res) => {
  console.log("======================================");
  console.log("META WEBHOOK POST RECEIVED");
  console.log("Time:", new Date().toISOString());
  console.log("Signature header:", Boolean(
    req.headers["x-hub-signature-256"]
  ));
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
