import { NextRequest, NextResponse } from "next/server";
import { getBaseUrl } from "@/lib/env";
import {
  connectableWorkspaceLimit,
  connectInstagramAccounts,
  connectionFailureCode,
} from "@/lib/instagram/connect-accounts";
import {
  clearedPendingConnectionCookie,
  PENDING_CONNECTION_COOKIE,
  resolvePendingConnection,
} from "@/lib/instagram/pending-connection";
import { getAssignedInstagramAccounts } from "@/lib/meta/client";
import { requiring } from "@/lib/meta/permission-errors";

/**
 * The form on /accounts/connect/select: connects only the Instagram accounts
 * the person ticked, out of the ones the pending Unified login granted, and
 * ends on the Accounts tab with the same ?instagram= codes as the callback.
 * Nothing ticked goes back to the list.
 */
export async function POST(request: NextRequest) {
  const baseUrl = getBaseUrl();
  // 303: the browser follows a form POST with a GET.
  const go = (path: string, clearPending = true) => {
    const response = NextResponse.redirect(`${baseUrl}${path}`, 303);
    if (clearPending) response.cookies.set(...clearedPendingConnectionCookie());
    return response;
  };

  const access = await resolvePendingConnection(request.cookies.get(PENDING_CONNECTION_COOKIE)?.value);
  if (!access.ok) {
    if (access.reason === "login") return go("/login", false);
    return go(`/accounts?instagram=${access.reason}`);
  }
  const { pending } = access;

  const form = await request.formData().catch(() => null);
  const chosen = new Set(
    (form?.getAll("account") ?? []).filter((value): value is string => typeof value === "string" && value !== "")
  );
  if (!chosen.size) return go("/accounts/connect/select?none=1", false);

  const accountLimit = await connectableWorkspaceLimit(pending.workspaceId);
  if (accountLimit === false) return go("/accounts?instagram=forbidden");

  try {
    // Ask Meta again: only an account the login really granted is connected,
    // whatever the form says.
    const granted = await requiring("business_management", () => getAssignedInstagramAccounts(pending.accessToken));
    const accountIds = granted.map((account) => account.id).filter((id) => chosen.has(id));
    if (!accountIds.length) return go("/accounts?instagram=invalid");
    const code = await connectInstagramAccounts(
      pending.workspaceId,
      accountLimit,
      {
        accessToken: pending.accessToken,
        unifiedLogin: true,
        tokenExpiresAt: pending.tokenExpiresAt === null ? null : new Date(pending.tokenExpiresAt),
        metaLoginUserId: pending.metaLoginUserId,
      },
      accountIds
    );
    return go(`/accounts?${code}`);
  } catch (err) {
    return go(`/accounts?${await connectionFailureCode(pending.workspaceId, err)}`);
  }
}
