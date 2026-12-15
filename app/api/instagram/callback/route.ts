import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl, isUnifiedLogin, requireMetaAppId, requireSecret } from "@/lib/env";
import {
  connectableWorkspaceLimit,
  connectInstagramAccounts,
  connectionFailureCode,
  type MetaGrant,
} from "@/lib/instagram/connect-accounts";
import {
  chooseAccountsToConnect,
  connectionsOf,
  previouslyListedFor,
  rememberListed,
} from "@/lib/instagram/connect-choice";
import { pendingConnectionCookie, sealPendingConnection } from "@/lib/instagram/pending-connection";
import {
  getAssignedInstagramAccounts,
  getLongLivedToken,
  getUnifiedTokenInfo,
  type UnifiedTokenInfo,
} from "@/lib/meta/client";
import { exchangeCodeForToken, verifyOAuthState } from "@/lib/meta/oauth";
import { missingPermissions } from "@/lib/meta/permissions";
import { requiring } from "@/lib/meta/permission-errors";
import { canManageWorkspace } from "@/lib/workspace-access";

/**
 * Where Meta's login comes back. Every outcome ends on the Accounts tab with a
 * code the page explains (components/instagram-connect-notice.tsx), and the
 * person can try again from there; nothing here answers with an error page.
 *   denied              the person cancelled the login
 *   missing_permissions Meta refused an essential call for lack of a permission
 *                       (code 10 or 200–299; &missing= names that call's permission)
 *   no_account          no Instagram professional account came with the login
 *   invalid             the login link was missing or older than 10 minutes
 *   forbidden           not allowed to connect accounts in this workspace
 *   limit               the client's account limit (&max=, &connected=)
 *   already_connected   the account belongs to another workspace
 *   failed              anything else (the detail goes to the admin's Diagnostics)
 *   connected           done (&webhooks=off if Meta refused the notifications)
 * A Unified login connects the accounts shared on Meta's screen this time when
 * it can tell them apart (lib/instagram/connect-choice.ts), never another
 * workspace's; when it cannot, it goes to /accounts/connect/select, where the
 * person picks (app/api/instagram/connect/select ends with the same codes).
 */
export async function GET(request: NextRequest) {
  const baseUrl = getBaseUrl();
  const back = (query: string) => NextResponse.redirect(`${baseUrl}/accounts?${query}`);
  try {
    return await handleCallback(request, baseUrl, back);
  } catch (err) {
    console.error("[Instagram Callback] Unexpected error:", err);
    return back("instagram=failed");
  }
}

async function handleCallback(request: NextRequest, baseUrl: string, back: (query: string) => NextResponse) {
  const params = request.nextUrl.searchParams;
  const code = params.get("code");
  const state = verifyOAuthState(params.get("state"));

  // Cancel on Meta's dialog: error=access_denied (error_reason=user_denied).
  if (params.get("error")) return back("instagram=denied");
  if (!code || !state) return back("instagram=invalid");

  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.redirect(`${baseUrl}/login`);
  }

  const membership = await prisma.workspaceMember.findFirst({
    where: {
      workspaceId: state.workspaceId,
      userId: session.user.id,
    },
  });

  if (!membership || !canManageWorkspace(membership.role)) {
    return back("instagram=forbidden");
  }

  // Only ACTIVE clients connect accounts, up to the limit in effect (the
  // client's own or the platform default; null = no limit).
  const accountLimit = await connectableWorkspaceLimit(state.workspaceId);
  if (accountLimit === false) {
    return back("instagram=forbidden");
  }

  try {
    const redirectUri = `${baseUrl}/api/instagram/callback`;
    const unifiedLogin = isUnifiedLogin();
    const { accessToken: codeToken } = await exchangeCodeForToken(
      code,
      redirectUri
    );

    if (!unifiedLogin) {
      // Instagram Login, unchanged: swap for a 60-day token, one account (me).
      const longLived = await getLongLivedToken(codeToken);
      const grant: MetaGrant = {
        accessToken: longLived.accessToken,
        unifiedLogin,
        tokenExpiresAt: new Date(Date.now() + longLived.expiresIn * 1000),
        metaLoginUserId: null,
      };
      return back(await connectInstagramAccounts(state.workspaceId, accountLimit, grant, [undefined]));
    }

    // The code already yields the final token. Its lifetime comes from the
    // login configuration, so read it rather than assume one; failing to
    // read it only costs the expiry date shown in Settings.
    const accessToken = codeToken;
    let tokenInfo: UnifiedTokenInfo | null = null;
    let tokenInfoFailure: string | null = null;
    try {
      tokenInfo = await getUnifiedTokenInfo(accessToken, requireMetaAppId(), requireSecret("FACEBOOK_APP_SECRET"));
    } catch (detailsError) {
      console.warn("[Instagram Callback] Token details unknown:", detailsError);
      tokenInfoFailure = detailsError instanceof Error ? detailsError.message.slice(0, 300) : "Unknown error";
    }
    // What Meta says about the token, for the admin's Diagnostics. Nothing is
    // decided on its `scopes`: a system user token can leave out a
    // permission that works (business_management). The calls below are the test.
    await recordTokenReport(state.workspaceId, tokenInfo, tokenInfoFailure);
    const grant: MetaGrant = {
      accessToken,
      unifiedLogin,
      tokenExpiresAt: tokenInfo?.expiresAt ?? null,
      metaLoginUserId: tokenInfo?.userId ?? null,
    };
    // Every account shared with the client business's system user: the ones
    // ticked in this login, but also any shared before (or under "all
    // current and future accounts"). Empty list → no_account; refused for
    // lack of permission → missing_permissions.
    const listed = (await requiring("business_management", () => getAssignedInstagramAccounts(accessToken))).map(
      (account) => account.id
    );
    const { here, elsewhere } = await connectionsOf(state.workspaceId, listed);
    const previouslyListed = await previouslyListedFor(grant.metaLoginUserId);
    await rememberListed(grant.metaLoginUserId, listed);
    const choice = chooseAccountsToConnect({ listed, here, elsewhere, previouslyListed });
    if (choice.kind === "none") return back("instagram=already_connected");
    if (choice.kind === "connect") {
      return back(await connectInstagramAccounts(state.workspaceId, accountLimit, grant, choice.accountIds));
    }

    // Ambiguous: the person picks which ones to connect, so an account nobody
    // chose is never connected (lib/instagram/pending-connection.ts).
    const response = NextResponse.redirect(`${baseUrl}/accounts/connect/select`);
    response.cookies.set(
      ...pendingConnectionCookie(
        sealPendingConnection({
          workspaceId: state.workspaceId,
          userId: session.user.id,
          accessToken,
          tokenExpiresAt: grant.tokenExpiresAt?.getTime() ?? null,
          metaLoginUserId: grant.metaLoginUserId,
        })
      )
    );
    return response;
  } catch (err) {
    return back(await connectionFailureCode(state.workspaceId, err));
  }
}

/**
 * Records, on every Unified login, what Meta's debug_token reported about the
 * token: type, validity, expiry, scopes and granular_scopes, and which
 * requested permissions its scopes leave out. Never the token. Shown in the
 * admin's Diagnostics (Operational Event Timeline).
 */
async function recordTokenReport(workspaceId: string, info: UnifiedTokenInfo | null, failure: string | null) {
  const report = info?.report;
  await prisma.operationalEvent
    .create({
      data: report
        ? {
            source: "SYSTEM",
            level: "INFO",
            workspaceId,
            message: `Instagram login: Meta's debug_token reports scopes: ${report.scopes.join(", ") || "(none)"}`,
            payload: { ...report, notInScopes: missingPermissions(report.scopes) },
          }
        : {
            source: "SYSTEM",
            level: "WARNING",
            workspaceId,
            message: "Instagram login: Meta's debug_token could not be read",
            payload: { reason: failure ?? "Unknown error" },
          },
    })
    .catch(() => {});
}
