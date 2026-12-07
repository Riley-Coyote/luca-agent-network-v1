import * as React from "react";
import { getVersion } from "@tauri-apps/api/app";
import { ArrowLeft, Menu } from "lucide-react";

import { ShellSettingsMarks } from "@/app/shell/ShellMarks";
import { PlacePageHead } from "@/app/shell/placeRails/PlacePageHead";
import { SETTINGS_SECTION_FACES } from "@/app/shell/placeRails/placeFaces";
import { useShellFrameEnabled } from "@/shared/features/useShellFrameEnabled";
import { topChromeBackdrop } from "@/shared/layout/chromeLayout";
import { cn } from "@/shared/lib/cn";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/shared/ui/sidebar";
import { SidebarMenuLabel } from "@/shared/ui/sidebar-menu-label";
import { NavigationTransition } from "@/shared/ui/NavigationTransition";
import {
  renderSettingsSection,
  settingsSectionLabel,
  settingsSections,
  type SettingsPanelProps,
  type SettingsSection,
} from "./SettingsPanels";

export {
  DEFAULT_SETTINGS_SECTION,
  type SettingsSection,
} from "./SettingsPanels";

type SettingsViewProps = SettingsPanelProps & {
  onClose: () => void;
  onSectionChange: (section: SettingsSection) => void;
  section: SettingsSection;
};

const settingsNavGroups: Array<{
  label: string;
  sections: SettingsSection[];
}> = [
  {
    label: "Account",
    sections: ["profile", "security"],
  },
  {
    label: "Experience",
    sections: ["appearance", "notifications", "mobile", "shortcuts"],
  },
  {
    label: "Agent system",
    sections: ["agents", "connections", "brain", "defaults"],
  },
  {
    label: "Application",
    sections: ["diagnostics", "updates", "about"],
  },
];

function SettingsSectionButton({
  active,
  onSelect,
  section,
}: {
  active: boolean;
  onSelect: (section: SettingsSection) => void;
  section: (typeof settingsSections)[number];
}) {
  const Icon = section.icon;

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        aria-pressed={active}
        data-testid={`settings-nav-${section.value}`}
        isActive={active}
        onClick={() => onSelect(section.value)}
        tooltip={section.label}
        type="button"
      >
        <Icon
          className={cn(
            "h-4 w-4 shrink-0 transition-colors",
            active ? "text-sidebar-active-foreground" : "text-ink-muted",
          )}
        />
        <SidebarMenuLabel>{section.label}</SidebarMenuLabel>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

type SettingsNavGroup = {
  label: string;
  sections: Array<(typeof settingsSections)[number]>;
};

/** Up and down move between the section list's rows, as on the rail. */
function sectionListKeys(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("[data-settings-row]"),
  ];
  const index = rows.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "ArrowDown" ? index + 1 : index - 1;
  rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
}

/**
 * The section list as the rail's card holds it under the shell's frame
 * (SHELL_SPEC.md, "Settings"): its groups in the rail's structure voice,
 * its sections as the rail's rows (the study's "conversations rail"), the
 * current one on a plate. Styles: `app/shell/shell-settings.css`.
 */
function SettingsFrameSectionList({
  groups,
  onSelect,
  section,
}: {
  groups: SettingsNavGroup[];
  onSelect: (section: SettingsSection) => void;
  section: SettingsSection;
}) {
  const id = React.useId();
  return (
    <nav
      aria-label="Settings sections"
      className="luca-settings-list"
      data-testid="settings-section-list"
      onKeyDown={sectionListKeys}
    >
      {/* Where you are: the sliding mark beneath the rows (WP-09a). */}
      <ShellSettingsMarks />
      {groups.map((group, index) => (
        <section
          aria-labelledby={`${id}-${index}`}
          className="luca-settings-group"
          key={group.label}
        >
          <div
            className="luca-settings-group-head type-eyebrow"
            id={`${id}-${index}`}
          >
            {group.label}
          </div>
          {group.sections.map((entry) => {
            const current = entry.value === section;
            return (
              <button
                aria-current={current ? "page" : undefined}
                className="luca-settings-row text-sm"
                data-current={current ? "true" : undefined}
                data-settings-row=""
                data-testid={`settings-nav-${entry.value}`}
                key={entry.value}
                onClick={() => onSelect(entry.value)}
                type="button"
              >
                <SettingsRowFace section={entry.value} />
                <span className="luca-settings-row-name">
                  {settingsSectionLabel(entry.value, true)}
                </span>
              </button>
            );
          })}
        </section>
      ))}
    </nav>
  );
}

/** A section's face, as every rail row leads with one (BETA14_RELEASE.md
 *  WP-40, Decided 2): its line drawing, the lab's Settings rail's. */
function SettingsRowFace({ section }: { section: SettingsSection }) {
  const Face = SETTINGS_SECTION_FACES[section];
  return (
    <span aria-hidden className="luca-settings-row-face">
      <Face />
    </span>
  );
}

export function SettingsView({
  currentPubkey,
  fallbackDisplayName,
  isUpdatingDesktopNotifications,
  notificationErrorMessage,
  notificationPermission,
  notificationSettings,
  onClose,
  onSectionChange,
  onSetDesktopNotificationsEnabled,
  onSetHomeBadgeEnabled,
  onSetSlotAlertsEnabled,
  onSetNotifyWhileViewing,
  onSetAllSlotAlertsEnabled,
  onSetSoundForSlot,
  section,
}: SettingsViewProps) {
  const {
    isMobile,
    open: sidebarOpen,
    setOpen: setSidebarOpen,
    setOpenMobile,
  } = useSidebar();
  const visibleSections = settingsSections;
  // The shell's frame (SHELL_SPEC.md, "Settings"): the frame stays, the
  // section list takes the rail card's place and the panels the
  // conversation card's.
  const frame = useShellFrameEnabled();
  // The section's own face on the head's tile (WP-33, Decided 1).
  const SectionFace = SETTINGS_SECTION_FACES[section];

  const [isLoaded, setIsLoaded] = React.useState(false);
  const [appVersion, setAppVersion] = React.useState<string | null>(null);

  React.useEffect(() => {
    const frameId = window.requestAnimationFrame(() => setIsLoaded(true));
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  React.useEffect(() => {
    void getVersion()
      .then(setAppVersion)
      .catch(() => setAppVersion(null));
  }, []);

  React.useEffect(() => {
    if (!visibleSections.some((entry) => entry.value === section)) {
      onSectionChange(visibleSections[0]?.value ?? "appearance");
    }
  }, [onSectionChange, section]);

  // Under the frame the section list opens and closes like the rail, so
  // nothing forces it open.
  React.useEffect(() => {
    if (!frame && !isMobile && !sidebarOpen) {
      setSidebarOpen(true);
    }
  }, [frame, isMobile, setSidebarOpen, sidebarOpen]);

  React.useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const visibleSectionByValue = React.useMemo(
    () => new Map(visibleSections.map((entry) => [entry.value, entry])),
    [],
  );
  const visibleNavGroups = React.useMemo(
    () =>
      settingsNavGroups
        .map((group) => ({
          ...group,
          sections: group.sections
            .map((value) => visibleSectionByValue.get(value))
            .filter((entry) => entry != null),
        }))
        .filter((group) => group.sections.length > 0),
    [visibleSectionByValue],
  );
  const activeSectionLabel =
    visibleSectionByValue.get(section)?.label ?? "Settings";
  const activeGroupLabel =
    visibleNavGroups.find((group) =>
      group.sections.some((entry) => entry.value === section),
    )?.label ?? "Settings";
  const panel = renderSettingsSection(section, {
    currentPubkey,
    fallbackDisplayName,
    isUpdatingDesktopNotifications,
    notificationErrorMessage,
    notificationPermission,
    notificationSettings,
    onSetDesktopNotificationsEnabled,
    onSetHomeBadgeEnabled,
    onSetSlotAlertsEnabled,
    onSetNotifyWhileViewing,
    onSetAllSlotAlertsEnabled,
    onSetSoundForSlot,
  });
  const selectSection = React.useCallback(
    (nextSection: SettingsSection) => {
      onSectionChange(nextSection);
      if (isMobile) setOpenMobile(false);
    },
    [isMobile, onSectionChange, setOpenMobile],
  );

  return (
    <>
      <Sidebar
        className="!border-r-0"
        collapsible="offcanvas"
        data-luca-settings-list={frame ? "" : undefined}
        data-testid="settings-sidebar"
        frame={frame}
        variant="sidebar"
      >
        {frame ? (
          // One scroll for the list and the build: with room the version
          // rests at the card's foot, without it follows the last row.
          <div
            className="luca-settings-scroll"
            data-testid="settings-section-scroll"
          >
            <SettingsFrameSectionList
              groups={visibleNavGroups}
              onSelect={selectSection}
              section={section}
            />
            {appVersion ? (
              <p
                className="luca-settings-version text-2xs"
                data-testid="settings-version"
              >
                v{appVersion}
              </p>
            ) : null}
          </div>
        ) : (
          <>
            <div
              aria-hidden="true"
              className={cn("shrink-0", topChromeBackdrop.height)}
              data-tauri-drag-region
            />
            <SidebarHeader
              className="cursor-default select-none pb-0 pt-3"
              data-tauri-drag-region
            >
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    data-testid="settings-back-to-app"
                    onClick={onClose}
                    tooltip="Back to app"
                    type="button"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    <span>Back to app</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarHeader>

            <SidebarContent>
              {visibleNavGroups.map((group) => (
                <SidebarGroup key={group.label}>
                  <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu
                      aria-label={`${group.label} settings sections`}
                    >
                      {group.sections.map((entry) => (
                        <SettingsSectionButton
                          active={entry.value === section}
                          key={entry.value}
                          onSelect={selectSection}
                          section={entry}
                        />
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              ))}
            </SidebarContent>

            <SidebarFooter>
              {appVersion ? (
                <p
                  className="px-2 pb-1 text-xs text-ink-faint"
                  data-buzz-sidebar-secondary
                  data-testid="settings-version"
                >
                  v{appVersion}
                </p>
              ) : null}
            </SidebarFooter>
          </>
        )}
      </Sidebar>

      <SidebarInset
        className={cn(
          "isolate relative min-h-0 min-w-0 overflow-hidden bg-sidebar",
          // Under the frame the card holds still, as every place's does; only
          // the section's content arrives (NavigationTransition).
          !frame && "motion-safe:transition-opacity motion-safe:duration-200",
          !frame && (isLoaded ? "opacity-100" : "opacity-0"),
        )}
        data-buzz-shadow-viewport
        data-luca-settings-card-host={frame ? "" : undefined}
        data-testid="settings-view"
      >
        {frame ? null : (
          <div
            aria-hidden="true"
            className={cn("relative z-10 shrink-0", topChromeBackdrop.height)}
            data-tauri-drag-region
          />
        )}
        {/* Under the frame the lip is the narrow window's header too: its
            toggle opens the section list, back and Conversations leave. */}
        {isMobile && !frame ? (
          <header className="relative z-20 flex h-12 shrink-0 items-center justify-between border-b border-border/55 px-3">
            <button
              aria-label="Back to app"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-sm text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
              onClick={onClose}
              type="button"
            >
              <ArrowLeft className="size-4" />
              App
            </button>
            <span className="truncate px-3 text-sm font-medium">
              {activeSectionLabel}
            </span>
            <button
              aria-label="Open settings navigation"
              className="inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => setOpenMobile(true)}
              type="button"
            >
              <Menu className="size-4" />
            </button>
          </header>
        ) : null}
        {/* The same card recipe as the conversation: the shell rule supplies
            margins, radius, border and background in both modes. Local
            margin/radius/shadow classes forked this surface from the card it
            is supposed to match — and the old .dark-gated rule left it with
            no border or background at all in light palettes. */}
        <div
          className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
          data-buzz-content-surface
          data-luca-conversation-surface
          data-testid="settings-content-surface"
        >
          {frame ? (
            // The shared place page (WP-17, 1): 30 / 28 in from the card,
            // the head and the section on one axis 640 wide, centred on the
            // card; the group's name over the section's. It is the content
            // plane every place's page is, so Settings arrives by the
            // places' order as they do (WP-17, 4).
            <section
              className="luca-place-page [view-transition-name:luca-content]"
              data-luca-settings-page=""
              data-testid="settings-content-scroll"
            >
              <div className="luca-place-page-axis">
                <NavigationTransition
                  className="min-h-full w-full"
                  contentClassName="flex min-h-full w-full flex-col"
                  transitionKey={section}
                  variant="section"
                >
                  <PlacePageHead
                    eyebrow={activeGroupLabel}
                    face={<SectionFace />}
                    title={settingsSectionLabel(section, true)}
                  />
                  <div data-testid={`settings-panel-${section}`}>{panel}</div>
                </NavigationTransition>
              </div>
            </section>
          ) : (
            <section
              className="min-h-0 flex-1 overflow-y-auto px-5 pb-12 pt-6 sm:px-6"
              data-testid="settings-content-scroll"
            >
              <NavigationTransition
                className={cn(
                  "mx-auto min-h-full w-full",
                  section === "agents" ? "max-w-6xl" : "max-w-4xl",
                )}
                contentClassName="flex min-h-full w-full flex-col gap-4"
                transitionKey={section}
                variant="section"
              >
                <div data-testid={`settings-panel-${section}`}>{panel}</div>
              </NavigationTransition>
            </section>
          )}
        </div>
      </SidebarInset>
    </>
  );
}
