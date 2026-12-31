import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { requireMusaConnection } from "./auth";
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
export type SocialCaller = { workspaceId: string; apiKey: string };

/** The connection Instagram already uses selects the client's workspace, and with it the Zernio key saved in Settings. */
export async function requireSocialCaller(request: Request): Promise<SocialCaller> {
  // Here 403 is about the network's account, so a grant that no longer applies answers 401.
  const { workspaceId } = await requireMusaConnection(request).catch(error => {
    throw error instanceof MusaIntegrationError ? new MusaIntegrationError(401, error.code, error.message) : error;
  });
  const connection = await prisma.zernioConnection.findUnique({ where: { workspaceId }, select: { apiKey: true } });
  if (!connection) throw new MusaIntegrationError(409, "ZERNIO_KEY_REQUIRED", "Save the Zernio API key in OpenReply Settings first.");
  return { workspaceId, apiKey: decryptToken(connection.apiKey) };
}

export function socialPayloadHash(input: SocialPublicationInput) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
