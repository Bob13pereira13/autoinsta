import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import { canManageWorkspace } from "@/lib/workspace-access";

/**
 * A Unified login that granted more than one Instagram account waits here
 * while the person picks which ones to connect (/accounts/connect/select).
 *
 * Meta's token belongs to the client business's system user, and
 * /me/assigned_instagram_accounts lists every account assigned to that
 * system user — accounts granted in earlier logins, or under "all current
 * and future accounts", too, not only the ones ticked in this login. So the
 * app asks, instead of connecting the whole list.
 *
 * The token travels in an encrypted, httpOnly cookie (AES-256-GCM with the
 * app's ENCRYPTION_KEY, which also rejects any altered value) and is good for
 * 15 minutes; nothing is stored in the database until the person confirms.
 */
export const PENDING_CONNECTION_COOKIE = "ig-pending-connection";
const MAX_AGE_SECONDS = 15 * 60;

export interface PendingConnection {
  workspaceId: string;
  userId: string;
  accessToken: string;
  /** Epoch ms, or null for a token that never expires. */
  tokenExpiresAt: number | null;
  metaLoginUserId: string | null;
  /** When the login came back (epoch ms). */
  ts: number;
}

export function sealPendingConnection(pending: Omit<PendingConnection, "ts">, now = Date.now()): string {
  const payload: PendingConnection = { ...pending, ts: now };
  // base64url keeps the cookie value free of characters cookies reserve.
  return Buffer.from(encryptToken(JSON.stringify(payload)), "utf8").toString("base64url");
}

/** The pending login in the cookie, or null when absent, altered or expired. */
export function openPendingConnection(value: string | null | undefined, now = Date.now()): PendingConnection | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decryptToken(Buffer.from(value, "base64url").toString("utf8"))) as Partial<PendingConnection>;
    if (
      typeof parsed.workspaceId !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.accessToken !== "string" ||
      !parsed.accessToken ||
      typeof parsed.ts !== "number" ||
      !Number.isFinite(parsed.ts)
    ) {
      return null;
    }
    const age = now - parsed.ts;
    if (age < 0 || age > MAX_AGE_SECONDS * 1000) return null;
    return {
      workspaceId: parsed.workspaceId,
      userId: parsed.userId,
      accessToken: parsed.accessToken,
      tokenExpiresAt: typeof parsed.tokenExpiresAt === "number" ? parsed.tokenExpiresAt : null,
      metaLoginUserId: typeof parsed.metaLoginUserId === "string" ? parsed.metaLoginUserId : null,
      ts: parsed.ts,
    };
  } catch {
    return null;
  }
}

const cookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

export function pendingConnectionCookie(value: string) {
  return [PENDING_CONNECTION_COOKIE, value, { ...cookieOptions, maxAge: MAX_AGE_SECONDS }] as const;
}

export function clearedPendingConnectionCookie() {
  return [PENDING_CONNECTION_COOKIE, "", { ...cookieOptions, maxAge: 0 }] as const;
}

export type PendingConnectionAccess =
  | { ok: true; pending: PendingConnection }
  /** login: not signed in; invalid: no pending login, expired or another user's; forbidden: cannot manage the workspace. */
  | { ok: false; reason: "login" | "invalid" | "forbidden" };

/**
 * The pending login of the signed-in person, if it is theirs and they can
 * still connect accounts in its workspace.
 */
export async function resolvePendingConnection(cookieValue: string | null | undefined): Promise<PendingConnectionAccess> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return { ok: false, reason: "login" };
  const pending = openPendingConnection(cookieValue);
  if (!pending || pending.userId !== userId) return { ok: false, reason: "invalid" };
  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: pending.workspaceId, userId },
  });
  if (!membership || !canManageWorkspace(membership.role)) return { ok: false, reason: "forbidden" };
  return { ok: true, pending };
}
