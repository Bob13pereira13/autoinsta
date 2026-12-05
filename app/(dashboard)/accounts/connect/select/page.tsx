import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { buttonClass } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { prisma } from "@/lib/db/client";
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
 * business's system user (lib/instagram/pending-connection.ts).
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

  const [known, connectedCount] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: { instagramId: { in: granted.map((account) => account.id) } },
      select: { instagramId: true, workspaceId: true, provider: true },
    }),
    prisma.instagramAccount.count({ where: { workspaceId: pending.workspaceId } }),
  ]);
  const stateOf = (id: string) => {
    const row = known.find((account) => account.instagramId === id);
    if (!row) return "new" as const;
    return row.workspaceId === pending.workspaceId && row.provider === "META" ? ("here" as const) : ("elsewhere" as const);
  };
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
            {granted.map((account) => {
              const state = stateOf(account.id);
              const description =
                state === "here"
                  ? t("Already connected here. Keep it ticked to renew its access.")
                  : state === "elsewhere"
                    ? t("Connected to another workspace. Disconnect it there first.")
                    : null;
              return (
                <label key={account.id} className="choice">
                  <input
                    type="checkbox"
                    name="account"
                    value={account.id}
                    defaultChecked={state === "here"}
                    disabled={state === "elsewhere"}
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
