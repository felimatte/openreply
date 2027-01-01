"use client";

import { useWorkspaceSwitch } from "@/components/use-workspace-switch";
import { useI18n } from "@/lib/i18n/provider";

export interface WorkspaceProfile {
  id: string;
  name: string;
  instagramAccounts: { id: string; username: string }[];
}

export default function WorkspaceProfileSwitcher({ profiles, accountId }: {
  profiles: WorkspaceProfile[];
  accountId: string | null;
}) {
  const { t } = useI18n();
  const { workspaceId, pending, failed, switchTo } = useWorkspaceSwitch();
  const options = profiles.flatMap(({ id, name, instagramAccounts }) => [
    ...(instagramAccounts.length === 1 ? [] : [{
      key: `workspace:${id}`,
      workspaceId: id,
      accountId: null,
      label: instagramAccounts.length ? `${name} · ${t("All accounts")}` : name,
    }]),
    ...instagramAccounts.map((account) => ({
      key: `account:${account.id}`,
      workspaceId: id,
      accountId: account.id,
      label: `@${account.username} · ${name}`,
    })),
  ]);
  const active = options.find((option) => option.workspaceId === workspaceId && option.accountId === accountId)
    ?? options.find((option) => option.workspaceId === workspaceId);

  function switchProfile(key: string) {
    const next = options.find((option) => option.key === key);
    if (next && next.key !== active?.key) void switchTo(next);
  }

  return <div className="relative min-w-0">
    <select
      aria-label={t("Switch workspace")}
      title={active?.label}
      value={pending || active?.key || ""}
      onChange={(event) => switchProfile(event.target.value)}
      disabled={Boolean(pending)}
      className="min-h-10 w-full max-w-40 truncate rounded-lg border border-border bg-surface px-2 text-xs font-medium text-foreground focus-visible:outline-accent sm:max-w-64 sm:px-3"
    >
      {options.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
    </select>
    {failed && <p role="alert" className="absolute right-0 top-full mt-2 w-48 rounded-lg border border-border bg-surface p-2 text-xs text-error shadow-md">{t("Something went wrong. Try again.")}</p>}
  </div>;
}
