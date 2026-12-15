import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockExchange } = vi.hoisted(() => ({
  mockPrisma: {
    workspaceMember: { findFirst: vi.fn() },
    workspace: { findUnique: vi.fn() },
    platformSettings: { findUnique: vi.fn() },
    instagramAccount: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
    },
    metaSystemUserAssets: { findUnique: vi.fn(), upsert: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockExchange: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "user" } })),
}));
vi.mock("@/lib/workspace-access", () => ({ canManageWorkspace: () => true }));
vi.mock("@/lib/instagram-accounts", () => ({
  canConnectInstagramAccount: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/meta/oauth", () => ({
  verifyOAuthState: () => ({ workspaceId: "workspace", ts: Date.now() }),
  exchangeCodeForToken: mockExchange,
  encryptToken: (value: string) => `enc:${value}`,
  decryptToken: (value: string) => value.replace(/^enc:/, ""),
}));

import { GET } from "../app/api/instagram/callback/route";
import { openPendingConnection, PENDING_CONNECTION_COOKIE } from "@/lib/instagram/pending-connection";

const fetchMock = vi.fn();
function respond(body: unknown) {
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status: 200 })
  );
}
function callback() {
  return GET(
    new NextRequest("https://app.test/api/instagram/callback?code=c&state=s")
  );
}
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
// Meta's answer to GET /{ig-id}/subscribed_apps after the subscription.
const CONFIRMED = { data: [{ id: "app", name: "App", subscribed_fields: ["comments", "messages", "messaging_postbacks"] }] };
// Instagram ids already connected to the workspace (simulated).
let workspaceAccounts: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  // Drop queued responses too, so one test's leftovers never feed the next.
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  mockPrisma.workspaceMember.findFirst.mockResolvedValue({ role: "OWNER" });
  mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 10 });
  // Platform default limit: none, unless a test sets one.
  mockPrisma.platformSettings.findUnique.mockResolvedValue({ defaultInstagramAccountLimit: null });
  workspaceAccounts = [];
  mockPrisma.instagramAccount.count.mockImplementation(async ({ where }: { where: { instagramId?: string; workspaceId: string } }) =>
    where.instagramId ? workspaceAccounts.filter((id) => id === where.instagramId).length : workspaceAccounts.length
  );
  mockPrisma.instagramAccount.create.mockImplementation(async ({ data }: { data: { instagramId: string } }) => {
    workspaceAccounts.push(data.instagramId);
    return data;
  });
  mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);
  // No account of Meta's list is connected anywhere, unless a test says so.
  mockPrisma.instagramAccount.findMany.mockResolvedValue([]);
  // No earlier login through this portfolio, unless a test says so.
  mockPrisma.metaSystemUserAssets.findUnique.mockResolvedValue(null);
  mockPrisma.metaSystemUserAssets.upsert.mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

describe("Instagram OAuth callback", () => {
  it("connects through Instagram Login exactly as before when Unified login is not configured", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "ig-secret");
    mockExchange.mockResolvedValue({ accessToken: "short", userId: "1" });
    respond({ access_token: "long", expires_in: 5184000 });
    respond({ id: "app-scoped", user_id: "ig1", username: "shop" });
    respond({ success: true });
    respond(CONFIRMED);

    const response = await callback();

    expect(response.headers.get("location")).toBe(
      "https://app.test/accounts?instagram=connected"
    );
    expect(urls()[0]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/access_token\?/);
    expect(urls()[1]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/me\?/);
    expect(urls()[2]).toMatch(/^https:\/\/graph\.instagram\.com\/v[\d.]+\/ig1\/subscribed_apps$/);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        instagramId: "ig1",
        accessToken: "enc:long",
        metaLogin: "INSTAGRAM",
        tokenExpiresAt: expect.any(Date),
      }),
    });
  });

  it("connects the one account a Unified login granted at once, on graph.facebook.com", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    respond({ data: { expires_at: 0, user_id: "122000000000001" } });
    respond({ data: [{ id: "ig1" }] });
    respond({ id: "ig1", username: "one" });
    respond({ success: true });
    respond(CONFIRMED);

    const response = await callback();

    expect(response.headers.get("location")).toBe(
      "https://app.test/accounts?instagram=connected"
    );
    expect(urls().every((url) => url.startsWith("https://graph.facebook.com/"))).toBe(true);
    expect(urls()[0]).toContain("/debug_token?");
    expect(urls()[0]).toContain("access_token=app%7Csecret");
    expect(urls()[1]).toContain("/me/assigned_instagram_accounts?");
    expect(urls()[2]).toContain("/ig1?");
    expect(urls()[2]).not.toContain("user_id");
    expect(urls()[3]).toMatch(/\/ig1\/subscribed_apps$/);
    // Then Meta is asked what it confirms for the account.
    expect(urls()[4]).toMatch(/\/ig1\/subscribed_apps\?access_token=suat$/);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        instagramId: "ig1",
        username: "one",
        accessToken: "enc:suat",
        metaLogin: "UNIFIED",
        // A token that never expires stores no expiry.
        tokenExpiresAt: null,
        webhookSubscribed: true,
        // Kept for Meta's data deletion / deauthorize callbacks.
        metaLoginUserId: "122000000000001",
        instagramScopedId: null,
        tokenInvalidAt: null,
      }),
    });
    expect(response.cookies.get(PENDING_CONNECTION_COOKIE)).toBeUndefined();
  });

  it("several accounts and no earlier list for this portfolio: connects none and asks which ones (Meta's list can hold more than was ticked)", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    respond({ data: { expires_at: 1_900_000_000, user_id: "122000000000001" } });
    respond({ data: [{ id: "ig1" }, { id: "ig2" }, { id: "ig3" }] });

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/accounts/connect/select");
    // Only debug_token and the list: no account read, subscribed or saved.
    expect(urls()).toHaveLength(2);
    expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
    expect(mockPrisma.instagramAccount.updateMany).not.toHaveBeenCalled();
    const cookie = response.cookies.get(PENDING_CONNECTION_COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/", maxAge: 900 });
    // The whole login goes through encryptToken (AES-GCM in the app; a marker here).
    expect(Buffer.from(cookie?.value ?? "", "base64url").toString("utf8")).toMatch(/^enc:/);
    expect(openPendingConnection(cookie?.value)).toMatchObject({
      workspaceId: "workspace",
      userId: "user",
      accessToken: "suat",
      tokenExpiresAt: 1_900_000_000 * 1000,
      metaLoginUserId: "122000000000001",
    });
    // Meta's list is kept for the next login through this portfolio.
    expect(mockPrisma.metaSystemUserAssets.upsert).toHaveBeenCalledWith({
      where: { metaLoginUserId: "122000000000001" },
      create: { metaLoginUserId: "122000000000001", instagramIds: ["ig1", "ig2", "ig3"] },
      update: { instagramIds: ["ig1", "ig2", "ig3"] },
    });
  });

  it("several accounts with an earlier list: connects at once only the one shared this time, without asking", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    // ig1 and ig3 were shared in an earlier login ("Compartilhado anteriormente").
    mockPrisma.metaSystemUserAssets.findUnique.mockResolvedValue({ metaLoginUserId: "122000000000001", instagramIds: ["ig1", "ig3"] });
    respond({ data: { expires_at: 0, user_id: "122000000000001" } });
    respond({ data: [{ id: "ig1" }, { id: "ig2" }, { id: "ig3" }] });
    respond({ id: "ig2", username: "two" });
    respond({ success: true });
    respond(CONFIRMED);

    const response = await callback();

    expect(response.headers.get("location")).toBe("https://app.test/accounts?instagram=connected");
    expect(workspaceAccounts).toEqual(["ig2"]);
    expect(urls().some((url) => /\/ig[13][?/]/.test(url))).toBe(false);
    expect(response.cookies.get(PENDING_CONNECTION_COOKIE)).toBeUndefined();
  });

  it("an account connected to another workspace is never connected or offered by another client's login", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    mockPrisma.instagramAccount.findMany.mockResolvedValue([{ instagramId: "ig_other", workspaceId: "another-client", provider: "META" }]);
    mockPrisma.metaSystemUserAssets.findUnique.mockResolvedValue({ metaLoginUserId: "122000000000001", instagramIds: [] });
    respond({ data: { expires_at: 0, user_id: "122000000000001" } });
    respond({ data: [{ id: "ig_other" }, { id: "ig_mine" }] });
    respond({ id: "ig_mine", username: "mine" });
    respond({ success: true });
    respond(CONFIRMED);

    expect((await callback()).headers.get("location")).toBe("https://app.test/accounts?instagram=connected");
    expect(workspaceAccounts).toEqual(["ig_mine"]);
    expect(urls().some((url) => url.includes("ig_other"))).toBe(false);

    // Only another client's account in Meta's list: nothing to connect.
    fetchMock.mockReset();
    respond({ data: { expires_at: 0, user_id: "122000000000001" } });
    respond({ data: [{ id: "ig_other" }] });
    expect((await callback()).headers.get("location")).toBe("https://app.test/accounts?instagram=already_connected");
    expect(urls()).toHaveLength(2);
  });

  it("moves an existing Instagram Login account to Unified login when it reconnects", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({ id: "row" });
    mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
    respond({ data: { expires_at: 1_900_000_000 } });
    respond({ data: [{ id: "ig1" }] });
    respond({ id: "ig1", username: "one" });
    respond({ success: true });
    respond(CONFIRMED);

    await callback();

    expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "row", workspaceId: "workspace", provider: "META" },
      data: expect.objectContaining({
        metaLogin: "UNIFIED",
        accessToken: "enc:suat",
        tokenExpiresAt: new Date(1_900_000_000 * 1000),
      }),
    });
  });

  describe("every way the login can end lands on Accounts with a code it explains (never an error page)", () => {
    const unified = () => {
      vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
      vi.stubEnv("META_APP_ID", "app");
      vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
      mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    };
    const location = (response: Response) => response.headers.get("location");

    it("cancel on Meta's dialog → denied, nothing asked of Meta", async () => {
      const response = await GET(new NextRequest("https://app.test/api/instagram/callback?error=access_denied&error_reason=user_denied&state=s"));
      expect(location(response)).toBe("https://app.test/accounts?instagram=denied");
      expect(mockExchange).not.toHaveBeenCalled();
    });

    const metaError = (code: number, message = "(#200) Permissions error") =>
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message, type: "OAuthException", code, fbtrace_id: "trace" } }), { status: 403 }));
    const events = () => mockPrisma.operationalEvent.create.mock.calls.map(([arg]) => arg.data);

    it("scopes without business_management but the calls work → connected (system user token, as before)", async () => {
      unified();
      // What a system user token's debug_token can report: business_management absent.
      respond({
        data: {
          type: "SYSTEM_USER",
          is_valid: true,
          expires_at: 0,
          user_id: "1",
          scopes: ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages", "public_profile"],
          granular_scopes: [
            { scope: "instagram_basic", target_ids: ["ig1"] },
            { scope: "instagram_manage_comments", target_ids: ["ig1"] },
          ],
        },
      });
      respond({ data: [{ id: "ig1" }] }); // assigned_instagram_accounts works (business_management)
      respond({ id: "ig1", username: "one" });
      respond({ success: true });
    respond(CONFIRMED);
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=connected");
      expect(urls().some((url) => url.includes("assigned_instagram_accounts"))).toBe(true);
      expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({ data: expect.objectContaining({ instagramId: "ig1" }) });
      // What debug_token reported goes to the admin's Diagnostics, without the token.
      const report = events().find((e) => e.message.startsWith("Instagram login: Meta's debug_token reports scopes"));
      expect(report).toMatchObject({
        source: "SYSTEM",
        level: "INFO",
        workspaceId: "workspace",
        message: "Instagram login: Meta's debug_token reports scopes: instagram_basic, instagram_manage_comments, instagram_manage_messages, public_profile",
        payload: {
          type: "SYSTEM_USER",
          isValid: true,
          scopes: ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages", "public_profile"],
          granularScopes: [
            { scope: "instagram_basic", target_ids: ["ig1"] },
            { scope: "instagram_manage_comments", target_ids: ["ig1"] },
          ],
          notInScopes: ["business_management"],
        },
      });
      expect(JSON.stringify(events())).not.toContain("suat");
    });

    it("debug_token unreadable → the connection goes on; the failure is in Diagnostics", async () => {
      unified();
      metaError(190, "Invalid OAuth access token");
      respond({ data: [{ id: "ig1" }] });
      respond({ id: "ig1", username: "one" });
      respond({ success: true });
    respond(CONFIRMED);
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=connected");
      expect(events()).toContainEqual(expect.objectContaining({ level: "WARNING", message: "Instagram login: Meta's debug_token could not be read" }));
    });

    it("the account list refused for lack of permission → missing_permissions naming business_management; nothing connected", async () => {
      unified();
      respond({ data: { expires_at: 0, user_id: "1", scopes: ["instagram_basic"] } });
      metaError(200, "(#200) Requires business_management permission to manage the object");
      const response = await callback();
      expect(location(response)).toBe("https://app.test/accounts?instagram=missing_permissions&missing=business_management");
      expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
      expect(events()).toContainEqual(
        expect.objectContaining({
          level: "ERROR",
          message: "Instagram connection refused by Meta: missing business_management",
          payload: { permission: "business_management", reason: expect.stringContaining("code=200") },
        })
      );
    });

    it("the account's details refused (code 10, or any 2xx code) → missing_permissions naming instagram_basic", async () => {
      for (const code of [10, 230, 299]) {
        fetchMock.mockReset();
        mockPrisma.instagramAccount.create.mockClear();
        unified();
        respond({ data: { expires_at: 0, user_id: "1" } });
        respond({ data: [{ id: "ig1" }] });
        metaError(code, "(#10) Application does not have permission for this action");
        expect(location(await callback()), String(code)).toBe("https://app.test/accounts?instagram=missing_permissions&missing=instagram_basic");
        expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
      }
    });

    it("another Meta error in an essential call (e.g. code 100) is not called a permission → failed", async () => {
      unified();
      respond({ data: { expires_at: 0, user_id: "1" } });
      respond({ data: [{ id: "ig1" }] });
      metaError(100, "Unsupported get request");
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=failed");
    });

    it("Instagram Login: the account refused for lack of permission → missing_permissions naming instagram_business_basic", async () => {
      vi.stubEnv("INSTAGRAM_APP_SECRET", "ig-secret");
      mockExchange.mockResolvedValue({ accessToken: "short", userId: "1" });
      respond({ access_token: "long", expires_in: 5184000 });
      metaError(10, "(#10) Application does not have permission for this action");
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=missing_permissions&missing=instagram_business_basic");
    });

    it("all permissions granted → connected", async () => {
      unified();
      respond({ data: { expires_at: 0, user_id: "1", scopes: ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages", "business_management", "public_profile"] } });
      respond({ data: [{ id: "ig1" }] });
      respond({ id: "ig1", username: "one" });
      respond({ success: true });
    respond(CONFIRMED);
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=connected");
    });

    it("Meta refuses the webhook subscription → connected, with the warning that automations cannot answer yet", async () => {
      unified();
      respond({ data: { expires_at: 0, user_id: "1" } });
      respond({ data: [{ id: "ig1" }] });
      respond({ id: "ig1", username: "one" });
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "(#200) Permissions error", code: 200 } }), { status: 403 }));
      respond({ data: [] });
      const response = await callback();
      expect(location(response)).toBe("https://app.test/accounts?instagram=connected&webhooks=off");
      expect(mockPrisma.instagramAccount.create).toHaveBeenCalledWith({ data: expect.objectContaining({ webhookSubscribed: false }) });
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          level: "ERROR",
          message: "Instagram notifications for @one: subscription failed",
          payload: expect.objectContaining({ subscribeError: expect.stringContaining("Permissions error"), confirmedFields: [] }),
        }),
      });
    });

    it("subscribed, and Meta's confirmation recorded in Diagnostics: every field, or the ones missing", async () => {
      unified();
      respond({ data: { expires_at: 0, user_id: "1" } });
      respond({ data: [{ id: "ig1" }] });
      respond({ id: "ig1", username: "one" });
      respond({ success: true });
      respond(CONFIRMED);
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=connected");
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          level: "INFO",
          message: "Instagram notifications for @one: Meta confirms comments, messages, messaging_postbacks",
          payload: expect.objectContaining({ instagramId: "ig1", requestedFields: ["comments", "messages", "messaging_postbacks"], missing: [] }),
        }),
      });

      // Meta lists this app with comments only: the record says what is missing.
      fetchMock.mockReset();
      mockPrisma.operationalEvent.create.mockClear();
      respond({ data: { expires_at: 0, user_id: "1" } });
      respond({ data: [{ id: "ig1" }] });
      respond({ id: "ig1", username: "one" });
      respond({ success: true });
      respond({ data: [{ id: "other-app", subscribed_fields: ["messages"] }, { id: "app", subscribed_fields: ["comments"] }] });
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=connected");
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          level: "WARNING",
          message: "Instagram notifications for @one: Meta does not confirm messages, messaging_postbacks",
          payload: expect.objectContaining({ confirmedFields: ["comments"], missing: ["messages", "messaging_postbacks"] }),
        }),
      });
    });

    it("a failure anywhere (Meta down, database error) → failed, Meta's text kept for the admin only", async () => {
      unified();
      mockExchange.mockRejectedValue(new Error("Token exchange failed: Invalid verification code format."));
      const response = await callback();
      expect(location(response)).toBe("https://app.test/accounts?instagram=failed");
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ payload: { reason: "Token exchange failed: Invalid verification code format." } }),
      });
      mockPrisma.workspaceMember.findFirst.mockRejectedValue(new Error("database is down"));
      expect(location(await callback())).toBe("https://app.test/accounts?instagram=failed");
    });
  });

  it("explains a Unified login that granted no Instagram account", async () => {
    vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
    vi.stubEnv("META_APP_ID", "app");
    vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
    mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
    respond({ data: { expires_at: 0, scopes: ["instagram_basic", "public_profile"] } });
    respond({ data: [] });

    const response = await callback();

    // A code the Accounts tab explains (professional account linked to a
    // Page, select it on the login screen), never Meta's raw text.
    expect(response.headers.get("location")).toMatch(/\/accounts\?instagram=no_account$/);
    expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
  });

  describe("account limit", () => {
    function unified(accountIds: string[]) {
      vi.stubEnv("META_LOGIN_CONFIG_ID", "config");
      vi.stubEnv("META_APP_ID", "app");
      vi.stubEnv("FACEBOOK_APP_SECRET", "secret");
      mockExchange.mockResolvedValue({ accessToken: "suat", userId: "" });
      respond({ data: { expires_at: 0, user_id: "122000000000001" } });
      respond({ data: accountIds.map((id) => ({ id })) });
      for (const id of accountIds) {
        respond({ id, username: id });
        respond({ success: true });
    respond(CONFIRMED);
      }
    }

    it("blocks a new account beyond the limit and says how many the plan allows", async () => {
      mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 1 });
      workspaceAccounts = ["ig_existing"];
      unified(["ig_new"]);
      const response = await callback();
      expect(response.headers.get("location")).toBe("https://app.test/accounts?instagram=limit&max=1&connected=0");
      expect(mockPrisma.instagramAccount.create).not.toHaveBeenCalled();
      // The webhook subscription for the refused account is never made.
      expect(urls().some((url) => url.includes("/ig_new/subscribed_apps"))).toBe(false);
    });

    it("the client's own limit wins over the platform default (both ways)", async () => {
      // Own 1 under a default of 5: blocked.
      mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 1 });
      mockPrisma.platformSettings.findUnique.mockResolvedValue({ defaultInstagramAccountLimit: 5 });
      workspaceAccounts = ["ig_existing"];
      unified(["ig_a"]);
      expect((await callback()).headers.get("location")).toBe("https://app.test/accounts?instagram=limit&max=1&connected=0");
      // Own 3 over a default of 1: allowed.
      fetchMock.mockReset();
      mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 3 });
      mockPrisma.platformSettings.findUnique.mockResolvedValue({ defaultInstagramAccountLimit: 1 });
      unified(["ig_b"]);
      expect((await callback()).headers.get("location")).toBe("https://app.test/accounts?instagram=connected");
      expect(workspaceAccounts).toEqual(["ig_existing", "ig_b"]);
    });

    it("always lets the client reconnect an account it already has", async () => {
      mockPrisma.workspace.findUnique.mockResolvedValue({ status: "ACTIVE", instagramAccountLimit: 1 });
      workspaceAccounts = ["ig_existing"];
      mockPrisma.instagramAccount.findUnique.mockResolvedValue({ id: "row", workspaceId: "workspace", provider: "META" });
      mockPrisma.instagramAccount.updateMany.mockResolvedValue({ count: 1 });
      unified(["ig_existing"]);
      const response = await callback();
      expect(response.headers.get("location")).toBe("https://app.test/accounts?instagram=connected");
      expect(mockPrisma.instagramAccount.updateMany).toHaveBeenCalled();
    });

    it("a client that is not ACTIVE cannot connect accounts", async () => {
      for (const status of ["PENDING_APPROVAL", "REJECTED", "DISABLED"]) {
        mockPrisma.workspace.findUnique.mockResolvedValue({ status, instagramAccountLimit: 5 });
        const response = await callback();
        expect(response.headers.get("location")).toBe("https://app.test/accounts?instagram=forbidden");
      }
      expect(mockExchange).not.toHaveBeenCalled();
    });
  });
});
