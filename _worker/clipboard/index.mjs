import { DurableObject } from "cloudflare:workers";

const ORIGIN = "https://ricky-zheng.com";
const KEY = "latest";
const TTL = 60;
const MAX_BYTES = 12 + 32768 + 16; // AES-GCM IV, plaintext and authentication tag
const MAX_VALUE = 4 * Math.ceil(MAX_BYTES / 3);
const MAX_BODY = MAX_VALUE + 128;
const NO_STORE = { "Cache-Control": "no-store", Vary: "Origin" };
const CORS = { ...NO_STORE, "Access-Control-Allow-Origin": ORIGIN };

function rateLimited(seconds) {
  return new Response(null, { status: 429, headers: {
    ...CORS, "Retry-After": String(seconds), "Access-Control-Expose-Headers": "Retry-After"
  } });
}

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function originalVerifier(token) {
  return typeof token === "string" && /^[0-9a-f]{64}$/.test(token) ? digest(token) : null;
}

function validate(value) {
  if (typeof value !== "string") return 400;
  if (value.length > MAX_VALUE) return 413;
  try {
    const bytes = atob(value);
    if (bytes.length > MAX_BYTES) return 413;
    if (bytes.length >= 29 && btoa(bytes) === value) return 200;
  } catch {
    // Invalid base64.
  }
  return 400;
}

async function readBody(request, setup) {
  const limit = setup ? 128 : MAX_BODY;
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type"))) return { status: 415 };
  if (Number(request.headers.get("Content-Length")) > limit) return { status: 413 };
  try {
    // Enforce the same bound on streamed requests without a Content-Length.
    const buffer = new Uint8Array(limit);
    let size = 0;
    for await (const chunk of request.body) {
      if (size + chunk.length > limit) return { status: 413 };
      buffer.set(chunk, size);
      size += chunk.length;
    }
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
    const value = data?.[setup ? "invite" : "value"];
    if (typeof value !== "string" || Object.keys(data).length !== 1) return { status: 400 };
    if (setup) return { status: /^[A-Za-z0-9_-]{32}$/.test(value) ? 200 : 403, value };
    return { status: validate(value), value };
  } catch {
    return { status: 400 };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const setup = url.pathname === "/v1/setup";
    if ((!setup && url.pathname !== "/v1/note") || url.search) return new Response(null, { status: 404, headers: NO_STORE });
    if (request.headers.get("Origin") !== ORIGIN) return new Response(null, { status: 403, headers: NO_STORE });
    const methods = setup ? ["PUT"] : ["GET", "PUT"];
    const { method } = request;
    if (method === "OPTIONS") {
      const target = request.headers.get("Access-Control-Request-Method");
      const headers = request.headers.get("Access-Control-Request-Headers");
      if (!methods.includes(target) ||
          headers?.split(",").some(name => !/^(authorization|content-type)$/i.test(name.trim()))) {
        return new Response(null, { status: 403, headers: NO_STORE });
      }
      return new Response(null, { status: 204, headers: {
        ...CORS,
        "Access-Control-Allow-Methods": methods.join(", "),
        "Access-Control-Allow-Headers": "Authorization, Content-Type"
      } });
    }
    if (!methods.includes(method)) {
      return new Response(null, { status: 405, headers: { ...CORS, Allow: [...methods, "OPTIONS"].join(", ") } });
    }
    try {
      // Count attempts before comparing credentials, including missing or incorrect tokens.
      const key = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.REQUEST_LIMITER.limit({ key });
      if (!success) return rateLimited(60);
      const token = request.headers.get("Authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
      if (!token) return new Response(null, { status: 401, headers: CORS });

      const input = method === "PUT" ? await readBody(request, setup) : { status: 200, value: null };
      if (input.status !== 200) return new Response(null, { status: input.status, headers: CORS });
      const clipboard = env.CLIPBOARD.getByName(KEY);
      const verifier = await digest(token);
      const { status, body } = setup
        ? await clipboard.enroll(verifier, "setup:" + (await digest(input.value)).toHex())
        : await clipboard.note(verifier, input.value);
      if (status === 429) return rateLimited(1);
      if (status === 200) return Response.json(body, { headers: CORS });
      return new Response(null, { status, headers: CORS });
    } catch {
      // Never echo binding errors or request data.
    }
    return new Response(null, { status: 503, headers: CORS });
  }
};

// Serialize KV operations at one location. Only KV persists the encrypted note.
export class Clipboard extends DurableObject {
  latest = null;
  nextWrite = 0;

  enroll(verifier, grantKey) {
    return this.ctx.blockConcurrencyWhile(async () => {
      // The durable verifier closes enrollment permanently, even if KV still serves the grant.
      if (await this.ctx.storage.get("verifier") !== undefined) return { status: 409 };
      const original = await originalVerifier(this.env.AUTH_TOKEN);
      const expiry = await this.env.NOTES.get(grantKey);
      if (!/^[1-9][0-9]{9}$/.test(expiry) || Number(expiry) * 1000 <= Date.now() ||
          (original && crypto.subtle.timingSafeEqual(original, verifier))) return { status: 403 };

      await this.ctx.storage.put("verifier", verifier);
      await this.ctx.storage.sync();
      clearTimeout(this.expiry);
      this.latest = null;
      this.ctx.waitUntil(this.env.NOTES.delete(grantKey).catch(() => {}));
      return { status: 204 };
    });
  }

  note(verifier, value) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const stored = await this.ctx.storage.get("verifier");
        const version = stored === undefined ? undefined : 2;
        const expected = stored === undefined ? await originalVerifier(this.env.AUTH_TOKEN) : stored;
        if (!expected || !crypto.subtle.timingSafeEqual(expected, verifier)) return { status: 401 };

        if (value === null) {
          const note = this.latest ?? await this.env.NOTES.get(KEY, "json");
          const now = Date.now();
          // A note encrypted with the previous key cannot be opened after enrollment.
          if (!note || note.expiresAt <= now || note.v !== version) {
            return { status: 200, body: { now, expiresAt: 0, value: null } };
          }
          if (!Number.isSafeInteger(note.expiresAt) || note.expiresAt > now + TTL * 1000 ||
              validate(note.value) !== 200) return { status: 503 };
          return { status: 200, body: { now, expiresAt: note.expiresAt, value: note.value } };
        }

        if (Date.now() < this.nextWrite) return { status: 429 };
        const expiresAt = Date.now() + TTL * 1000;
        const note = { expiresAt, value, v: version };
        await this.env.NOTES.put(KEY, JSON.stringify(note), { expirationTtl: TTL });

        // Bypass stale or negative KV cache entries only after a successful write.
        this.nextWrite = Date.now() + 1000;
        this.latest = note;
        clearTimeout(this.expiry);
        this.expiry = setTimeout(() => { this.latest = null; }, Math.max(0, expiresAt - Date.now()));
        return { status: 200, body: { now: Date.now(), expiresAt } };
      } catch (error) {
        return { status: /\b429\b/.test(error.message) ? 429 : 503 };
      }
    });
  }
}
