"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import AppIcon from "@/components/app-icon";
import { useWorkspaceSwitch } from "@/components/use-workspace-switch";
import { accountScopedHref } from "@/components/workspace-navigation";
import type { WorkspaceProfile } from "@/components/workspace-profile-switcher";
import { useI18n } from "@/lib/i18n/provider";

const ITEM = "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-accent aria-disabled:opacity-60";

/** Two workspaces can share a name. Their Instagram accounts tell them apart. */
export function instagramSummary(usernames: string[], t: ReturnType<typeof useI18n>["t"]) {
  if (usernames.length === 0) return t("No Instagram account");
  return usernames.length === 1 ? `@${usernames[0]}` : t("{count} connected accounts", { count: usernames.length });
}

export function workspaceInitials(name: string) {
  return name.trim().slice(0, 2).toUpperCase();
}

export default function WorkspaceMenu({ workspaceName, profiles, accountId, photo, onChangePhoto, onNavigate }: {
  workspaceName: string;
  profiles: WorkspaceProfile[];
  accountId: string | null;
  photo: ReactNode;
  onChangePhoto: () => void;
  onNavigate: () => void;
}) {
  const { t } = useI18n();
  const { workspaceId, pending, failed, switchTo } = useWorkspaceSwitch();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const canSwitch = profiles.length > 1;

  useEffect(() => {
    if (!open) return;
    const panel = menu.current;
    (panel?.querySelector<HTMLElement>('[aria-checked="true"]') ?? panel?.querySelector<HTMLElement>('[role^="menuitem"]'))?.focus();
    function closeOutside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function close() {
    trigger.current?.focus();
    setOpen(false);
  }

  function handleMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    // Tab continues from the button, as if the menu had not been there.
    if (event.key === "Tab") { close(); return; }
    // One Escape closes one thing. Pages listen on the window; the phone drawer
    // listens on the document, next to React, so it checks defaultPrevented.
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: -1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items.at(next % items.length)?.focus();
  }

  function choose({ id, instagramAccounts }: WorkspaceProfile) {
    if (id === workspaceId) { close(); return; }
    void switchTo({ key: id, workspaceId: id, accountId: instagramAccounts.length === 1 ? instagramAccounts[0].id : null });
  }

  // It is the first section in Settings, so the link needs no hash: Next repeats
  // the hash of a page that was opened with one. Already there, just scroll to it.
  function manage(event: MouseEvent<HTMLAnchorElement>) {
    const section = document.getElementById("workspaces");
    if (section) { event.preventDefault(); section.scrollIntoView(); }
    setOpen(false);
    onNavigate();
  }

  return <div ref={root} className="relative">
    <button
      ref={trigger}
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(!open)}
      className="-m-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2.5 rounded-lg p-1.5 text-left hover:bg-surface-hover focus-visible:outline-accent"
    >
      {photo}
      <span className="min-w-0 flex-1"><span className="block truncate text-xs font-semibold text-foreground">{workspaceName}</span><span className="mt-0.5 block truncate text-[11px] text-muted">{canSwitch ? t("Switch workspace") : t("Self-hosted")}</span></span>
      <AppIcon name="chevron" className={`size-3 shrink-0 text-muted transition-transform ${open ? "rotate-90" : "-rotate-90"}`} />
    </button>
    {open && <div ref={menu} id={menuId} role="menu" aria-label={t("Workspace")} onKeyDown={handleMenuKey} className="absolute -inset-x-2 bottom-full z-10 mb-3 max-h-[60dvh] overflow-y-auto rounded-xl border border-border bg-surface p-1.5 shadow-lg">
      {canSwitch && <div role="group" aria-label={t("Switch workspace")} className="mb-1.5 border-b border-border pb-1.5">
        {profiles.map((profile) => {
          const current = profile.id === workspaceId;
          return <button key={profile.id} type="button" role="menuitemradio" aria-checked={current} aria-disabled={pending ? true : undefined} tabIndex={-1} onClick={() => choose(profile)} className={ITEM}>
            <span aria-hidden="true" className="brand-avatar-frame flex size-8 shrink-0 items-center justify-center text-[11px] font-semibold text-muted">{workspaceInitials(profile.name)}</span>
            <span className="min-w-0 flex-1"><span className={`block break-words ${current ? "font-semibold" : ""}`}>{profile.name}</span><span className="mt-0.5 block truncate text-[11px] text-muted">{pending === profile.id ? t("Switching workspace…") : instagramSummary(profile.instagramAccounts.map(({ username }) => username), t)}</span></span>
            {current && <AppIcon name="check" className="size-3.5 shrink-0" />}
          </button>;
        })}
        {failed && <p role="alert" className="px-2 py-1.5 text-xs text-error">{t("Something went wrong. Try again.")}</p>}
      </div>}
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); onChangePhoto(); }} className={ITEM}>{t("Change profile photo")}</button>
      <Link role="menuitem" tabIndex={-1} href={accountScopedHref("/settings", accountId)} onClick={manage} className={ITEM}>{t("Manage workspaces")}</Link>
    </div>}
  </div>;
}
