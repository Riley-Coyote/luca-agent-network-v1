import * as React from "react";

/**
 * Whether the shell's frame is drawn, as AppShell decided it once
 * (`useShellFrameEnabled`). Reading this subscribes to nothing, so a
 * component with the frame off adds no listener of its own. Outside AppShell
 * (unit tests) it reads false: the frame off.
 */
export const ShellFrameDrawn = React.createContext(false);
