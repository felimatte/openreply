"use client";

import { usePathname } from "next/navigation";
import { useState } from "react";
import { accountScopedHref, workspaceSection } from "@/components/workspace-navigation";
import { useWorkspaceId } from "@/components/workspace-request-boundary";

/** Opens another workspace or account without leaving the current section. */
export function useWorkspaceSwitch() {
  const workspaceId = useWorkspaceId();
  const pathname = usePathname();
  const [pending, setPending] = useState("");
  const [failed, setFailed] = useState(false);

  async function switchTo(target: { key: string; workspaceId: string; accountId: string | null }) {
    if (pending) return;
    setPending(target.key);
    setFailed(false);
    try {
      if (target.workspaceId !== workspaceId) {
        const response = await fetch("/api/workspaces/select", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId: target.workspaceId }),
        });
        if (!response.ok) throw new Error("Workspace switch failed");
      }
      // A document navigation installs the selected workspace's request and cache scope.
      window.location.assign(accountScopedHref(workspaceSection(pathname), target.accountId));
    } catch {
      setPending("");
      setFailed(true);
    }
  }

  return { workspaceId, pending, failed, switchTo };
}
