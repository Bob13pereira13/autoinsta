import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockAuth } = vi.hoisted(() => ({
  mockPrisma: {
    workspaceMember: { findFirst: vi.fn() },
    workspace: { findUnique: vi.fn() },
    platformSettings: { findUnique: vi.fn() },
    instagramAccount: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
    },
    operationalEvent: { create: vi.fn() },
  },
  mockAuth: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/workspace-access", () => ({ canManageWorkspace: (role: string) => role !== "MEMBER" }));
vi.mock("@/lib/instagram-accounts", () => ({
  canConnectInstagramAccount: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/meta/oauth", () => ({
  encryptToken: (value: string) => `enc:${value}`,
  decryptToken: (value: string) => {
    if (!value.startsWith("enc:")) throw new Error("bad ciphertext");
    return value.slice(4);
  },
}));

import { POST } from "../app/api/instagram/connect/select/route";
import { PENDING_CONNECTION_COOKIE, sealPendingConnection } from "@/lib/instagram/pending-connection";

const fetchMock = vi.fn();
function respond(body: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
}
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
const CONFIRMED = { data: [{ id: "app", name: "App", subscribed_fields: ["comments", "messages", "messaging_postbacks"] }] };
/** Meta's answers for connecting one account: details, subscription, confirmation. */
function connects(id: string) {
  respond({ id, username: `user_${id}` });
  respond({ success: true });
  respond(CONFIRMED);
}

const pendingLogin = (overrides: Partial<Parameters<typeof sealPendingConnection>[0]> = {}, now?: number) =>
  sealPendingConnection(
    {
      workspaceId: "workspace",
      userId: "user",
      accessToken: "suat",
      tokenExpiresAt: null,
      metaLoginUserId: "122000000000001",
      ...overrides,
    },
    now
  );

function submit(ticked: string[], cookie: string | null = pendingLogin()) {
  const body = new URLSearchParams(ticked.map((id) => ["account", id]));
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  if (cookie !== null) headers.set("cookie", `${PENDING_CONNECTION_COOKIE}=${cookie}`);
  return POST(new NextRequest("https://app.test/api/instagram/connect/select", { method: "POST", body, headers }));
}
const location = (response: Response) => response.headers.get("location");
const cleared = (response: Awaited<ReturnType<typeof POST>>) => response.cookies.get(PENDING_CONNECTION_COOKIE)?.maxAge === 0;

let workspaceAccounts: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
  vi.stubEnv("META_APP_ID", "app");
  vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
  mockAuth.mockResolvedValue({ user: { id: "user" } });
  mockPrisma.workspaceMember.findFirst.mockResolvedValue({ role: "OWNER" });
  mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: null });
  mockPrisma.platformSettings.findUnique.mockResolvedValue({ defaultInstagramAccountLimit: null });
  workspaceAccounts = [];
  mockPrisma.instagramAccount.count.mockImplementation(async ({ where }: { where: { instagramId?: string } }) =>
    where.instagramId ? workspaceAccounts.filter((id) => id === where.instagramId).length : workspaceAccounts.length
  );
  mockPrisma.instagramAccount.create.mockImplementation(async ({ data }: { data: { instagramId: string } }) => {
    workspaceAccounts.push(data.instagramId);
    return data;
  });
  mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);
  mockPrisma.operationalEvent.create.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

describe("choosing which accounts of a Unified login to connect", () => {
  it("connects only the ticked accounts, not everything Meta lists", async () => {
    respond({ data: [{ id: "ig1" }, { id: "ig2" }, { id: "ig3" }] });
    connects("ig2");

    const response = await submit(["ig2"]);

    expect(response.status).toBe(303);
    expect(location(response)).toBe("https://app.test/accounts?instagram=connected");
    expect(workspaceAccounts).toEqual(["ig2"]);
    expect(urls()[0]).toContain("/me/assigned_instagram_accounts?");
    expect(urls().some((url) => url.includes("/ig1") || url.includes("/ig3"))).toBe(false);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        instagramId: "ig2",
        workspaceId: "workspace",
        accessToken: "enc:suat",
        metaLogin: "UNIFIED",
        tokenExpiresAt: null,
        metaLoginUserId: "122000000000001",
      }),
    });
    // Done: the pending login is gone.
    expect(cleared(response)).toBe(true);
  });

  it("keeps the token's expiry from the login", async () => {
    respond({ data: [{ id: "ig1" }, { id: "ig2" }] });
    connects("ig1");
    await submit(["ig1"], pendingLogin({ tokenExpiresAt: 1_900_000_000_000 }));
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tokenExpiresAt: new Date(1_900_000_000_000) }),
    });
  });

  it("ignores an account the login did not grant, whatever the form says", async () => {
    respond({ data: [{ id: "ig1" }, { id: "ig2" }] });
    connects("ig1");
    expect(location(await submit(["ig9", "ig1"]))).toBe("https://app.test/accounts?instagram=connected");
    expect(workspaceAccounts).toEqual(["ig1"]);

    fetchMock.mockReset();
    respond({ data: [{ id: "ig1" }, { id: "ig2" }] });
    expect(location(await submit(["ig9"]))).toBe("https://app.test/accounts?instagram=invalid");
    expect(workspaceAccounts).toEqual(["ig1"]);
  });

  it("nothing ticked → back to the list, which stays available", async () => {
    const response = await submit([]);
    expect(location(response)).toBe("https://app.test/accounts/connect/select?none=1");
    expect(cleared(response)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no pending login, an expired or altered one, or another person's → invalid; Meta is never asked", async () => {
    const sixteenMinutesAgo = Date.now() - 16 * 60 * 1000;
    for (const cookie of [null, pendingLogin({}, sixteenMinutesAgo), "not-a-login", pendingLogin({ userId: "someone-else" })]) {
      const response = await submit(["ig1"], cookie);
      expect(location(response), String(cookie)).toBe("https://app.test/accounts?instagram=invalid");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
  });

  it("signed out → sign-in; a member who cannot manage the workspace → forbidden", async () => {
    mockAuth.mockResolvedValueOnce(null);
    expect(location(await submit(["ig1"]))).toBe("https://app.test/login");
    mockPrisma.workspaceMember.findFirst.mockResolvedValueOnce({ role: "MEMBER" });
    expect(location(await submit(["ig1"]))).toBe("https://app.test/accounts?instagram=forbidden");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a client that is not ACTIVE connects nothing", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({ status: "DISABLED", instagramAccountLimit: 5 });
    expect(location(await submit(["ig1"]))).toBe("https://app.test/accounts?instagram=forbidden");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Meta refusing the list for lack of permission → missing_permissions", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "(#200) Requires business_management permission", code: 200 } }), { status: 403 })
    );
    expect(location(await submit(["ig1"]))).toBe("https://app.test/accounts?instagram=missing_permissions&missing=business_management");
  });

  describe("account limit", () => {
    it("connects up to the limit and reports the rest", async () => {
      mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 2 });
      workspaceAccounts = ["ig_existing"];
      respond({ data: [{ id: "ig_a" }, { id: "ig_b" }, { id: "ig_c" }] });
      connects("ig_a");
      respond({ id: "ig_b", username: "b" });
      const response = await submit(["ig_a", "ig_b"]);
      expect(location(response)).toBe("https://app.test/accounts?instagram=limit&max=2&connected=1");
      expect(workspaceAccounts).toEqual(["ig_existing", "ig_a"]);
    });

    it("without a limit connects every ticked account", async () => {
      workspaceAccounts = ["ig_existing"];
      respond({ data: [{ id: "ig_a" }, { id: "ig_b" }, { id: "ig_c" }, { id: "ig_d" }] });
      connects("ig_a");
      connects("ig_b");
      connects("ig_c");
      expect(location(await submit(["ig_a", "ig_b", "ig_c"]))).toBe("https://app.test/accounts?instagram=connected");
      expect(workspaceAccounts).toEqual(["ig_existing", "ig_a", "ig_b", "ig_c"]);
    });

    it("a numeric platform default blocks a client that follows the default", async () => {
      mockPrisma.platformSettings.findUnique.mockResolvedValue({ defaultInstagramAccountLimit: 2 });
      workspaceAccounts = ["ig_existing"];
      respond({ data: [{ id: "ig_a" }, { id: "ig_b" }] });
      connects("ig_a");
      respond({ id: "ig_b", username: "b" });
      expect(location(await submit(["ig_a", "ig_b"]))).toBe("https://app.test/accounts?instagram=limit&max=2&connected=1");
      expect(workspaceAccounts).toEqual(["ig_existing", "ig_a"]);
    });
  });
});
