import { randomUUID } from "node:crypto";
import type { MusaSocialPublication, Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { MusaIntegrationError } from "./errors";
import { MusaProviderError } from "./publications-provider";
import { socialPayloadHash, socialPlatform, type SocialCaller, type SocialPublicationInput, type SocialTarget } from "./social-policy";
import { createSocialPost, getSocialPost, verifySocialPublication } from "./social-zernio";

const LEASE_MS = 30_000;
const CREATE_RETRY_MS = 23 * 60 * 60_000;
const CONFIRMATION_MS = 24 * 60 * 60_000;
const RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
const RETRY_STATUS = "processing";
type ReceiptStatus = "processing" | "published" | "failed" | "uncertain";
type RemotePost = Awaited<ReturnType<typeof getSocialPost>>;
type Updates = Prisma.MusaSocialPublicationUpdateManyMutationInput;

function receipt(row: MusaSocialPublication) {
  const wait = Math.max(row.nextAttemptAt?.getTime() ?? 0, row.leaseUntil?.getTime() ?? 0) - Date.now();
  return { version: 1 as const, publicationId: row.publicationId, status: row.status as ReceiptStatus,
    mediaId: row.mediaId, permalink: row.permalink, errorCode: row.errorCode,
    retryAfterSeconds: row.status === RETRY_STATUS ? Math.max(1, Math.min(3600, Math.ceil(wait / 1000))) : null };
}

function receiptTarget(row: MusaSocialPublication): SocialTarget {
  return { platform: socialPlatform.parse(row.platform), accountId: row.accountId, identity: row.targetIdentity };
}

async function findReceipt(caller: SocialCaller, publicationId: string) {
  const row = await prisma.musaSocialPublication.findFirst({ where: { publicationId, workspaceId: caller.workspaceId } });
  if (!row) throw new MusaIntegrationError(404, "PUBLICATION_NOT_FOUND", "Publication not found.");
  return row;
}

async function ensureReceipt(caller: SocialCaller, publicationId: string, input: SocialPublicationInput) {
  const scope = { publicationId, workspaceId: caller.workspaceId };
  const payloadHash = socialPayloadHash(input);
  let row = await prisma.musaSocialPublication.findFirst({ where: scope });
  if (!row) {
    if (Date.parse(input.scheduledFor) > Date.now())
      throw new MusaIntegrationError(409, "PUBLICATION_NOT_DUE", "The scheduled time has not arrived.");
    try {
      row = await prisma.musaSocialPublication.create({ data: { ...scope, connectionId: input.connectionId,
        platform: input.platform, accountId: input.accountId, targetIdentity: input.identity, payloadHash } });
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "P2002")) throw error;
      row = await prisma.musaSocialPublication.findFirst({ where: scope });
      if (!row) throw new MusaIntegrationError(409, "PUBLICATION_CONFLICT", "Publication ID is unavailable.");
    }
  }
  if (row.payloadHash !== payloadHash)
    throw new MusaIntegrationError(409, "PUBLICATION_PAYLOAD_CONFLICT", "This publication ID already has different content.");
  return row;
}

async function acquireLease(row: MusaSocialPublication, now: Date) {
  const token = randomUUID();
  const result = await prisma.musaSocialPublication.updateMany({
    where: { publicationId: row.publicationId, workspaceId: row.workspaceId, status: row.status,
      providerPostId: row.providerPostId, updatedAt: row.updatedAt,
      AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }] },
    data: { leaseToken: token, leaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  return result.count ? token : null;
}

async function saveUnderLease(row: MusaSocialPublication, token: string, data: Updates) {
  return prisma.musaSocialPublication.updateMany({
    where: { publicationId: row.publicationId, workspaceId: row.workspaceId, leaseToken: token },
    data,
  });
}

/** A network can take hours to finish a video, so the pause between checks grows with the time already waited. */
function pending(now: Date, since = now, errorCode: string | null = null) {
  const delay = Math.min(Math.max((now.getTime() - since.getTime()) / 10, RETRY_DELAY_MS), MAX_RETRY_DELAY_MS);
  return { status: RETRY_STATUS, errorCode, nextAttemptAt: new Date(now.getTime() + delay) };
}

function terminal(status: Exclude<ReceiptStatus, "processing">, errorCode: string | null) {
  return { status, errorCode, nextAttemptAt: null };
}

function postUpdate(remote: RemotePost, now: Date, confirmationSince: Date): Updates {
  const reference = { providerPostId: remote.postId };
  if (remote.isDraft)
    return { ...reference, ...terminal("failed", "PROVIDER_DRAFT_NOT_PUBLISHED") };
  if (remote.status === "published" && remote.mediaId)
    return { ...reference, ...terminal("published", null), mediaId: remote.mediaId, permalink: remote.permalink };
  if (remote.status === "failed" || remote.status === "cancelled")
    return { ...reference, ...terminal("failed", "PROVIDER_PUBLICATION_FAILED") };
  if (now.getTime() - confirmationSince.getTime() >= CONFIRMATION_MS)
    return { ...reference, ...terminal("uncertain", "PUBLICATION_CONFIRMATION_REQUIRED") };
  return { ...reference, ...pending(now, confirmationSince) };
}

async function readProviderReceipt(caller: SocialCaller, row: MusaSocialPublication, now: Date): Promise<Updates> {
  const postId = row.providerPostId;
  if (!postId || !row.attemptStartedAt) return terminal("uncertain", "PUBLICATION_CONFIRMATION_REQUIRED");
  try {
    return postUpdate(await getSocialPost(caller, receiptTarget(row), postId), now, row.attemptStartedAt);
  } catch (error) {
    if (!(error instanceof MusaProviderError)) throw error;
    if (row.status === "uncertain" || now.getTime() - row.attemptStartedAt.getTime() >= CONFIRMATION_MS)
      return { ...terminal("uncertain", "PUBLICATION_CONFIRMATION_REQUIRED"), nextAttemptAt: pending(now).nextAttemptAt };
    return pending(now, row.attemptStartedAt, error.code);
  }
}

async function sendToProvider(caller: SocialCaller, row: MusaSocialPublication, input: SocialPublicationInput,
  token: string, now: Date): Promise<Updates | null> {
  if (row.attemptStartedAt && now.getTime() - row.attemptStartedAt.getTime() >= CREATE_RETRY_MS)
    return terminal("uncertain", "PUBLICATION_CONFIRMATION_REQUIRED");
  let started = row.attemptStartedAt;
  let scheduledAt = row.providerScheduledAt;
  try {
    await verifySocialPublication(caller, input);
    if (!started || !scheduledAt) {
      started = new Date();
      scheduledAt = new Date(started.getTime() + RETRY_DELAY_MS);
      const marked = await saveUnderLease(row, token, { attemptStartedAt: started, providerScheduledAt: scheduledAt });
      if (!marked.count) return null;
    }
    return postUpdate(await createSocialPost(caller, input, row.publicationId, scheduledAt), now, started);
  } catch (error) {
    if (!(error instanceof MusaProviderError)) throw error;
    if (error.ambiguous || error.retryable) return pending(now, started ?? now, error.code);
    // The first call can fail definitively. A rejection on replay cannot erase an earlier unconfirmed attempt.
    return row.attemptStartedAt ? terminal("uncertain", "PUBLICATION_CONFIRMATION_REQUIRED") : terminal("failed", error.code);
  }
}

async function advanceReceipt(caller: SocialCaller, row: MusaSocialPublication, input?: SocialPublicationInput) {
  const now = new Date();
  const mayPoll = Boolean(row.providerPostId) && (row.status === "processing" || row.status === "uncertain" ||
    row.status === "published" && row.permalink === null);
  const mayCreate = row.status === "processing" && !row.providerPostId && input !== undefined;
  if (!mayCreate && !mayPoll) return receipt(row);
  const token = await acquireLease(row, now);
  if (!token) return receipt(await findReceipt(caller, row.publicationId));
  try {
    const changes = mayPoll ? await readProviderReceipt(caller, row, now)
      : input ? await sendToProvider(caller, row, input, token, now) : null;
    if (row.status === "published") {
      const permalink = changes?.mediaId === row.mediaId && typeof changes?.permalink === "string" ? changes.permalink : null;
      await saveUnderLease(row, token, { permalink, nextAttemptAt: permalink ? null : pending(now).nextAttemptAt });
    } else if (changes) {
      await saveUnderLease(row, token, changes);
    }
  } finally {
    await saveUnderLease(row, token, { leaseToken: null, leaseUntil: null });
  }
  return receipt(await findReceipt(caller, row.publicationId));
}

export async function getSocialPublication(caller: SocialCaller, publicationId: string) {
  return advanceReceipt(caller, await findReceipt(caller, publicationId));
}

export async function putSocialPublication(caller: SocialCaller, publicationId: string, input: SocialPublicationInput) {
  return advanceReceipt(caller, await ensureReceipt(caller, publicationId, input), input);
}
