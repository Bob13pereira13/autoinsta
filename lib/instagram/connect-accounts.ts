import { prisma } from "@/lib/db/client";
import { effectiveAccountLimit, getDefaultAccountLimit } from "@/lib/account-limit";
import { canConnectInstagramAccount } from "@/lib/instagram-accounts";
import { subscribeAndCheckWebhooks } from "@/lib/instagram/webhook-check";
import { getUserInfo, NoInstagramAccountError } from "@/lib/meta/client";
import { encryptToken } from "@/lib/meta/oauth";
import { MissingPermissionError, requiring } from "@/lib/meta/permission-errors";

/** What one Meta login gave: the token and what is known about it. */
export interface MetaGrant {
  accessToken: string;
  unifiedLogin: boolean;
  tokenExpiresAt: Date | null;
  /** The user id debug_token reported (Unified login), for Meta's deletion callbacks. */
  metaLoginUserId: string | null;
}

/**
 * The account limit in effect for a workspace that may connect accounts
 * (the client's own or the platform default; null = no limit), or `false`
 * when the workspace is not ACTIVE and connects nothing.
 */
export async function connectableWorkspaceLimit(workspaceId: string): Promise<number | null | false> {
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { status: true, instagramAccountLimit: true },
  });
  if (!workspace || workspace.status !== "ACTIVE") return false;
  return effectiveAccountLimit(workspace.instagramAccountLimit, await getDefaultAccountLimit());
}

/**
 * Connects the given accounts with the login's token and returns the
 * ?instagram= code for the Accounts tab (components/instagram-connect-notice.tsx).
 * With Instagram Login the only account is `me` (pass [undefined]).
 */
export async function connectInstagramAccounts(
  workspaceId: string,
  accountLimit: number | null,
  grant: MetaGrant,
  accountIds: (string | undefined)[]
): Promise<string> {
  const { accessToken, unifiedLogin, tokenExpiresAt, metaLoginUserId } = grant;
  const auth = { accessToken, unifiedLogin };
  const metaLogin = unifiedLogin ? "UNIFIED" : "INSTAGRAM";
  const encryptedToken = encryptToken(accessToken);
  let connected = 0;
  let webhooksOff = false;
  // A new account beyond the client's limit is skipped (reconnecting one
  // it already has is always allowed).
  let limited = false;

  for (const accountId of accountIds) {
    const userInfo = await requiring(unifiedLogin ? "instagram_basic" : "instagram_business_basic", () => getUserInfo(auth, accountId));
    // Webhooks and the messaging API key off the professional account ID
    // (user_id), not the app-scoped `id`. Store user_id so comment webhooks
    // can be matched back to this account. Fall back to id if user_id is
    // ever absent.
    const instagramId = userInfo.user_id ?? userInfo.id;
    const connection = await canConnectInstagramAccount({ workspaceId, instagramId });
    if (!connection.allowed) continue;
    const alreadyHere = await prisma.instagramAccount.count({ where: { instagramId, workspaceId } });
    if (!alreadyHere && accountLimit !== null) {
      const current = await prisma.instagramAccount.count({ where: { workspaceId } });
      if (current >= accountLimit) {
        limited = true;
        continue;
      }
    }

    // Turn notifications on, ask Meta what it confirms for the account and
    // record both in the admin's Diagnostics (lib/instagram/webhook-check.ts).
    // Without the subscription Meta sends no comments or messages, so the
    // Accounts tab also shows it on the account.
    const check = await subscribeAndCheckWebhooks({ instagramId, username: userInfo.username, auth, workspaceId });
    const webhookSubscribed = check.subscribed === true;
    if (!webhookSubscribed) webhooksOff = true;

    const data = {
      username: userInfo.username,
      name: userInfo.name,
      accessToken: encryptedToken,
      tokenExpiresAt,
      tokenInvalidAt: null,
      webhookSubscribed,
      // Reconnecting an Instagram Login account through Unified login (or
      // back) moves it to the new token's host.
      metaLogin,
      // Kept for Meta's data deletion / deauthorize callbacks, which may
      // identify the user by another id than the professional account id.
      instagramScopedId: userInfo.id === instagramId ? null : userInfo.id,
      metaLoginUserId,
    } as const;
    const existing = await prisma.instagramAccount.findUnique({ where: { instagramId } });
    if (existing) {
      const updated = await prisma.instagramAccount.updateMany({
        where: { id: existing.id, workspaceId, provider: "META" },
        data,
      });
      if (!updated.count) continue;
    } else {
      await prisma.instagramAccount.create({ data: { ...data, workspaceId, instagramId, provider: "META" } });
    }
    connected++;
  }

  if (limited) return `instagram=limit&max=${accountLimit}&connected=${connected}`;
  if (!connected) return "instagram=already_connected";
  return webhooksOff ? "instagram=connected&webhooks=off" : "instagram=connected";
}

/**
 * The ?instagram= code for a connection that threw, with Meta's text kept for
 * the admin's Diagnostics only: the person sees what to do next, never Meta's
 * raw error.
 */
export async function connectionFailureCode(workspaceId: string, err: unknown): Promise<string> {
  if (err instanceof NoInstagramAccountError) return "instagram=no_account";
  if (err instanceof MissingPermissionError) {
    // Meta's own answer to an essential call: the Accounts tab names the
    // permission; Meta's text goes to the admin's Diagnostics.
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          workspaceId,
          message: `Instagram connection refused by Meta: missing ${err.permission}`,
          payload: { permission: err.permission, reason: err.metaError.message.slice(0, 300) },
        },
      })
      .catch(() => {});
    return `instagram=missing_permissions&missing=${encodeURIComponent(err.permission)}`;
  }
  const message = err instanceof Error ? err.message : "Unknown error";
  console.error("[Instagram connection] Error:", err);
  await prisma.operationalEvent
    .create({
      data: {
        source: "SYSTEM",
        level: "ERROR",
        workspaceId,
        message: "Instagram connection failed",
        payload: { reason: message },
      },
    })
    .catch(() => {});
  return "instagram=failed";
}
