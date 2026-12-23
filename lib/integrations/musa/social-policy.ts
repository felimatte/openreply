import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MusaIntegrationError } from "./errors";
import { musaMediaItem, musaPublicMediaUrl } from "./publications-policy";

export const socialId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const zernioId = z.string().regex(/^[0-9a-f]{24}$/);
const facebookPageId = z.string().regex(/^[1-9][0-9]{0,29}$/);
export const socialPlatform = z.enum(["facebook", "tiktok"]);
export type SocialPlatform = z.infer<typeof socialPlatform>;
export const tiktokPrivacy = z.enum(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]);
export const tiktokCommercialContent = z.enum(["none", "brand_organic", "brand_content"]);
const socialContent = {
  connectionId: zernioId,
  accountId: zernioId,
  caption: z.string().max(2200),
  scheduledFor: z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString()),
};
const photo = musaMediaItem.extend({ type: z.literal("image") });
const oneVideo = { format: z.literal("reel"), mediaItems: z.tuple([musaMediaItem.extend({ type: z.literal("video") })]) };
const facebookContent = { ...socialContent, platform: z.literal("facebook"), identity: facebookPageId };
// One entry per shape the networks take. Facebook shows no text on a story and does not mix photos with videos.
export const socialPublicationInput = z.union([
  z.strictObject({ ...facebookContent, ...oneVideo }),
  z.strictObject({ ...facebookContent, format: z.literal("image"), mediaItems: z.tuple([photo]) }),
  z.strictObject({ ...facebookContent, format: z.literal("carousel"), mediaItems: z.array(photo).min(2).max(10) }),
  z.strictObject({ ...facebookContent, format: z.literal("story"), mediaItems: z.tuple([musaMediaItem]), caption: z.literal("") }),
  z.strictObject({ ...socialContent, ...oneVideo, platform: z.literal("tiktok"), identity: socialId, tiktok: z.strictObject({
    privacyLevel: tiktokPrivacy, allowComment: z.boolean(), allowDuet: z.boolean(), allowStitch: z.boolean(),
    contentPreviewConfirmed: z.literal(true), expressConsentGiven: z.literal(true),
    commercialContentType: tiktokCommercialContent,
  }) }),
]);
export type SocialPublicationInput = z.infer<typeof socialPublicationInput>;

export const socialConnectInput = z.strictObject({
  platform: socialPlatform,
  businessName: z.string().trim().min(1).max(200),
  redirectUrl: musaPublicMediaUrl,
});
export type SocialConnectInput = z.infer<typeof socialConnectInput>;

/** The Page or TikTok user a publication is pinned to, whatever the Zernio account points at later. */
export type SocialTarget = { platform: SocialPlatform; accountId: string; identity: string };
export type SocialCaller = { businessId: string; apiKey: string };

const bridgeConfig = z.object({
  MUSA_SOCIAL_BRIDGE_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
  ZERNIO_API_KEY: z.string().min(15).max(512),
});

function sha256(value: string) {
  return createHash("sha256").update(value).digest();
}

// The token identifies MUSA, which has already checked the user. The business ID selects the client's own profile.
export function requireSocialCaller(request: Request, env = process.env): SocialCaller {
  const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const businessId = z.uuid().safeParse(request.headers.get("x-musa-business-id"));
  const config = bridgeConfig.safeParse(env);
  if (!config.success || !bearer || !businessId.success ||
    !timingSafeEqual(sha256(bearer), sha256(config.data.MUSA_SOCIAL_BRIDGE_TOKEN))) {
    throw new MusaIntegrationError(401, "UNAUTHORIZED", "This social publishing connection is not available to the business.");
  }
  return { businessId: businessId.data.toLowerCase(), apiKey: config.data.ZERNIO_API_KEY };
}

export function socialPayloadHash(input: SocialPublicationInput) {
  return sha256(JSON.stringify(input)).toString("hex");
}
