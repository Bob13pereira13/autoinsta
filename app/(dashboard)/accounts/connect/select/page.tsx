import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { buttonClass } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { prisma } from "@/lib/db/client";
import { connectionsOf } from "@/lib/instagram/connect-choice";
import { getI18n } from "@/lib/i18n/server";
import { connectableWorkspaceLimit, connectionFailureCode } from "@/lib/instagram/connect-accounts";
import { PENDING_CONNECTION_COOKIE, resolvePendingConnection } from "@/lib/instagram/pending-connection";
import { getAssignedInstagramAccounts } from "@/lib/meta/client";
import { requiring } from "@/lib/meta/permission-errors";

/**
 * After a Unified login that granted several Instagram accounts: the person
 * ticks the ones to connect, and only those are connected
 * (app/api/instagram/connect/select). Meta's list can hold more than was
 * ticked on its screen, because it has every account assigned to the client
 * business's system user (lib/instagram/pending-connection.ts). Accounts
 * connected to another workspace are left out: one client never sees another's.
 */
export default async function SelectInstagramAccountsPage({
  searchParams,
}: {
  searchParams: Promise<{ none?: string }>;
}) {
  const { t } = await getI18n();
  const access = await resolvePendingConnection((await cookies()).get(PENDING_CONNECTION_COOKIE)?.value);
  if (!access.ok) {
    redirect(access.reason === "login" ? "/login" : `/accounts?instagram=${access.reason}`);
  }
  const { pending } = access;

  let granted: { id: string; username?: string }[] = [];
  let failure: string | null = null;
  try {
    granted = await requiring("business_management", () => getAssignedInstagramAccounts(pending.accessToken));
  } catch (err) {
    failure = await connectionFailureCode(pending.workspaceId, err);
  }
  // redirect() throws, so it stays out of the try.
  if (failure) redirect(`/accounts?${failure}`);

  const accountLimit = await connectableWorkspaceLimit(pending.workspaceId);
  if (accountLimit === false) redirect("/accounts?instagram=forbidden");

  const { here, elsewhere } = await connectionsOf(
    pending.workspaceId,
    granted.map((account) => account.id)
  );
  const offered = granted.filter((account) => !elsewhere.has(account.id));
  if (!offered.length) redirect("/accounts?instagram=already_connected");
  const connectedCount = await prisma.instagramAccount.count({ where: { workspaceId: pending.workspaceId } });
  const { none } = await searchParams;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader
        title={t("Choose the Instagram accounts to connect")}
        description={t("Meta gave access to more than one Instagram account. Only the accounts you tick here are connected.")}
      />

      {none && <Alert tone="warning">{t("Tick at least one account to connect.")}</Alert>}
      {accountLimit !== null && (
        <Alert tone="info">{t("Your plan allows {max} Instagram accounts, and {count} are connected.", { max: accountLimit, count: connectedCount })}</Alert>
      )}

      <form method="post" action="/api/instagram/connect/select" className="space-y-6">
        <section className="card space-y-3 p-5 sm:p-6" aria-labelledby="accounts-title">
          <h2 id="accounts-title" className="title-section">
            {t("Instagram accounts")}
          </h2>
          <div role="group" aria-labelledby="accounts-title" className="grid gap-2">
            {offered.map((account) => {
              const connectedHere = here.has(account.id);
              const description = connectedHere ? t("Already connected here. Keep it ticked to renew its access.") : null;
              return (
                <label key={account.id} className="choice">
                  <input
                    type="checkbox"
                    name="account"
                    value={account.id}
                    defaultChecked={connectedHere}
                    aria-describedby={description ? `account-${account.id}-desc` : undefined}
                    className="choice-mark"
                  />
                  <span className="min-w-0">
                    <span className="choice-title">{account.username ? `@${account.username}` : account.id}</span>
                    {description && (
                      <span id={`account-${account.id}-desc`} className="choice-desc">
                        {description}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={buttonClass("primary")}>
            {t("Connect selected accounts")}
          </button>
          <Link href="/accounts" className={buttonClass("secondary")}>
            {t("Cancel")}
          </Link>
        </div>
      </form>
    </div>
  );
}
