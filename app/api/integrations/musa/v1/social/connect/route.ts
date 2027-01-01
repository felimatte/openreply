import { MusaIntegrationError, musaErrorResponse, musaJson } from "@/lib/integrations/musa/errors";
import { requireSocialCaller, socialConnectInput } from "@/lib/integrations/musa/social-policy";
import { startSocialConnection, toSocialError } from "@/lib/integrations/musa/social-zernio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 20;

export async function POST(request: Request) {
  try {
    const caller = await requireSocialCaller(request);
    const input = socialConnectInput.safeParse(await request.json().catch(() => null));
    if (!input.success) throw new MusaIntegrationError(400, "INVALID_PAYLOAD", "Choose Facebook or TikTok and a valid return address.");
    return musaJson(await startSocialConnection(caller, input.data));
  } catch (error) {
    return musaErrorResponse(toSocialError(error));
  }
}
