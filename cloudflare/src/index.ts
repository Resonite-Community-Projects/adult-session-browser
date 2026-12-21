import { DurableObject } from "cloudflare:workers";

export interface Env {
  SESSION_STORE: DurableObjectNamespace<SessionStore>;
  FREE_USER_RATE_LIMITER: RateLimit;
  ALLOWED_KEYS?: string;
}

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const GLOBAL_STORE_NAME = "global-sessions";
const TEXT_HEADERS: HeadersInit = {
  "Content-Type": "text/plain; charset=utf-8",
};

interface SessionEntry {
  payload: string;
  expiresAt: number;
}

/**
 * Parses POST form fields from either multipart/form-data,
 * application/x-www-form-urlencoded, or plain text query-string bodies.
 */
async function parsePostFields(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const fields: Record<string, string> = {};

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    for (const [key, value] of formData.entries()) {
      if (typeof value === "string") {
        fields[key] = value;
      }
    }
    return fields;
  }

  const rawBody = await request.text();
  const params = new URLSearchParams(rawBody);
  for (const [key, value] of params.entries()) {
    fields[key] = value;
  }
  return fields;
}

function parseAllowedKeys(raw?: string): Set<string> {
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(",")
      .map((k) => k.trim())
      .filter((k) => k.length > 0),
  );
}

/**
 * Single-instance SQLite-backed Durable Object that keeps active sessions
 * in memory for fast plain-text reads and persists them in SQLite across
 * evictions, automatically expiring entries 5 minutes after their last POST.
 */
export class SessionStore extends DurableObject<Env> {
  private sessions = new Map<string, SessionEntry>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);

      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);

      const rows = this.ctx.storage.sql.exec<{
        session_id: string;
        payload: string;
        expires_at: number;
      }>("SELECT session_id, payload, expires_at FROM sessions");

      for (const row of rows) {
        this.sessions.set(row.session_id, {
          payload: row.payload,
          expiresAt: row.expires_at,
        });
      }
    });
  }

  async upsertSession(sessionId: string, payload: string): Promise<void> {
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.sessions.set(sessionId, { payload, expiresAt });
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO sessions (session_id, payload, expires_at) VALUES (?, ?, ?)",
      sessionId,
      payload,
      expiresAt,
    );
    await this.scheduleNextAlarm(expiresAt);
  }

  async getSessionsText(): Promise<string> {
    this.pruneExpired(Date.now());
    let output = "";
    for (const [sessionId, entry] of this.sessions) {
      output += `${sessionId}${entry.payload}|`;
    }
    return output;
  }

  override async alarm(): Promise<void> {
    this.pruneExpired(Date.now());
    const nextExpiry = this.getEarliestExpiry();
    if (nextExpiry !== null) {
      await this.ctx.storage.setAlarm(nextExpiry);
    }
  }

  private pruneExpired(now: number): void {
    let removed = false;
    for (const [sessionId, entry] of this.sessions) {
      if (entry.expiresAt <= now) {
        this.sessions.delete(sessionId);
        removed = true;
      }
    }
    if (removed) {
      this.ctx.storage.sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
    }
  }

  private getEarliestExpiry(): number | null {
    let earliest: number | null = null;
    for (const entry of this.sessions.values()) {
      if (earliest === null || entry.expiresAt < earliest) {
        earliest = entry.expiresAt;
      }
    }
    return earliest;
  }

  private async scheduleNextAlarm(candidateExpiry: number): Promise<void> {
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || candidateExpiry < currentAlarm) {
      await this.ctx.storage.setAlarm(candidateExpiry);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.FREE_USER_RATE_LIMITER.limit({ key: clientIp });
    if (!success) {
      return new Response("Too Many Requests", { status: 429, headers: TEXT_HEADERS });
    }

    if (request.method === "POST") {
      const fields = await parsePostFields(request);

      if (Object.prototype.hasOwnProperty.call(fields, "oper")) {
        const allowedKeys = parseAllowedKeys(env.ALLOWED_KEYS);
        if (!fields.key || !allowedKeys.has(fields.key)) {
          return new Response("Unauthorized", { status: 401, headers: TEXT_HEADERS });
        }

        const sessionId = fields.session ?? "";
        if (!sessionId) {
          return new Response("Missing session", { status: 400, headers: TEXT_HEADERS });
        }

        const payload = [
          "",
          fields.communityname ?? "",
          fields.communitydiscord ?? "",
          fields.communitylogo ?? "",
          fields.sessionpreview ?? "",
          fields.sessionname ?? "",
          fields.sessionhost ?? "",
          fields.usercount ?? "",
          fields.userlist ?? "",
        ].join(";");

        const stub = env.SESSION_STORE.get(env.SESSION_STORE.idFromName(GLOBAL_STORE_NAME));
        await stub.upsertSession(sessionId, payload);
        return new Response("OK", { status: 200, headers: TEXT_HEADERS });
      }
    } else if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          ...TEXT_HEADERS,
          Allow: "GET, POST",
        },
      });
    }

    const stub = env.SESSION_STORE.get(env.SESSION_STORE.idFromName(GLOBAL_STORE_NAME));
    const body = await stub.getSessionsText();
    return new Response(body, { status: 200, headers: TEXT_HEADERS });
  },
};
