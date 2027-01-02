# Publishing from MUSA

## Facebook and TikTok, one Zernio profile per client

Social endpoints use `/api/integrations/musa/v1/social` and authenticate with the
connection MUSA already has for the client's Instagram: its token and the
`X-Musa-Business-Id` header. MUSA checks the person's session, role and business
before calling. The connection selects the client's workspace, so Facebook and
TikTok need Instagram connected to MUSA. A connection that no longer applies
answers `401`, since `403` is about the account on the network.

The Zernio key is the one saved in that workspace's Settings, under "Easier
Instagram setup". It must be unrestricted and read-write. Saving it is enough:
choosing a profile there is only for connecting Instagram through Zernio. Without
a key every social endpoint answers `409` with `ZERNIO_KEY_REQUIRED`.

Each client has its own Zernio profile, labelled with the workspace ID in
`externalId`. Before connecting, listing, disconnecting or publishing, the server
looks the profile up by that label and checks the label in the answer. Accounts
outside that profile stay out of reach. The label outlives the connection: after
MUSA disconnects and connects the same workspace, its accounts are still there.

- `POST /social/connect` takes `{platform,businessName,redirectUrl}` and returns
  `{authUrl}` for the browser. The first connection creates the client's profile.
  Zernio hosts the consent and the Page picker, which takes one Page, then returns
  to `redirectUrl`. The request asks only for the `posting` scope, plus `portfolio`
  on Facebook. Without it Facebook leaves out the Pages that belong to a business
  portfolio; with it, the person also ticks that business in Facebook's dialog.
  This is the one call to Zernio's v2 API, because v1 has no `portfolio` scope. A
  client has one account per network: when one exists, the link renews it and
  Zernio refuses a different one. `authUrl` is `null` when Zernio restored the
  account without asking: read the accounts again. `402` means that Zernio needs a
  payment method for one more account.
- `GET /social/accounts` returns `{connectionId,accounts}`. `connectionId` is the
  client's Zernio profile, `null` before the first connection. Each account has
  its `identity`: the Facebook Page ID or the TikTok user ID that Zernio reports.
  MUSA stores that identity and sends it with every publication.
  The Page ID comes from `/facebook-page`, because on Facebook `platformUserId`
  joins the person and the Page (`1:page:2`). An account OpenReply cannot read is
  left out and logged as `musa_social_account_unreadable`, with its field names only.
- `DELETE /social/accounts/{accountId}` deletes the account in Zernio at once
  (`purge=true`), so it stops counting as a connected account and the client can
  choose another one. Connecting the same Page or user later gives a new account
  ID, and publications pinned to the old one fail with `RECONNECT_REQUIRED`.
  Repeating it is harmless.
- `GET /social/accounts/{accountId}/creator-info` reports the options of the client's
  TikTok account. MUSA collects the selected options and consent for the actual
  video and caption before scheduling. `PUBLIC_TO_EVERYONE` is the only audience
  reported: accounts connected today go through TikTok's Business app, which
  refuses the others. The list is empty for a private account.
- `PUT /social/publications/{uuid}` submits one due publication, bound to the
  connection, account, identity and platform. If any of them changed since MUSA
  pinned it, the receipt fails with `RECONNECT_REQUIRED` and nothing is sent.
  Replay the exact request with the same UUID while it is processing. `format` and
  `mediaItems` take the values of the Instagram endpoint, within what each network
  accepts: Facebook takes a `reel` (one video), an `image`, a `carousel` (2 to 10
  photos, no videos) or a `story` (one photo or video, with an empty caption);
  TikTok takes a `reel`, sent as a direct video. The provider fetches the files
  from the HTTPS URLs in the request.
- `GET /social/publications/{uuid}` reads a receipt saved for the same workspace and
  can reconcile a known Zernio post. The request never creates a post. The receipt
  becomes published once the provider confirms the native media ID. TikTok gives a
  video's number and link minutes after publishing it, so the receipt stays
  processing meanwhile. The pause between checks grows from 30 seconds to 5 minutes,
  and the receipt becomes uncertain after 24 hours.

This uses the existing application database after applying the additive migration.
Instagram publishing is described in the following sections.

## Instagram

MUSA calls `PUT /api/integrations/musa/v1/publications/{uuid}` only when an approved piece is due. Authenticate with the paired MUSA token and business header. Each call performs at most one provider operation (3.5-second network timeout for reads, 7 for the publish call and 15 to create a container, because Instagram downloads the picture before answering) and returns the durable receipt. Repeat the same PUT after `retryAfterSeconds` while `status` is `processing`. GET may recover an existing receipt using read-only provider calls; it never creates a container or publishes.

The UUID is globally unique and permanently records its payload hash. Changing the account, caption, media URL, cover or campaign under an existing UUID returns 409. Reconnecting MUSA cannot make the same UUID publish again. Processing has a persistent 30-second lease; the application does not rely on in-memory locks or a request staying alive while Instagram transcodes a video.

## Compatible payloads

The original strict request `{accountId,caption,videoUrl,coverUrl?,campaignId?}` remains a Reel, with URLs up to 4096 characters and exactly its original hash. Existing ledger payloads are not rewritten or rehashed.

The modern strict request is `{accountId,caption,format,mediaItems:[{type,url}],campaignId?}`. `format` is `reel`, `image` or `carousel`; `type` is `image` or `video`. A Reel has exactly one video, an image exactly one image, and a carousel 2–10 ordered images/videos, including mixed media. Modern URLs are bounded to 2000 characters; captions to 2200. Unknown keys and mixing old/new fields are rejected. Body size is bounded to 40,000 UTF-8 bytes. Format, media types and order participate in a versioned hash; reordering under an existing UUID returns 409.

`GET /accounts` advertises `supportedFormats: ["reel","image","carousel"]` only when `canPublish` is true, otherwise `[]`. An older response without this property means Reel-only. The existing publication permission covers all three formats; no messaging engine or new OAuth scope is enabled by this change. The execution preflight revalidates current authorization and the selected format.

## Providers

### Trial Reels and existing visual flows

Either compatible publication payload may optionally include `trialReel:{graduationStrategy:"MANUAL"|"SS_PERFORMANCE"}` for a Reel only. Meta receives `trial_params.graduation_strategy`; Zernio receives `platformSpecificData.trialParams.graduationStrategy`. The exact choice participates in the durable hash. Unsupported/rejected trial publication fails visibly without retrying as a normal Reel. MANUAL leaves subsequent sharing to Instagram; SS_PERFORMANCE delegates graduation to Instagram's performance decision, without promising that it will happen.

To reuse a visual flow, supply all three fields `flowId`, `flowRevision` (64 lowercase hexadecimal characters) and `activateOnPublish:true`. These fields are mutually exclusive with legacy `campaignId`. Choose them from `GET /flows`; no flow definition is accepted from MUSA. The revision freezes every transitive `start_flow` dependency's published version and conversation settings, including paused sources. Dispatch resolves the same account/workspace chain again, copies each Automation and FlowVersion once and rewrites all links to that publication's private IDs. Shared dependencies are deduplicated. Chains allow the engine's five edges and at most 25 distinct flows; cycles and larger/deeper chains are unavailable with explicit reasons. Two Reels using the same source get independent bundles. Original posts, triggers and active states stay unchanged.

Copy and ledger creation share a database transaction and the publication UUID. A losing simultaneous retry rolls its copies back; later retries reuse the original row. Existing payloads without these fields keep their exact historical hash. The additive migration `20261105120000_musa_flow_bundles` adds immutable bundle membership, a GIN index and reservation guards for every private copy and version; deploy it before this processor. No new credentials are required. Never roll back to a processor that activates only the root while a chain publication is pending.

If a selected flow or dependency changed before dispatch, or the chain fails validation, its pre-copy rejection creates a durable `failed` receipt under that same UUID and hash before any provider call. Reasons include `FLOW_CHANGED`, `FLOW_DEPENDENCY_CHANGED`, `FLOW_VERSION_CHANGED`, `FLOW_INVALID`, `FLOW_TRIGGER_REQUIRED`, `FLOW_CHAIN_CYCLE`, `FLOW_CHAIN_DEPTH_LIMIT` and `FLOW_CHAIN_SIZE_LIMIT`. The unique UUID arbitrates with a concurrent accepted attempt: the loser re-reads and returns the winning receipt after checking its exact payload. A missing row after an unknown database error remains an error. HTTP 409 alone is not proof that no concurrent publication happened.

After an exact media ID is confirmed, finalization locks and validates every private copy, binds that ID only to the root and activates the complete bundle in one transaction. Dependencies have no post, any-post or DM trigger and enter through the remapped `start_flow` actions only. A missing/changed member leaves all copies paused and reports failed automation while preserving the Reel. `GET` can finish an interrupted FINALIZE step without another publish call. Legacy campaign selection keeps its earlier paused behavior. Receipts include `automation:{status:"pending"|"active"|"failed",errorCode:string|null}`; pending/active errors are null and failed has a concrete code. Active describes the activation at confirmation, not worker health. A confirmed Meta container without a media ID remains `published` while automation reports `failed/MEDIA_ID_UNAVAILABLE`; the entire bundle stays paused and reserved. These conditions never republish or guess a target.

Provider references: [Meta SDK media parameters](https://github.com/facebook/facebook-python-business-sdk/blob/main/facebook_business/adobjects/iguser.py), [Zernio Instagram trial parameters](https://docs.zernio.com/platforms/instagram).

- Meta: the account must have granted `instagram_business_basic` and `instagram_business_content_publish`. Standard Instagram connection/reconnection keeps the existing automation scopes; it does not request publishing. Workspace owners/admins explicitly choose **Allow video publishing** for a Meta account in the MUSA settings, using `purpose=publish` with the workspace and local account ID. The signed OAuth state binds that account, and the callback rejects a different Instagram identity. Enable the permission in the Meta app before this opt-in; external customer accounts require the applicable Advanced Access/App Review. Returning from OAuth does not prove the scope was granted: the capability check makes a read-only GET to that account's `content_publishing_limit`, which requires both permissions with Instagram Login, and validates the quota response. An exhausted quota still confirms authorization; the publication pipeline checks capacity separately. Errors and invalid responses keep publishing unavailable. The steps are create container, poll readiness, read actual account quota, publish, then record the confirmed media ID. Containers are created when due, not when planning the calendar.
- Zernio: the account health response must confirm `permissions.canPost` and a valid token. A post is scheduled about 30 seconds after dispatch so Zernio handles the video asynchronously. `publishNow` is synchronous and is deliberately not used. The same UUID and original timestamp are reused with `Idempotency-Key` after uncertain creation, only within 23 hours of the first attempt (the documented window is 24 hours). Thereafter the receipt becomes uncertain.

All media and the legacy optional cover must be direct public HTTPS URLs, downloadable by the provider. MUSA/OpenReply do not download or inspect caller-controlled URLs, generate media, or copy files from a sharing webpage. The files must satisfy the selected provider's format, duration and size restrictions. For portable photos use JPEG sRGB, up to 8 MB and aspect ratio 4:5–1.91:1; carousel slides share the first slide's aspect ratio. Zernio documents additional accepted image formats. Video slides are plain video containers, not Reels; do not apply Story-only duration limits. No actual publication is performed by the test suite.

Meta images create a container with `image_url` and then reuse readiness/quota/publish/receipt steps. A carousel creates each child with `is_carousel_item=true`; video children also set `media_type=VIDEO`. The ordered `childContainerIds` array persists progress before another step runs. Each child must reach `FINISHED` before the next child, then a parent with `media_type=CAROUSEL` is created from the ordered IDs. Only the parent enters the publish/confirmation path. `PUBLISHED` on a child never proves publication of the carousel. A write-ahead child-creation marker that loses its response becomes uncertain rather than repeating the POST. Definite rate limits preserve the current step; the same parent is never replaced by recreating children. Containers are created when due, expire after 24 hours and have a separate creation quota.

Zernio receives the same ordered `mediaItems`, preserving image/video types. It retains the asynchronous schedule, stable UUID and original timestamp for idempotent retries. A single video becomes a Reel; multiple items become a carousel.

## Confirmation and campaigns

`published` requires a confirmed Instagram media ID or the existing exact Meta container proof: `confirmation: {source:"meta_container",containerId,status:"PUBLISHED"}` when no media ID/permalink is available. For a carousel this ID is exclusively its parent; the database rejects a saved child as the parent. An interrupted or timed-out Meta publish operation becomes `uncertain`; repeated PUTs return that state without repeating the publish call. Never turn an uncertain result into an automatic retry under a new UUID.

An optional campaign must be paused, belong to this workspace/account, have no assigned post, and not target every post or DMs. A paused “next Reel” draft can be selected. Its target and activation are locked by a database trigger while publication is processing or uncertain, preventing the next-Reel worker from winning a race. After confirmation the exact media ID is assigned, next-Reel flags are cleared, and the campaign stays paused. Campaign activation remains a separate human action.

If the campaign changed or disappeared, a confirmed video remains `published` with `CAMPAIGN_BINDING_CONFLICT`. This reports the failed association without resending the already published video. Permalink lookup failure likewise does not invalidate a confirmed media ID.

A definite failure releases the campaign reservation (the requested campaign remains in the immutable payload). An uncertain result keeps the reservation. Losing access to an already submitted Zernio post is uncertain, since revoking a credential does not cancel the remote post.

Apply all MUSA migrations, including `20261025120000_musa_multiformat`, before serving this version. The migration only adds ordered child progress and constraints; old rows get an empty list and keep their original payload/hash. The ledger is retained when grants are revoked. The API rechecks the grant, granting administrator and account scope on every call. Publish the compatible OpenReply server before enabling new formats in MUSA. Once a carousel has started, do not roll OpenReply back to a Reel-only implementation; keep the additive schema and compatible processor until active publications have resolved.

## Verification

`npm test` covers the state machine and provider boundaries using mocked HTTP. To exercise real PostgreSQL leases, unique reservations and campaign guards, point `MUSA_TEST_DATABASE_URL` at the dedicated local database `postgresql://postgres:postgres@127.0.0.1:57322/openreply_musa_qa`, apply migrations, and run `npx vitest run __tests__/musa-publications.db.test.ts`. The test rejects any other host, port or database, creates its own fixtures, forbids external fetches, and removes only those fixtures.

For an optional socket-free DDL check when `@electric-sql/pglite` is already available in the QA tooling, run `node scripts/qa-musa-multiformat-pglite.mjs`. It applies the repository's migration SQL unchanged to in-memory PostgreSQL WASM, inserts a legacy receipt before the additive migration, and checks ordered progress, parent/child constraints, exact proof, campaign guards and lease CAS predicates. It writes a synthetic report under `progress/`. This is a direct-SQL check, not Prisma transport or concurrency between independent database sessions; the PostgreSQL CI suites remain separate. The script does not install dependencies, read service configuration, expose a socket or contact a provider.

Official contracts: [Meta publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/), [Meta publishing quota](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit.md), [Instagram Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/business-login/), [Meta App Review](https://developers.facebook.com/docs/instagram-platform/app-review/), [Zernio idempotency](https://docs.zernio.com/guides/idempotency), [Zernio create post](https://docs.zernio.com/posts/create-post), [Zernio account health](https://docs.zernio.com/accounts/get-account-health).
