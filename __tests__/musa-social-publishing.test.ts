import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getAccounts } from "@/app/api/integrations/musa/v1/social/accounts/route";
import { DELETE as deleteAccount } from "@/app/api/integrations/musa/v1/social/accounts/[accountId]/route";
import { GET as getCreator } from "@/app/api/integrations/musa/v1/social/accounts/[accountId]/creator-info/route";
import { POST as connect } from "@/app/api/integrations/musa/v1/social/connect/route";
import { GET, PUT } from "@/app/api/integrations/musa/v1/social/publications/[publicationId]/route";
import type { MusaSocialPublication, Prisma } from "@/app/generated/prisma/client";
import { hashMusaCredential } from "@/lib/integrations/musa/auth";
import { encryptToken } from "@/lib/meta/oauth";

const db = vi.hoisted(() => ({
  musaSocialPublication: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  musaConnection: { findUnique: vi.fn() }, workspaceMember: { findUnique: vi.fn() }, instagramAccount: { findMany: vi.fn() },
  workspace: { findUnique: vi.fn() }, zernioConnection: { findUnique: vi.fn() },
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));

const client = { workspaceId: "cmiw3k9x20001qz7h4f8d2a6b", businessId: "4000d236-6a14-4144-8cad-f8f4b674f9e7", token: "musa_" + "a".repeat(43) };
const other = { workspaceId: "cmj5t8r1u0002ab9kx3n7e5vw", businessId: "5c8f3b1e-2d74-4f0a-9b36-7e1d2c3b4a5f", token: "musa_" + "b".repeat(43) };
const publicationId = "a3cb8ef2-82fb-48bd-8062-1912dd93c003";
const profileId = "3425517c5b895ea764163a71";
const otherProfile = "b7d1f0a2c3e4958677a1b2c3";
const facebookId = "760c7183dd04a87f825b8725";
const tiktokId = "ec8908b37682284b6d841b87";
const pageId = "775431365121589";
const tiktokUser = "tiktok-native-id";
const remoteId = "4d504d2b33b3f8f3d66e7161";
const foreignAccount = "a09e498f6db34eb15284e68d";
const vendorKey = "fixture-only-zernio-api-key";
const otherKey = "fixture-only-other-zernio-key";
const returnUrl = "https://musa.example.test/api/integrations/social/callback?negocio=cliente&red=facebook";
const consentUrl = "https://www.facebook.com/v21.0/dialog/oauth?client_id=1";
const connectionsUrl = "https://api.zernio.com/v2/connections";
const route = { params: Promise.resolve({ publicationId }) };
const outgoing = vi.fn<typeof fetch>();
const facebookPayload = {
  connectionId: profileId, platform: "facebook", accountId: facebookId, identity: pageId, caption: "",
  format: "reel", mediaItems: [{ type: "video", url: "https://media.example.test/clip.mp4?signature=fixture" }],
  scheduledFor: new Date(Date.now() - 60_000).toISOString(),
};
const tikTokPayload = { ...facebookPayload, platform: "tiktok", accountId: tiktokId, identity: tiktokUser, tiktok: {
  privacyLevel: "PUBLIC_TO_EVERYONE", allowComment: false, allowDuet: false, allowStitch: false,
  contentPreviewConfirmed: true, expressConsentGiven: true, commercialContentType: "none",
} };
const photo = (name: string) => ({ type: "image", url: `https://media.example.test/${name}.jpg` });
// Zernio joins the person who connected a Page and the Page itself in `platformUserId`.
const facebookAccount = { _id: facebookId, platform: "facebook", profileId: { _id: profileId },
  platformUserId: "100000000000000001:page:" + pageId, username: "fb-user", isActive: true };
const tiktokAccount = { _id: tiktokId, platform: "tiktok", profileId, platformUserId: tiktokUser, username: "cocinando", isActive: true };
const creator = {
  creator: { canPostMore: true }, privacyLevels: [{ value: "PUBLIC_TO_EVERYONE" }, { value: "MUTUAL_FOLLOW_FRIENDS" },
    { value: "SELF_ONLY" }],
  postingLimits: { maxVideoDurationSec: 120, interactionSettings: {
    allow_comment: { enabled: true }, allow_duet: { enabled: false }, allow_stitch: { enabled: false },
  } },
  commercialContentTypes: [{ value: "none" }, { value: "brand_organic" }],
};

type Row = MusaSocialPublication;
type FindArgs = { where: Prisma.MusaSocialPublicationWhereInput };
type UpdateArgs = FindArgs & { data: Partial<Row> };
let row: Row | undefined;
let connections: Record<string, unknown>[];
let keys: Record<string, string>;
let mockRemotePost: ReturnType<typeof providerPost>;
let profiles: { _id: string; externalId: string | null }[];
let accounts: Record<string, unknown>[];
let pages: { id: string; name: string }[];

function providerPost(platform = "facebook", accountId = facebookId, status = "pending", platformPostId: string | null = null,
  platformPostUrl: string | null = null) {
  return { post: { _id: remoteId, platforms: [{ platform, accountId: { _id: accountId },
    status, platformPostId, platformPostUrl }] } };
}

function request(method = "GET", body?: unknown, caller = client) {
  return new Request("https://bridge.example.test/api/social", { method,
    headers: { Authorization: "Bearer " + caller.token, "X-Musa-Business-Id": caller.businessId },
    body: body === undefined ? undefined : JSON.stringify(body) });
}

function account(accountId: string) {
  return { params: Promise.resolve({ accountId }) };
}

function matches(where: Prisma.MusaSocialPublicationWhereInput) {
  if (!row) return false;
  const tick = Date.now();
  return row.publicationId === where.publicationId && row.workspaceId === where.workspaceId &&
    (where.status === undefined || row.status === where.status) &&
    (where.leaseToken === undefined || row.leaseToken === where.leaseToken) &&
    (where.providerPostId === undefined || row.providerPostId === where.providerPostId) &&
    (where.updatedAt === undefined || row.updatedAt === where.updatedAt) &&
    (!where.AND || (row.leaseUntil?.getTime() ?? 0) <= tick && (row.nextAttemptAt?.getTime() ?? 0) <= tick);
}

async function provider(input: string | URL | Request, init?: RequestInit) {
  if (String(input) === connectionsUrl)
    return Response.json({ status: "awaiting_authorization", accountIds: [], authUrl: consentUrl }, { status: 201 });
  const { pathname: path, searchParams } = new URL(String(input));
  if (path === "/api/v1/profiles" && init?.method === "POST") {
    const { externalId } = JSON.parse(String(init.body));
    profiles.push({ _id: profileId, externalId });
    return Response.json({ message: "Profile created", profile: { _id: profileId, externalId } }, { status: 201 });
  }
  if (path === "/api/v1/profiles") return Response.json({ profiles });
  if (path === "/api/v1/accounts") return Response.json({ accounts: accounts.filter(item =>
    JSON.stringify(item.profileId).includes(String(searchParams.get("profileId")))) });
  if (path === "/api/v1/accounts/" + facebookId && init?.method === "DELETE") return Response.json({ message: "Disconnected" });
  if (path.endsWith("/health")) {
    const accountId = path.split("/")[4];
    return Response.json({ accountId, platform: accountId === facebookId ? "facebook" : "tiktok",
      status: "healthy", tokenStatus: { valid: true }, permissions: { canPost: true } });
  }
  if (path.endsWith("/facebook-page")) return Response.json({ selectedPageId: pageId, pages });
  if (path.endsWith("/creator-info")) return Response.json(creator);
  if (path === "/api/v1/posts" || path === "/api/v1/posts/" + remoteId) return Response.json(mockRemotePost);
  throw new Error("Unexpected fixture endpoint: " + path);
}

function calls(method: string, path: string) {
  return outgoing.mock.calls.filter(([target, options]) => new URL(String(target)).pathname === "/api/v1" + path && options?.method === method);
}

function connectionRequests() {
  return outgoing.mock.calls.filter(([target]) => String(target) === connectionsUrl)
    .map(([, options]) => ({ method: options?.method, ...JSON.parse(String(options?.body)) }));
}

function answerConnection(body: unknown, status = 201) {
  outgoing.mockImplementation(async (input, init) => String(input) === connectionsUrl
    ? Response.json(body, { status }) : provider(input, init));
}

function upstreamPosts() {
  return calls("POST", "/posts");
}

function releaseDelay() {
  if (!row) throw new Error("Expected receipt");
  row.nextAttemptAt = null;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  row = undefined;
  connections = [client, other].map(({ workspaceId, businessId, token }) => ({ id: "grant-" + workspaceId, workspaceId, businessId,
    grantedByUserId: "admin", allowedAccountIds: ["instagram"], tokenHash: hashMusaCredential(token), revokedAt: null }));
  profiles = [{ _id: otherProfile, externalId: other.workspaceId }, { _id: profileId, externalId: client.workspaceId }];
  accounts = [facebookAccount, tiktokAccount,
    { ...tiktokAccount, _id: foreignAccount, profileId: otherProfile, username: "another-client" }];
  pages = [{ id: "15", name: "Unrelated Page" }, { id: pageId, name: "Cocinando IA" }];
  mockRemotePost = providerPost();
  vi.stubEnv("ENCRYPTION_KEY", "1".repeat(64));
  keys = { [client.workspaceId]: encryptToken(vendorKey), [other.workspaceId]: encryptToken(otherKey) };
  vi.stubGlobal("fetch", outgoing);
  outgoing.mockReset().mockImplementation(provider);
  db.musaConnection.findUnique.mockImplementation(async ({ where }) => connections.find(item => item.tokenHash === where.tokenHash) ?? null);
  db.workspaceMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  db.instagramAccount.findMany.mockResolvedValue([{ id: "instagram" }]);
  db.workspace.findUnique.mockImplementation(async ({ where }) => ({ id: where.id, name: "Workspace" }));
  db.zernioConnection.findUnique.mockImplementation(async ({ where }) =>
    keys[where.workspaceId] ? { apiKey: keys[where.workspaceId] } : null);
  db.musaSocialPublication.findFirst.mockImplementation(async ({ where }: FindArgs) => matches(where) ? { ...row } : null);
  db.musaSocialPublication.create.mockImplementation(async ({ data }: { data: Partial<Row> }) => {
    if (row) throw { code: "P2002" };
    row = { status: "processing", providerPostId: null, providerScheduledAt: null, attemptStartedAt: null,
      nextAttemptAt: null, leaseToken: null, leaseUntil: null, mediaId: null, permalink: null, errorCode: null,
      createdAt: new Date(), updatedAt: new Date(), ...data } as Row;
    return { ...row };
  });
  db.musaSocialPublication.updateMany.mockImplementation(async ({ where, data }: UpdateArgs) => {
    if (!matches(where)) return { count: 0 };
    row = { ...row, ...data, updatedAt: new Date() } as Row;
    return { count: 1 };
  });
});

describe("Who can use the social endpoints", () => {
  const everyRoute = (caller = client) => Promise.all([
    getAccounts(request("GET", undefined, caller)), getCreator(request("GET", undefined, caller), account(tiktokId)),
    connect(request("POST", { platform: "facebook", businessName: "Cliente de prueba", redirectUrl: returnUrl }, caller)),
    deleteAccount(request("DELETE", undefined, caller), account(facebookId)),
    GET(request("GET", undefined, caller), route), PUT(request("PUT", facebookPayload, caller), route),
  ]);

  it.each<[string, () => typeof client | void]>([
    ["the token is not a MUSA connection", () => ({ ...client, token: "test-only-bridge-token-musa-social-0001" })],
    ["the token belongs to another client", () => ({ ...client, token: other.token })],
    ["MUSA was disconnected", () => { connections[0].revokedAt = new Date(); }],
    ["whoever authorized MUSA left the workspace", () => { db.workspaceMember.findUnique.mockResolvedValue(null); }],
    ["the authorized Instagram account is gone", () => { db.instagramAccount.findMany.mockResolvedValue([]); }],
  ])("answers 401 on every endpoint when %s", async (_reason, prepare) => {
    const caller = prepare() ?? client;
    expect((await everyRoute(caller)).map(response => response.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(outgoing).not.toHaveBeenCalled();
    expect(row).toBeUndefined();
  });

  it("asks for the workspace's own Zernio key instead of borrowing another client's", async () => {
    delete keys[client.workspaceId];
    for (const response of await everyRoute()) {
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("ZERNIO_KEY_REQUIRED");
    }
    expect(outgoing).not.toHaveBeenCalled();
    expect(row).toBeUndefined();
  });

  it.each([["client", client, vendorKey], ["other client", other, otherKey]])("calls Zernio with the key of the %s", async (_name, caller, key) => {
    expect((await getAccounts(request("GET", undefined, caller))).status).toBe(200);
    expect(outgoing.mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of outgoing.mock.calls) expect(options?.headers).toMatchObject({ Authorization: "Bearer " + key });
  });

  it("keeps a client's accounts and receipts from another workspace that claims the same business", async () => {
    expect((await PUT(request("PUT", facebookPayload), route)).status).toBe(200);
    connections[1].businessId = client.businessId;
    const impostor = { ...other, businessId: client.businessId };
    expect(await (await getAccounts(request("GET", undefined, impostor))).json()).toMatchObject({
      connectionId: otherProfile, accounts: [{ id: foreignAccount }] });
    expect((await GET(request("GET", undefined, impostor), route)).status).toBe(404);
    expect((await deleteAccount(request("DELETE", undefined, impostor), account(facebookId))).status).toBe(200);
    expect(calls("DELETE", "/accounts/" + facebookId)).toHaveLength(0);
  });
});

describe("MUSA social connections, one Zernio profile per client", () => {
  it("lists the accounts of the client's own profile with the identity MUSA has to pin", async () => {
    const response = await getAccounts(request());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ version: 1, connectionId: profileId, accounts: [
      { id: facebookId, platform: "facebook", identity: pageId, username: "Cocinando IA", canPublish: true },
      { id: tiktokId, platform: "tiktok", identity: tiktokUser, username: "cocinando", canPublish: true },
    ] });
    expect(outgoing.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
  });

  it("gives a client without a profile nothing, even if the provider ignores the filter", async () => {
    profiles = [{ _id: otherProfile, externalId: other.workspaceId }, { _id: profileId, externalId: null }];
    expect(await (await getAccounts(request())).json()).toEqual({ version: 1, connectionId: null, accounts: [] });
    expect(calls("GET", "/accounts")).toHaveLength(0);
  });

  it("reports an account whose Page is no longer available as unable to publish", async () => {
    pages = [{ id: "15", name: "Unrelated Page" }];
    accounts = [facebookAccount];
    expect(await (await getAccounts(request())).json()).toEqual({ version: 1, connectionId: profileId, accounts: [
      { id: facebookId, platform: "facebook", identity: pageId, username: "fb-user", canPublish: false },
    ] });
  });

  it.each([
    ["an empty username", { username: "", displayName: "Cocinando IA" }, "Cocinando IA"],
    ["no display name", { username: "cocinando" }, "cocinando"],
  ])("keeps an account with %s", async (_case, names, username) => {
    accounts = [{ ...tiktokAccount, ...names }];
    expect(await (await getAccounts(request())).json()).toMatchObject({ accounts: [{ id: tiktokId, username, canPublish: true }] });
  });

  it("names the fields of an account it cannot read, without their values", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    accounts = [{ ...facebookAccount, isActive: "private-value" }, { ...tiktokAccount, platform: "instagram", isActive: null }];
    expect(await (await getAccounts(request())).json()).toEqual({ version: 1, connectionId: profileId, accounts: [] });
    expect(warn.mock.calls).toEqual([["musa_social_account_unreadable", { platform: "facebook", fields: ["isActive"] }]]);
  });

  it("lists a healthy TikTok when Facebook cannot confirm its Page", async () => {
    outgoing.mockImplementation(async (input, init) => String(input).endsWith("/facebook-page")
      ? Response.json({}, { status: 502 }) : provider(input, init));
    expect(await (await getAccounts(request())).json()).toEqual({ version: 1, connectionId: profileId, accounts: [
      { id: tiktokId, platform: "tiktok", identity: tiktokUser, username: "cocinando", canPublish: true },
    ] });
  });

  it("creates the client's profile once and asks only to publish and to see the Pages of a portfolio", async () => {
    profiles = [];
    accounts = [];
    const body = { platform: "facebook", businessName: "Cliente de prueba", redirectUrl: returnUrl };
    const response = await connect(request("POST", body));
    expect(await response.json()).toEqual({ version: 1, authUrl: consentUrl });
    const [[, creation]] = calls("POST", "/profiles");
    expect(JSON.parse(String(creation?.body))).toEqual({ name: "Cliente de prueba (4f8d2a6b)", externalId: client.workspaceId });
    expect(connectionRequests()).toEqual([{ method: "POST", platform: "facebook", profileId, redirectUrl: returnUrl,
      scopes: ["posting", "portfolio"], hostedSelection: true, singleSelection: true }]);

    expect((await connect(request("POST", body))).status).toBe(200);
    expect(calls("POST", "/profiles")).toHaveLength(1);
  });

  it("uses the profile a simultaneous request created first", async () => {
    profiles = [];
    outgoing.mockImplementation(async (input, init) => {
      if (init?.method !== "POST" || String(input) === connectionsUrl) return provider(input, init);
      profiles.push({ _id: profileId, externalId: client.workspaceId });
      return Response.json({ code: "profile_external_id_conflict" }, { status: 409 });
    });
    const response = await connect(request("POST", { platform: "tiktok", businessName: "Cliente de prueba", redirectUrl: returnUrl }));
    expect(await response.json()).toEqual({ version: 1, authUrl: consentUrl });
    expect(connectionRequests()).toMatchObject([{ platform: "tiktok", profileId, scopes: ["posting"] }]);
  });

  it("renews the connected account instead of adding a second one for the network", async () => {
    await connect(request("POST", { platform: "facebook", businessName: "Cliente de prueba", redirectUrl: returnUrl }));
    expect(connectionRequests()).toMatchObject([{ platform: "facebook", reconnectAccountId: facebookId }]);
  });

  it("needs no consent address when the provider restores the account by itself", async () => {
    answerConnection({ status: "connected", accountIds: [facebookId] });
    const response = await connect(request("POST", { platform: "facebook", businessName: "Cliente de prueba", redirectUrl: returnUrl }));
    expect(await response.json()).toEqual({ version: 1, authUrl: null });
  });

  it("explains a paid account and rejects an unusable return or consent address", async () => {
    const body = { platform: "facebook", businessName: "Cliente de prueba", redirectUrl: returnUrl };
    expect((await connect(request("POST", { ...body, redirectUrl: "http://musa.example.test/" }))).status).toBe(400);
    expect((await connect(request("POST", { ...body, platform: "instagram" }))).status).toBe(400);
    expect(outgoing).not.toHaveBeenCalled();

    answerConnection({ error: { code: "payment_required" } }, 402);
    const paid = await connect(request("POST", body));
    expect(paid.status).toBe(402);
    expect((await paid.json()).error.code).toBe("PROVIDER_PAYMENT_REQUIRED");

    for (const answer of [{ status: "awaiting_authorization", authUrl: "javascript:alert(1)" }, { status: "awaiting_authorization" },
      { status: "failed", authUrl: consentUrl }]) {
      answerConnection(answer);
      expect((await connect(request("POST", body))).status).toBe(503);
    }
  });

  it("disconnects only accounts of the client, and repeating it is harmless", async () => {
    expect(await (await deleteAccount(request("DELETE"), account(facebookId))).json()).toEqual({ version: 1, disconnected: true });
    const [[target]] = calls("DELETE", "/accounts/" + facebookId);
    expect(new URL(String(target)).searchParams.get("purge")).toBe("true");
    expect(calls("DELETE", "/accounts/" + facebookId)).toHaveLength(1);

    outgoing.mockImplementation(async (input, init) => init?.method === "DELETE"
      ? Response.json({ error: "Account not found" }, { status: 404 }) : provider(input, init));
    expect((await deleteAccount(request("DELETE"), account(facebookId))).status).toBe(200);
    expect((await deleteAccount(request("DELETE"), account(foreignAccount))).status).toBe(200);
    expect(calls("DELETE", "/accounts/" + foreignAccount)).toHaveLength(0);
    expect((await deleteAccount(request("DELETE"), account("../profiles"))).status).toBe(400);
  });

  it("reads creator options without defaults or audiences TikTok would refuse, and only for the client's TikTok", async () => {
    const response = await getCreator(request(), account(tiktokId));
    expect(await response.json()).toEqual({ version: 1, accountId: tiktokId,
      privacyLevels: ["PUBLIC_TO_EVERYONE"], commercialContentTypes: ["none", "brand_organic"],
      interactionSettings: { allowComment: true, allowDuet: false, allowStitch: false },
      canPostMore: true, maxVideoDurationSec: 120 });
    expect((await getCreator(request(), account(foreignAccount))).status).toBe(403);
    expect((await getCreator(request(), account(facebookId))).status).toBe(403);
  });
});

describe("MUSA Facebook and TikTok publications", () => {
  it("creates one Reel for the pinned Page, leaves the caption empty, and reads the exact receipt", async () => {
    expect((await GET(request(), route)).status).toBe(404);
    const response = await PUT(request("PUT", facebookPayload), route);
    expect(await response.json()).toMatchObject({ version: 1, publicationId, status: "processing", mediaId: null });
    const [[, write]] = upstreamPosts();
    expect(write?.headers).toMatchObject({ "Idempotency-Key": publicationId });
    const sent = JSON.parse(String(write?.body));
    expect(sent).not.toHaveProperty("content");
    expect(sent.platforms).toEqual([{ platform: "facebook", accountId: facebookId,
      platformSpecificData: { contentType: "reel", pageId } }]);
    expect(Date.parse(sent.scheduledFor)).toBeGreaterThan(Date.now());

    releaseDelay();
    mockRemotePost = providerPost("facebook", facebookId, "published", "facebook-post-id", "https://www.facebook.com/reel/123");
    const published = await GET(request(), route);
    expect(await published.json()).toEqual({ version: 1, publicationId, status: "published", mediaId: "facebook-post-id",
      permalink: "https://www.facebook.com/reel/123", errorCode: null, retryAfterSeconds: null });
    expect(upstreamPosts()).toHaveLength(1);
  });

  it.each([
    ["a photo", { format: "image", caption: "Una foto", mediaItems: [photo("one")] }, {}],
    ["a carousel", { format: "carousel", caption: "Varias", mediaItems: [photo("one"), photo("two")] }, {}],
    ["ten photos with long signed addresses", { format: "carousel", caption: "ñ".repeat(2200),
      mediaItems: Array.from({ length: 10 }, (_, i) => photo(i + "a".repeat(1900))) }, {}],
    ["a photo story", { format: "story", mediaItems: [photo("one")] }, { contentType: "story" }],
    ["a video story", { format: "story" }, { contentType: "story" }],
  ])("publishes %s on the pinned Page, in order", async (_shape, content, contentType) => {
    const payload = { ...facebookPayload, ...content };
    expect((await PUT(request("PUT", payload), route)).status).toBe(200);
    const [[, write]] = upstreamPosts();
    const sent = JSON.parse(String(write?.body));
    expect(sent.mediaItems).toEqual(payload.mediaItems);
    expect(sent.content).toBe(payload.caption || undefined);
    expect(sent.platforms).toEqual([{ platform: "facebook", accountId: facebookId,
      platformSpecificData: { pageId, ...contentType } }]);
  });

  it.each([
    ["TikTok photos", { ...tikTokPayload, format: "image", mediaItems: [photo("one")] }],
    ["a TikTok story", { ...tikTokPayload, format: "story" }],
    ["a carousel that mixes a video", { ...facebookPayload, format: "carousel", mediaItems: [photo("one"), ...facebookPayload.mediaItems] }],
    ["a carousel of one photo", { ...facebookPayload, format: "carousel", mediaItems: [photo("one")] }],
    ["more than ten photos", { ...facebookPayload, format: "carousel", mediaItems: Array.from({ length: 11 }, (_, i) => photo(String(i))) }],
    ["a photo sent as a Reel", { ...facebookPayload, mediaItems: [photo("one")] }],
    ["text on a story", { ...facebookPayload, format: "story", caption: "no se vería" }],
  ])("rejects %s before calling the provider", async (_shape, payload) => {
    expect((await PUT(request("PUT", payload), route)).status).toBe(400);
    expect(outgoing).not.toHaveBeenCalled();
  });

  it("enforces TikTok consent and keeps waiting when the provider has yet to return a media ID", async () => {
    expect((await PUT(request("PUT", { ...tikTokPayload, tiktok: { ...tikTokPayload.tiktok, expressConsentGiven: false } }), route)).status).toBe(400);
    mockRemotePost = providerPost("tiktok", tiktokId, "published");
    expect(await (await PUT(request("PUT", tikTokPayload), route)).json()).toMatchObject({ status: "processing", mediaId: null });
    const [[, write]] = upstreamPosts();
    expect(JSON.parse(String(write?.body)).tiktokSettings).toEqual({
      privacy_level: "PUBLIC_TO_EVERYONE", allow_comment: false, allow_duet: false, allow_stitch: false,
      content_preview_confirmed: true, express_consent_given: true, commercialContentType: "none",
    });
    for (const uploadId of ["v_pub_url~v2-1.7462617259000", "v_pub_url_7462617259000"]) {
      releaseDelay();
      mockRemotePost = providerPost("tiktok", tiktokId, "published", uploadId, "");
      expect(await (await GET(request(), route)).json()).toMatchObject({ status: "processing", mediaId: null, errorCode: null });
    }
    releaseDelay();
    mockRemotePost = providerPost("tiktok", tiktokId, "published", "7462617259000");
    expect(await (await GET(request(), route)).json()).toMatchObject({ status: "published", mediaId: "7462617259000" });
    expect(upstreamPosts()).toHaveLength(1);

    releaseDelay();
    mockRemotePost = providerPost("tiktok", tiktokId, "published", "7462617259999", "https://www.tiktok.com/@other/video/7462617259999");
    expect(await (await GET(request(), route)).json()).toMatchObject({ status: "published", mediaId: "7462617259000", permalink: null });
    releaseDelay();
    mockRemotePost = providerPost("tiktok", tiktokId, "published", "7462617259000", "https://www.tiktok.com/@cocinando/video/7462617259000");
    expect(await (await GET(request(), route)).json()).toMatchObject({ status: "published", mediaId: "7462617259000",
      permalink: "https://www.tiktok.com/@cocinando/video/7462617259000" });
  });

  it("checks less often the longer a network takes to finish", async () => {
    mockRemotePost = providerPost("tiktok", tiktokId, "uploading");
    expect(await (await PUT(request("PUT", tikTokPayload), route)).json()).toMatchObject({ status: "processing", retryAfterSeconds: 30 });
    for (const [minutes, seconds] of [[10, 60], [180, 300]]) {
      releaseDelay();
      if (row) row.attemptStartedAt = new Date(Date.now() - minutes * 60_000);
      expect(await (await GET(request(), route)).json()).toMatchObject({ status: "processing", retryAfterSeconds: seconds });
    }
  });

  it("replays an ambiguous timeout with the identical provider URL, timestamp, body and UUID", async () => {
    let sendCount = 0;
    outgoing.mockImplementation(async (input, init) => {
      if (init?.method === "POST" && sendCount++ === 0) throw new Error("timeout");
      return provider(input, init);
    });
    expect(await (await PUT(request("PUT", facebookPayload), route)).json()).toMatchObject({
      status: "processing", errorCode: "PROVIDER_UNREACHABLE",
    });
    releaseDelay();
    expect((await PUT(request("PUT", { ...facebookPayload, caption: "changed" }), route)).status).toBe(409);
    expect(await (await GET(request(), route)).json()).toMatchObject({ status: "processing" });
    expect(upstreamPosts()).toHaveLength(1);
    expect((await PUT(request("PUT", facebookPayload), route)).status).toBe(200);
    const [first, second] = upstreamPosts();
    expect(first[0]).toBe(second[0]);
    expect(first[1]?.body).toBe(second[1]?.body);
    expect(first[1]?.headers).toEqual(second[1]?.headers);
  });

  it("waits for the scheduled time and validates the pinned identity before calling the provider", async () => {
    const future = new Date(Date.now() + 120_000).toISOString();
    expect((await PUT(request("PUT", { ...facebookPayload, scheduledFor: future }), route)).status).toBe(409);
    const { identity, ...unpinned } = facebookPayload;
    expect(identity).toBe(pageId);
    expect((await PUT(request("PUT", unpinned), route)).status).toBe(400);
    expect((await PUT(request("PUT", { ...facebookPayload, identity: tiktokUser }), route)).status).toBe(400);
    expect(outgoing).not.toHaveBeenCalled();
  });

  it.each([
    ["the Page is no longer available", facebookPayload, () => { pages = [{ id: "15", name: "Unrelated Page" }]; }],
    ["the account now belongs to another TikTok user", tikTokPayload, () => {
      accounts = [{ ...tiktokAccount, platformUserId: "substituted-tiktok" }];
    }],
    ["the account was disconnected", facebookPayload, () => { accounts = [tiktokAccount]; }],
    ["the account belongs to another client", { ...tikTokPayload, accountId: foreignAccount }, () => undefined],
    ["the client's profile was replaced", { ...facebookPayload, connectionId: otherProfile }, () => undefined],
  ])("fails without publishing when %s", async (_reason, payload, change) => {
    change();
    expect(await (await PUT(request("PUT", payload), route)).json()).toMatchObject({
      status: "failed", errorCode: "RECONNECT_REQUIRED",
    });
    expect(upstreamPosts()).toHaveLength(0);
  });

  it("fails without publishing when TikTok would refuse the audience", async () => {
    const payload = { ...tikTokPayload, tiktok: { ...tikTokPayload.tiktok, privacyLevel: "SELF_ONLY" } };
    expect(await (await PUT(request("PUT", payload), route)).json()).toMatchObject({
      status: "failed", errorCode: "TIKTOK_CREATOR_OPTIONS_CHANGED",
    });
    expect(upstreamPosts()).toHaveLength(0);
  });

  it("keeps each client's receipts to itself", async () => {
    expect((await PUT(request("PUT", facebookPayload), route)).status).toBe(200);
    outgoing.mockClear();
    expect((await GET(request("GET", undefined, other), route)).status).toBe(404);
    expect((await PUT(request("PUT", facebookPayload, other), route)).status).toBe(409);
    expect(outgoing).not.toHaveBeenCalled();
  });

  it("accepts concurrent confirmation of one UUID without creating two posts", async () => {
    const responses = await Promise.all([
      PUT(request("PUT", facebookPayload), route), PUT(request("PUT", facebookPayload), route),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(upstreamPosts()).toHaveLength(1);
  });
});
