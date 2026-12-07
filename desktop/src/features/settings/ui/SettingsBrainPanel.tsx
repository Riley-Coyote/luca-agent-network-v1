import * as React from "react";
import { useRouterState } from "@tanstack/react-router";
import { Activity, GitBranch, RefreshCw } from "lucide-react";

import { BrainView, type BrainViewMode } from "@/features/luca/brain/BrainView";
import {
  useConnectedBrainInventoryQuery,
  useWhatTheyCanRead,
} from "@/features/luca/brain/hooks";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { SettingsSectionHeader } from "./SettingsSectionHeader";

function readInitialView(search: Record<string, unknown>): BrainViewMode {
  return search.view === "activity" ? "activity" : "connections";
}

/**
 * Account-wide Brain configuration ("What they can read") inside Settings.
 * Individual minds inherit these connected sources and can grant or restrict
 * specific sources from their own Settings tab (`BrainMindAccess`).
 */
export function SettingsBrainPanel() {
  const routeView = useRouterState({
    select: (state) =>
      readInitialView(state.location.search as Record<string, unknown>),
  });
  const [view, setView] = React.useState<BrainViewMode>(routeView);
  React.useEffect(() => {
    setView(routeView);
  }, [routeView]);

  const connected = useConnectedBrainInventoryQuery();
  const reads = useWhatTheyCanRead(true);

  return (
    <section className="min-w-0" data-testid="settings-brain-reading">
      <SettingsSectionHeader
        action={
          <Button
            aria-label="Scan for Brain sources"
            disabled={connected.isFetching}
            onClick={() => void connected.refetch()}
            size="sm"
            type="button"
            variant="ghost"
          >
            <RefreshCw
              className={cn(
                "mr-1.5 size-3.5",
                connected.isFetching &&
                  "animate-spin motion-reduce:animate-none",
              )}
            />
            Scan again
          </Button>
        }
        description={
          reads
            ? `${reads}. Set all-agent sources here; override privileges or restrictions per agent on their own Settings tab.`
            : "Connect repositories, tool histories, and folders across your agents. Override privileges or restrictions per agent on their own Settings tab."
        }
        title="What they can read"
      />

      <div
        aria-label="What they can read views"
        className="mb-6 flex border-b border-border/45"
        role="tablist"
      >
        <SectionTab
          active={view === "connections"}
          icon={GitBranch}
          label="Sources"
          onClick={() => setView("connections")}
          testId="settings-brain-tab-sources"
        />
        <SectionTab
          active={view === "activity"}
          icon={Activity}
          label="Read log"
          onClick={() => setView("activity")}
          testId="settings-brain-tab-activity"
        />
      </div>

      <BrainView view={view} />
    </section>
  );
}

function SectionTab({
  active,
  icon: Icon,
  label,
  onClick,
  testId,
}: {
  active: boolean;
  icon: typeof Activity;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      aria-selected={active}
      className={cn(
        "relative flex items-center gap-2 px-3 pb-3 pt-1 text-sm transition-colors focus-visible:outline-1 focus-visible:outline-offset-[-1px] focus-visible:outline-ring",
        active
          ? "text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
      data-testid={testId}
      onClick={onClick}
      role="tab"
      type="button"
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
      {active ? (
        <span className="absolute inset-x-2 bottom-0 h-px bg-foreground" />
      ) : null}
    </button>
  );
}
