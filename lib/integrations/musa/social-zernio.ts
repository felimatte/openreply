import { z } from "zod";
import { MusaIntegrationError } from "./errors";
import { MusaProviderError, publicationProviderRequest } from "./publications-provider";
import { socialId, socialPlatform, tiktokCommercialContent, tiktokPrivacy, zernioId, type SocialCaller,
  type SocialConnectInput, type SocialPublicationInput, type SocialTarget } from "./social-policy";
import { musaPublicMediaUrl } from "./publications-policy";

const idOrAccount = z.union([zernioId, z.object({ _id: zernioId }).transform(value => value._id)]);
const accountName = z.string().min(1).max(100).nullish().catch(null);
const accountItem = z.object({
  _id: zernioId, platform: socialPlatform, profileId: idOrAccount, isActive: z.boolean(),
  username: accountName, displayName: accountName,
  // The TikTok user. On Facebook it joins whoever connected the Page and the Page, as "1:page:2".
  platformUserId: z.string().nullish(),
});
type ProfileAccount = z.infer<typeof accountItem>;
const accountsResponse = z.object({ accounts: z.array(z.unknown()) });
const profilesResponse = z.object({ profiles: z.array(z.unknown()) });
const healthResponse = z.object({
  accountId: zernioId, platform: z.string(), status: z.enum(["healthy", "warning", "error"]),
  tokenStatus: z.object({ valid: z.boolean() }),
  permissions: z.object({ canPost: z.boolean() }),
});
const pagesResponse = z.object({
  pages: z.array(z.object({ id: z.string(), name: z.string().min(1).max(100).nullish() })),
  selectedPageId: socialId.nullish(),
});

function zernio(caller: SocialCaller, path: string, options?: Parameters<typeof publicationProviderRequest>[2]) {
  return publicationProviderRequest({ provider: "ZERNIO", apiKey: caller.apiKey }, path, options);
}

function validated<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", false, true);
  return result.data;
}

export function toSocialError(error: unknown) {
  if (!(error instanceof MusaProviderError)) return error;
  const status = error.retryable ? 503 : error.code === "RECONNECT_REQUIRED" ? 403
    : error.code === "PROVIDER_PAYMENT_REQUIRED" ? 402 : 502;
  return new MusaIntegrationError(status, error.code, "Zernio could not complete this request for the social connection.");
}

// Each client owns one Zernio profile, labelled with its workspace ID. The label is checked on
// every answer, not only sent as a filter: it is what keeps one client out of another's accounts.
function ownProfile(caller: SocialCaller) {
  return z.object({ _id: zernioId, externalId: z.literal(caller.workspaceId) });
}

async function findProfile(caller: SocialCaller): Promise<string | undefined> {
  const { profiles } = validated(profilesResponse, await zernio(caller, "/profiles?externalId=" + caller.workspaceId));
  const own = ownProfile(caller);
  return profiles.flatMap(raw => {
    const profile = own.safeParse(raw);
    return profile.success ? [profile.data._id] : [];
  })[0];
}

async function ensureProfile(caller: SocialCaller, businessName: string) {
  const existing = await findProfile(caller);
  if (existing) return existing;
  try {
    const raw = await zernio(caller, "/profiles", { method: "POST", body: {
      name: `${businessName} (${caller.workspaceId.slice(-8)})`, externalId: caller.workspaceId } });
    return validated(z.object({ profile: ownProfile(caller) }), raw).profile._id;
  } catch (error) {
    // Two people can start at once. Zernio accepts one profile per label, so the other request reads it.
    const concurrent = error instanceof MusaProviderError && error.code === "PROVIDER_DUPLICATE_CONTENT"
      ? await findProfile(caller) : undefined;
    if (!concurrent) throw error;
    return concurrent;
  }
}

/** An account that cannot be read looks like one nobody connected, so it leaves a trace: its field names, never their values. */
function warnUnreadable(raw: unknown, { issues }: z.ZodError) {
  const known = z.object({ platform: socialPlatform }).safeParse(raw);
  if (known.success) console.warn("musa_social_account_unreadable",
    { platform: known.data.platform, fields: issues.map(issue => issue.path.join(".")) });
}

async function profileAccounts(caller: SocialCaller, profileId: string) {
  const { accounts } = validated(accountsResponse, await zernio(caller, "/accounts?profileId=" + profileId));
  return accounts.flatMap(raw => {
    const account = accountItem.safeParse(raw);
    if (!account.success) warnUnreadable(raw, account.error);
    return account.success && account.data.profileId === profileId ? [account.data] : [];
  });
}

/** Without a pinned identity it reports the one in use; with it, whether that exact Page or user can still publish. */
async function describeAccount(caller: SocialCaller, account: ProfileAccount, pinned?: string) {
  const path = "/accounts/" + account._id;
  const [healthRaw, pagesRaw] = await Promise.all([
    zernio(caller, path + "/health"),
    account.platform === "facebook" ? zernio(caller, path + "/facebook-page") : null,
  ]);
  const health = validated(healthResponse, healthRaw);
  if (health.accountId !== account._id || health.platform !== account.platform)
    throw new MusaProviderError("PROVIDER_ACCOUNT_MISMATCH");
  const facebook = account.platform === "facebook" ? validated(pagesResponse, pagesRaw) : null;
  const identity = pinned ?? (facebook ? facebook.selectedPageId : socialId.safeParse(account.platformUserId).data);
  const page = facebook?.pages.find(item => item.id === identity);
  const username = page?.name ?? account.username ?? account.displayName;
  if (!identity || !username) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", false, true);
  const reachable = facebook ? Boolean(page) : account.platformUserId === identity;
  return { id: account._id, platform: account.platform, identity, username,
    canPublish: reachable && account.isActive && health.status !== "error" && health.tokenStatus.valid && health.permissions.canPost };
}

export async function listSocialAccounts(caller: SocialCaller) {
  const profileId = await findProfile(caller);
  if (!profileId) return { version: 1 as const, connectionId: null, accounts: [] };
  const connected = await profileAccounts(caller, profileId);
  const checks = await Promise.allSettled(connected.map(account => describeAccount(caller, account)));
  const accounts = checks.flatMap(check => check.status === "fulfilled" ? [check.value] : []);
  const failure = checks.find(check => check.status === "rejected");
  if (!accounts.length && failure) throw failure.reason;
  return { version: 1 as const, connectionId: profileId, accounts };
}

// Facebook leaves out the Pages of a business portfolio unless the connection also asks for `portfolio`.
const connectionScopes = { facebook: ["posting", "portfolio"], tiktok: ["posting"] };

// Zernio answers as connected, with no address, when it can restore an account it had disconnected.
const connectResponse = z.union([
  z.object({ status: z.literal("awaiting_authorization"), authUrl: musaPublicMediaUrl }),
  z.object({ status: z.literal("connected") }).transform(() => ({ authUrl: null })),
]);

/** One account per network and client: if there is one already, Zernio renews it and refuses a different one. */
export async function startSocialConnection(caller: SocialCaller, input: SocialConnectInput) {
  const profileId = await ensureProfile(caller, input.businessName);
  const current = (await profileAccounts(caller, profileId)).find(account => account.platform === input.platform);
  // v1 cannot ask for `portfolio`. Zernio shows its own picker and takes one Page.
  const raw = await zernio(caller, "/connections", { method: "POST", zernioVersion: "v2", body: {
    platform: input.platform, profileId, redirectUrl: input.redirectUrl, scopes: connectionScopes[input.platform],
    hostedSelection: true, singleSelection: true, ...(current ? { reconnectAccountId: current._id } : {}) } });
  return { version: 1 as const, authUrl: validated(connectResponse, raw).authUrl };
}

/** Purges the account: Zernio would otherwise keep it for an hour and restore it instead of offering another one. */
export async function disconnectSocialAccount(caller: SocialCaller, accountId: string) {
  const profileId = await findProfile(caller);
  if (profileId && (await profileAccounts(caller, profileId)).some(account => account._id === accountId)) {
    try { await zernio(caller, `/accounts/${accountId}?purge=true`, { method: "DELETE" }); }
    catch (error) {
      if (!(error instanceof MusaProviderError && error.code === "PROVIDER_NOT_FOUND")) throw error;
    }
  }
  return { version: 1 as const, disconnected: true as const };
}

const creatorToggle = z.object({ enabled: z.boolean() });
const creatorResponse = z.object({
  creator: z.object({ canPostMore: z.boolean() }),
  privacyLevels: z.array(z.object({ value: tiktokPrivacy })),
  postingLimits: z.object({
    maxVideoDurationSec: z.number().int().positive(),
    interactionSettings: z.object({ allow_comment: creatorToggle, allow_duet: creatorToggle, allow_stitch: creatorToggle }),
  }),
  commercialContentTypes: z.array(z.object({ value: tiktokCommercialContent })),
});

// Every account connected today goes through TikTok's Business app, which only publishes videos to everyone.
const videoPrivacy = "PUBLIC_TO_EVERYONE";

async function readCreatorInfo(caller: SocialCaller, accountId: string) {
  const raw = await zernio(caller, "/accounts/" + accountId + "/tiktok/creator-info?mediaType=video");
  const info = validated(creatorResponse, raw);
  const { allow_comment, allow_duet, allow_stitch } = info.postingLimits.interactionSettings;
  return { version: 1 as const, accountId,
    privacyLevels: info.privacyLevels.map(({ value }) => value).filter(value => value === videoPrivacy),
    interactionSettings: { allowComment: allow_comment.enabled, allowDuet: allow_duet.enabled, allowStitch: allow_stitch.enabled },
    canPostMore: info.creator.canPostMore, maxVideoDurationSec: info.postingLimits.maxVideoDurationSec,
    commercialContentTypes: info.commercialContentTypes.map(({ value }) => value),
  };
}

async function ownedAccount(caller: SocialCaller, target: Omit<SocialTarget, "identity">, connectionId?: string) {
  const profileId = await findProfile(caller);
  const account = profileId && (!connectionId || profileId === connectionId)
    ? (await profileAccounts(caller, profileId)).find(item => item._id === target.accountId && item.platform === target.platform)
    : undefined;
  if (!account) throw new MusaProviderError("RECONNECT_REQUIRED");
  return account;
}

export async function getSocialCreatorInfo(caller: SocialCaller, accountId: string) {
  await ownedAccount(caller, { platform: "tiktok", accountId });
  return readCreatorInfo(caller, accountId);
}

export async function verifySocialPublication(caller: SocialCaller, input: SocialPublicationInput) {
  const account = await ownedAccount(caller, input, input.connectionId);
  if (!(await describeAccount(caller, account, input.identity)).canPublish) throw new MusaProviderError("RECONNECT_REQUIRED");
  if (input.platform !== "tiktok") return;
  const info = await readCreatorInfo(caller, input.accountId);
  const { privacyLevel, commercialContentType, allowComment, allowDuet, allowStitch } = input.tiktok;
  const available = info.interactionSettings;
  if (!info.canPostMore) throw new MusaProviderError("TIKTOK_CREATOR_POST_LIMIT", false, true);
  if (!info.privacyLevels.some(level => level === privacyLevel) || !info.commercialContentTypes.includes(commercialContentType) ||
    allowComment && !available.allowComment || allowDuet && !available.allowDuet || allowStitch && !available.allowStitch)
    throw new MusaProviderError("TIKTOK_CREATOR_OPTIONS_CHANGED");
}

const socialPost = z.object({ post: z.object({
  _id: zernioId,
  platforms: z.array(z.object({
    platform: z.string(), accountId: idOrAccount, status: z.string(),
    platformPostId: z.string().nullish(), platformPostUrl: musaPublicMediaUrl.nullish().catch(null),
    platformSpecificData: z.object({ isDraft: z.boolean().optional(), pageId: z.string().optional() }).optional(),
  })).length(1),
}) });

// TikTok reveals a video's number minutes after publishing it. Until then its place can hold the ID of the upload.
const publishedId = { facebook: socialId, tiktok: z.string().regex(/^[0-9]{1,30}$/) };

function readSocialPost(raw: unknown, target: SocialTarget, expectedPostId?: string) {
  const { post } = validated(socialPost, raw);
  const [match] = post.platforms;
  if (expectedPostId && post._id !== expectedPostId || match.platform !== target.platform || match.accountId !== target.accountId ||
    target.platform === "facebook" && match.platformSpecificData?.pageId !== undefined && match.platformSpecificData.pageId !== target.identity)
    throw new MusaProviderError("PROVIDER_ACCOUNT_MISMATCH", true, true);
  return { postId: post._id, status: match.status, mediaId: publishedId[target.platform].safeParse(match.platformPostId).data ?? null,
    permalink: match.platformPostUrl ?? null, isDraft: match.platformSpecificData?.isDraft === true };
}

/** Facebook takes a photo or a carousel as a feed post, which is the one without a content type. */
function facebookTarget({ format, identity }: SocialPublicationInput) {
  return { pageId: identity, ...(format === "reel" || format === "story" ? { contentType: format } : {}) };
}

export async function createSocialPost(caller: SocialCaller, input: SocialPublicationInput, publicationId: string, scheduledAt: Date) {
  const settings = input.platform === "tiktok" ? input.tiktok : null;
  const raw = await zernio(caller, "/posts", {
    method: "POST", idempotencyKey: publicationId, body: {
      ...(input.caption.length ? { content: input.caption } : {}),
      mediaItems: input.mediaItems,
      scheduledFor: scheduledAt.toISOString(), timezone: "UTC",
      platforms: [{ platform: input.platform, accountId: input.accountId,
        ...(input.platform === "facebook" ? { platformSpecificData: facebookTarget(input) } : {}) }],
      ...(settings ? { tiktokSettings: {
        privacy_level: settings.privacyLevel, allow_comment: settings.allowComment,
        allow_duet: settings.allowDuet, allow_stitch: settings.allowStitch,
        content_preview_confirmed: settings.contentPreviewConfirmed, express_consent_given: settings.expressConsentGiven,
        commercialContentType: settings.commercialContentType,
      } } : {}),
      metadata: { musaPublicationId: publicationId },
    },
  });
  return readSocialPost(raw, input);
}

export async function getSocialPost(caller: SocialCaller, target: SocialTarget, postId: string) {
  return readSocialPost(await zernio(caller, "/posts/" + postId), target, postId);
}
