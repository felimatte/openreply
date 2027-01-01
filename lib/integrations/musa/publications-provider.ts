import { z } from "zod";
import { getMetaGraphApiVersion } from "@/lib/env";
import type { InstagramContext } from "@/lib/instagram/context";
import { publicationCover, publicationFormat, publicationMedia, type MusaPublicationInput, type MusaMediaItem } from "./publications-policy";

export class MusaProviderError extends Error {
  constructor(public readonly code: string, public readonly ambiguous = false, public readonly retryable = false) {
    super(code);
  }
}

export type FacebookPublicationContext = { provider: "META"; graph: "facebook"; accessToken: string };
export type PublicationProviderContext = Extract<InstagramContext, { provider: "META" }> | FacebookPublicationContext
  | Pick<Extract<InstagramContext, { provider: "ZERNIO" }>, "provider" | "apiKey">;

function usesFacebook(context: PublicationProviderContext): context is FacebookPublicationContext {
  return context.provider === "META" && "graph" in context;
}

/** Instagram downloads the picture before it answers, so creating a container takes longer than a read. */
const CONTAINER_TIMEOUT_MS = 15_000;

/** Both versions share the API key, the profiles, the accounts and their IDs. */
const ZERNIO_API = { v1: "https://zernio.com/api/v1", v2: "https://api.zernio.com/v2" };

export async function publicationProviderRequest(
  context: PublicationProviderContext, path: string,
  options: { method?: "GET" | "POST" | "DELETE"; body?: unknown; idempotencyKey?: string; timeoutMs?: number;
    audioLookup?: "catalog" | "track"; zernioVersion?: keyof typeof ZERNIO_API } = {},
): Promise<unknown> {
  const method = options.method ?? "GET";
  const base = context.provider === "META"
    ? `https://graph.${usesFacebook(context) ? "facebook" : "instagram"}.com/${getMetaGraphApiVersion()}` : ZERNIO_API[options.zernioVersion ?? "v1"];
  const credential = context.provider === "META" ? context.accessToken : context.apiKey;
  const form = options.body instanceof URLSearchParams;
  let response: Response;
  let body: unknown;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 3500);
  try {
    response = await fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${credential}`,
        ...(!form ? { "Content-Type": "application/json" } : {}),
        ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}) },
      ...(options.body === undefined ? {} : { body: form ? options.body as URLSearchParams : JSON.stringify(options.body) }),
      cache: "no-store", redirect: "error", signal,
    });
    body = await providerJson(response, signal);
  } catch { throw new MusaProviderError("PROVIDER_UNREACHABLE", method === "POST", true); }
  // Provider errors can contain credentials and request URLs. Never persist them.
  if (!response.ok) {
    if (response.status === 429) throw new MusaProviderError("PROVIDER_RATE_LIMIT", false, true);
    if (response.status === 401 || response.status === 403) throw new MusaProviderError("RECONNECT_REQUIRED");
    if (response.status === 402) throw new MusaProviderError("PROVIDER_PAYMENT_REQUIRED");
    if (response.status === 404 && method === "DELETE") throw new MusaProviderError("PROVIDER_NOT_FOUND");
    if (usesFacebook(context)) {
      const meta = z.object({ error: z.object({ code: z.number(), error_subcode: z.number().optional(),
        is_transient: z.boolean().optional() }) }).safeParse(body);
      const error = meta.success ? meta.data.error : undefined;
      if (error && [4, 17, 32, 613, 80004].includes(error.code)) throw new MusaProviderError("PROVIDER_RATE_LIMIT", false, true);
      if (error && (error.is_transient || [1, 2, 341].includes(error.code)))
        throw new MusaProviderError("PROVIDER_UNREACHABLE", method === "POST", true);
      if (error && ([10, 102, 190].includes(error.code) || error.code >= 200 && error.code <= 299))
        throw new MusaProviderError("RECONNECT_REQUIRED");
      if (options.audioLookup === "track" && (response.status === 404 || error?.code === 100 && error.error_subcode === 33))
        throw new MusaProviderError("REEL_AUDIO_UNAVAILABLE");
    }
    if (context.provider === "ZERNIO" && options.audioLookup) {
      const code = z.object({ code: z.string() }).safeParse(body);
      if (response.status === 400 && code.success && code.data.code === "instagram_audio_requires_facebook_login")
        throw new MusaProviderError("REEL_AUDIO_REQUIRES_FACEBOOK_LOGIN");
      if (response.status === 404) {
        const trackMissing = options.audioLookup === "track" && (!code.success || code.data.code !== "account_not_found");
        throw new MusaProviderError(trackMissing ? "REEL_AUDIO_UNAVAILABLE" : "RECONNECT_REQUIRED");
      }
    }
    if (response.status === 409 && context.provider === "ZERNIO") {
      const result = z.object({ code: z.string().optional() }).safeParse(body);
      if (result.success && result.data.code === "idempotency_conflict")
        throw new MusaProviderError("PROVIDER_PROCESSING", false, true);
      throw new MusaProviderError("PROVIDER_DUPLICATE_CONTENT");
    }
    throw new MusaProviderError("PROVIDER_REJECTED", method === "POST" && response.status >= 500, response.status >= 500);
  }
  if (!body) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", method === "POST", true);
  return body;
}

async function providerJson(response: Response, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const body: unknown = await Promise.race([response.json().catch(() => null), interrupted]);
    signal.throwIfAborted();
    return body;
  } finally { signal.removeEventListener("abort", abort); }
}

const remoteId = z.object({ id: z.string().min(1) });
export async function createMetaContainer(context: PublicationProviderContext, instagramId: string, input: MusaPublicationInput) {
  const format = publicationFormat(input), media = publicationMedia(input), cover = publicationCover(input);
  if (format === "carousel") throw new MusaProviderError("PUBLICATION_STATE_INVALID");
  const audio = input.audioConfiguration;
  if (audio && !usesFacebook(context)) throw new MusaProviderError("REEL_AUDIO_REQUIRES_FACEBOOK_LOGIN");
  if (audio && (audio.audioVolume === 0 || audio.videoVolume === 0))
    throw new MusaProviderError("REEL_AUDIO_VOLUME_UNAVAILABLE");
  const story = { media_type: "STORIES", ...(media[0].type === "image" ? { image_url: media[0].url } : { video_url: media[0].url }) };
  const body = format === "story" ? story : { ...(format === "image" ? { image_url: media[0].url }
      : { media_type: "REELS", video_url: media[0].url, ...(cover ? { cover_url: cover } : {}),
        ...(input.thumbOffset !== undefined ? { thumb_offset: input.thumbOffset } : {}),
        ...(audio ? { audio_configuration: JSON.stringify({
          audio_id: audio.audioId, audio_volume: audio.audioVolume, video_volume: audio.videoVolume,
        }) } : {}),
        ...(input.trialReel ? { trial_params: { graduation_strategy: input.trialReel.graduationStrategy } } : {}) }), caption: input.caption };
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(instagramId)}/media`, {
    method: "POST",
    body: audio ? new URLSearchParams(Object.entries(body).map(([key, value]) =>
      [key, typeof value === "string" ? value : JSON.stringify(value)])) : body,
    timeoutMs: CONTAINER_TIMEOUT_MS,
  });
  const parsed = remoteId.safeParse(raw);
  if (!parsed.success) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", true);
  return parsed.data.id;
}

export async function createMetaCarouselChild(context: InstagramContext, instagramId: string, media: MusaMediaItem) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(instagramId)}/media`, {
    method: "POST", body: { is_carousel_item: true, ...(media.type === "video"
      ? { media_type: "VIDEO", video_url: media.url } : { image_url: media.url }) },
    timeoutMs: CONTAINER_TIMEOUT_MS,
  });
  const parsed = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).safeParse(raw);
  if (!parsed.success) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", true);
  return parsed.data.id;
}

export async function createMetaCarouselContainer(context: InstagramContext, instagramId: string, caption: string, children: string[]) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(instagramId)}/media`, {
    method: "POST", body: { media_type: "CAROUSEL", children, caption }, timeoutMs: CONTAINER_TIMEOUT_MS,
  });
  const parsed = remoteId.safeParse(raw);
  if (!parsed.success || children.includes(parsed.data.id)) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", true);
  return parsed.data.id;
}

export async function metaContainerStatus(context: PublicationProviderContext, containerId: string) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(containerId)}?fields=status_code`);
  const parsed = z.object({ id: z.string(), status_code: z.enum(["IN_PROGRESS", "FINISHED", "ERROR", "EXPIRED", "PUBLISHED"]) }).safeParse(raw);
  if (!parsed.success || parsed.data.id !== containerId) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", false, true);
  return parsed.data.status_code;
}

export async function metaPublishingQuota(context: PublicationProviderContext, instagramId: string) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(instagramId)}/content_publishing_limit?fields=quota_usage,config`);
  const parsed = z.object({ data: z.array(z.object({ quota_usage: z.number(), config: z.object({ quota_total: z.number() }) })) }).safeParse(raw);
  if (!parsed.success || !parsed.data.data.length) throw new MusaProviderError("PUBLISHING_QUOTA_UNAVAILABLE", false, true);
  return parsed.data.data[0].quota_usage < parsed.data.data[0].config.quota_total;
}

export async function publishMetaContainer(context: PublicationProviderContext, instagramId: string, containerId: string) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(instagramId)}/media_publish`, {
    method: "POST", body: { creation_id: containerId }, timeoutMs: 7000,
  });
  const parsed = remoteId.safeParse(raw);
  if (!parsed.success) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", true);
  return parsed.data.id;
}

export async function metaMediaPermalink(context: PublicationProviderContext, mediaId: string) {
  const raw = await publicationProviderRequest(context, `/${encodeURIComponent(mediaId)}?fields=id,permalink`);
  const parsed = z.object({ id: z.string(), permalink: z.string().url().optional() }).safeParse(raw);
  if (!parsed.success || parsed.data.id !== mediaId) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", false, true);
  return parsed.data.permalink ?? null;
}

const zernioPost = z.object({ post: z.object({
  _id: z.string().min(1), status: z.string(),
  platforms: z.array(z.object({ platform: z.string(), accountId: z.union([z.string(), z.object({ _id: z.string() })]),
    status: z.string(), platformPostId: z.string().optional().nullable(), platformPostUrl: z.string().url().optional().nullable(),
  })),
}) });
export function readZernioPublication(raw: unknown, accountId: string) {
  const parsed = zernioPost.safeParse(raw);
  if (!parsed.success) throw new MusaProviderError("PROVIDER_INVALID_RESPONSE", false, true);
  const target = parsed.data.post.platforms.find((p) => p.platform === "instagram" &&
    (typeof p.accountId === "string" ? p.accountId : p.accountId._id) === accountId);
  if (!target) throw new MusaProviderError("PROVIDER_ACCOUNT_MISMATCH");
  return { postId: parsed.data.post._id, status: target.status, mediaId: target.platformPostId ?? null,
    permalink: target.platformPostUrl ?? null };
}

export async function createZernioPublication(context: Extract<InstagramContext, { provider: "ZERNIO" }>,
  input: MusaPublicationInput, publicationId: string, scheduledAt: Date) {
  const cover = publicationCover(input);
  const story = publicationFormat(input) === "story";
  const platformSpecificData = { ...(cover ? { instagramThumbnail: cover } : {}),
    ...(input.thumbOffset !== undefined ? { thumbOffset: input.thumbOffset } : {}),
    ...(input.audioConfiguration ? { audioConfiguration: input.audioConfiguration } : {}),
    ...(story ? { contentType: "story" } : {}),
    ...(input.trialReel ? { trialParams: { graduationStrategy: input.trialReel.graduationStrategy } } : {}) };
  return publicationProviderRequest(context, "/posts", { method: "POST", idempotencyKey: publicationId,
    body: { content: story ? "" : input.caption, mediaItems: publicationMedia(input),
      // A near-future schedule delegates video processing to Zernio's worker.
      // publishNow is synchronous and can exceed a serverless request lifetime.
      scheduledFor: scheduledAt.toISOString(), timezone: "UTC",
      platforms: [{ platform: "instagram", accountId: context.accountId,
        ...(Object.keys(platformSpecificData).length ? { platformSpecificData } : {}) }],
      metadata: { musaPublicationId: publicationId } },
  });
}

export async function getZernioPublication(context: InstagramContext, postId: string) {
  return publicationProviderRequest(context, `/posts/${encodeURIComponent(postId)}`);
}
