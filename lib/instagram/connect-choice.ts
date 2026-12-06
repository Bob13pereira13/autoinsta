import { prisma } from "@/lib/db/client";

/**
 * Which Instagram accounts a Unified login connects.
 *
 * Meta's list (/me/assigned_instagram_accounts) is everything ever shared with
 * the client business's system user, not what was ticked on Meta's screen this
 * time: earlier shares stay ("Compartilhado anteriormente"), and the token's
 * granular_scopes carry no target_ids to tell them apart. So:
 *
 * - An account connected to ANOTHER workspace is never offered or connected,
 *   so one client's login never brings in another client's accounts.
 * - The accounts new in Meta's list since this system user's previous login
 *   are the ones shared now: they connect at once, with no second choice.
 * - With nothing new, accounts already in this workspace just reconnect.
 * - Anything else is ambiguous, and the person picks (/accounts/connect/select).
 */
export type ConnectChoice =
  | { kind: "connect"; accountIds: string[] }
  | { kind: "choose"; accountIds: string[] }
  /** Every account Meta listed belongs to another workspace. */
  | { kind: "none" };

export function chooseAccountsToConnect({
  listed,
  here,
  elsewhere,
  previouslyListed,
}: {
  /** Meta's list, in Meta's order. */
  listed: string[];
  /** Connected to this workspace. */
  here: ReadonlySet<string>;
  /** Connected to another workspace, or otherwise not connectable here. */
  elsewhere: ReadonlySet<string>;
  /** Meta's list at this system user's previous login; null = unknown. */
  previouslyListed: ReadonlySet<string> | null;
}): ConnectChoice {
  const candidates = listed.filter((id) => !elsewhere.has(id));
  if (!candidates.length) return { kind: "none" };
  // A single account in Meta's list is the one chosen.
  if (listed.length === 1) return { kind: "connect", accountIds: candidates };
  if (previouslyListed) {
    const fresh = candidates.filter((id) => !previouslyListed.has(id));
    if (fresh.length) return { kind: "connect", accountIds: fresh };
  }
  if (candidates.every((id) => here.has(id))) return { kind: "connect", accountIds: candidates };
  return { kind: "choose", accountIds: candidates };
}

/** Which of Meta's accounts are already connected here, and which elsewhere. */
export async function connectionsOf(workspaceId: string, listed: string[]) {
  const rows = listed.length
    ? await prisma.instagramAccount.findMany({
        where: { instagramId: { in: listed } },
        select: { instagramId: true, workspaceId: true, provider: true },
      })
    : [];
  const here = new Set<string>();
  const elsewhere = new Set<string>();
  for (const row of rows) {
    // Same rule as canConnectInstagramAccount: another workspace's account,
    // or one held by another provider, cannot be connected here.
    if (row.workspaceId === workspaceId && row.provider === "META") here.add(row.instagramId);
    else elsewhere.add(row.instagramId);
  }
  return { here, elsewhere };
}

/**
 * Meta's list at this system user's previous login, or null when unknown (no
 * id from debug_token, no earlier login since this was introduced, or the
 * read failed: then nothing counts as new and the person picks).
 */
export async function previouslyListedFor(metaLoginUserId: string | null): Promise<Set<string> | null> {
  if (!metaLoginUserId) return null;
  try {
    const row = await prisma.metaSystemUserAssets.findUnique({ where: { metaLoginUserId } });
    return row ? new Set(row.instagramIds) : null;
  } catch (err) {
    console.warn("[Instagram connection] Could not read the previous account list:", err);
    return null;
  }
}

/** Keeps Meta's list for the next login's comparison. A failure only costs the shortcut. */
export async function rememberListed(metaLoginUserId: string | null, listed: string[]): Promise<void> {
  if (!metaLoginUserId) return;
  try {
    await prisma.metaSystemUserAssets.upsert({
      where: { metaLoginUserId },
      create: { metaLoginUserId, instagramIds: listed },
      update: { instagramIds: listed },
    });
  } catch (err) {
    console.warn("[Instagram connection] Could not keep the account list:", err);
  }
}
