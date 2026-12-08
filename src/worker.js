const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

function base64url(bytes) {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem) {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function getAccessToken(env) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(env.GOOGLE_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    scope: SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const encoder = new TextEncoder();
  const unsigned =
    base64url(encoder.encode(JSON.stringify(header))) +
    "." +
    base64url(encoder.encode(JSON.stringify(claims)));

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(unsigned)
  );

  const jwt = unsigned + "." + base64url(signature);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  if (!res.ok) {
    throw new Error(`Token request failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return data.access_token;
}

async function getFirstSheetTitle(spreadsheetId, accessToken) {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) {
    throw new Error(`Sheet metadata failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return data.sheets[0].properties.title;
}

const IMAGE_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_KEY_RE = /^[0-9a-f-]{36}\.(jpg|png|gif)$/;

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function readWriteBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const photo = form.get("photo");
    return {
      name: form.get("name"),
      surname: form.get("surname"),
      photo: photo && typeof photo !== "string" && photo.size > 0 ? photo : null,
    };
  }
  const body = await request.json();
  return { name: body.name, surname: body.surname, photo: null };
}

async function handleWrite(request, env) {
  let body;
  try {
    body = await readWriteBody(request);
  } catch {
    return jsonResponse({ error: "Invalid request body" }, 400);
  }

  const name = (body.name || "").trim();
  const surname = (body.surname || "").trim();
  if (!name || !surname) {
    return jsonResponse({ error: "name and surname are required" }, 400);
  }

  let imageKey = null;
  let imageCell = "";
  if (body.photo) {
    const ext = IMAGE_TYPES[body.photo.type];
    if (!ext) {
      return jsonResponse({ error: "Photo must be JPEG, PNG or GIF" }, 400);
    }
    if (body.photo.size > MAX_IMAGE_BYTES) {
      return jsonResponse({ error: "Photo must be 5 MB or smaller" }, 400);
    }
    imageKey = `${crypto.randomUUID()}.${ext}`;
    await env.IMAGES.put(imageKey, body.photo.stream(), {
      httpMetadata: { contentType: body.photo.type },
    });
    const imageUrl = `${new URL(request.url).origin}/img/${imageKey}`;
    imageCell = `=IMAGE("${imageUrl}")`;
  }

  try {
    const accessToken = await getAccessToken(env);
    const sheetTitle = await getFirstSheetTitle(env.SPREADSHEET_ID, accessToken);

    const range = encodeURIComponent(`${sheetTitle}!A:C`);
    const appendRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${env.SPREADSHEET_ID}/values/${range}:append?valueInputOption=USER_ENTERED`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ values: [[name, surname, imageCell]] }),
      }
    );

    if (!appendRes.ok) {
      const text = await appendRes.text();
      if (imageKey) await env.IMAGES.delete(imageKey);
      return jsonResponse({ error: `Sheets append failed: ${text}` }, 502);
    }
  } catch (err) {
    if (imageKey) await env.IMAGES.delete(imageKey);
    throw err;
  }

  return jsonResponse({ ok: true });
}

async function handleImage(key, env) {
  if (!IMAGE_KEY_RE.test(key)) {
    return new Response("Not found", { status: 404 });
  }
  const object = await env.IMAGES.get(key);
  if (!object) {
    return new Response("Not found", { status: 404 });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return new Response(object.body, { headers });
}

async function handleVards(request, env) {
  const url = new URL(request.url);
  const row = parseInt(url.searchParams.get("row"), 10);
  if (!Number.isInteger(row) || row < 1) {
    return new Response(JSON.stringify({ error: "row must be a positive integer" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const accessToken = await getAccessToken(env);
  const sheetTitle = await getFirstSheetTitle(env.SPREADSHEET_ID, accessToken);

  const range = encodeURIComponent(`${sheetTitle}!A${row}`);
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${env.SPREADSHEET_ID}/values/${range}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );

  if (!res.ok) {
    const text = await res.text();
    return new Response(JSON.stringify({ error: `Sheets read failed: ${text}` }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  const data = await res.json();
  const vards = data.values?.[0]?.[0] ?? null;

  return new Response(JSON.stringify({ row, vards }), {
    headers: { "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/write" && request.method === "POST") {
      try {
        return await handleWrite(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/vards" && request.method === "GET") {
      try {
        return await handleVards(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname.startsWith("/img/") && request.method === "GET") {
      return handleImage(url.pathname.slice("/img/".length), env);
    }

    return env.ASSETS.fetch(request);
  },
};
