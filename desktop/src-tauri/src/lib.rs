#![recursion_limit = "256"] // Deep Tauri command futures exceed the default layout query depth.
                            // `diag` first and `#[macro_use]`: `luca_log!` has to be in scope for every
                            // module declared below it.
#[macro_use]
mod diag;
mod app_state;
mod archive;
mod commands;
mod data_dir;
mod deep_link;
mod event_sync;
mod events;
mod first_run;
mod huddle;
mod local_relay;
mod luca;
mod managed_agents;
mod media_proxy;
#[cfg(feature = "mesh-llm")]
mod mesh_llm;
#[cfg(not(feature = "mesh-llm"))]
mod mesh_llm_stubs;
mod migration;
#[cfg(test)]
mod model_tests;
mod models;
mod native_glass;
mod native_websocket;
mod nostr_bind;
pub mod nostr_convert;
mod prevent_sleep;
mod ptt_shortcut;
mod relay;
mod relay_admission;
mod reset;
mod secret_store;
mod shutdown;
mod templates;
mod util;
use crate::data_dir::BuzzPathExt;
use app_state::{build_app_state, resolve_persisted_identity, AppState};
use commands::*;
use deep_link::{
    acknowledge_pending_community_deep_link, handle_deep_link_url,
    take_pending_community_deep_link, PendingCommunityDeepLinks,
};
use huddle::audio_output::{
    get_audio_output_device, list_audio_output_devices, set_audio_output_device,
};
use huddle::reconnect::reconnect_huddle_audio;
use huddle::{
    add_agent_to_huddle, check_pipeline_hotstart, confirm_huddle_active, download_voice_models,
    end_huddle, get_huddle_agent_pubkeys, get_huddle_state, get_model_status, get_voice_input_mode,
    join_huddle, leave_huddle, push_audio_pcm, set_huddle_transcription_enabled, set_tts_enabled,
    set_voice_input_mode, speak_agent_message, start_huddle, start_stt_pipeline,
};
use managed_agents::{backfill_persona_snapshots, ensure_nest, try_regenerate_nest};
#[cfg(not(feature = "mesh-llm"))]
use mesh_llm_stubs::*;
#[cfg(all(feature = "mesh-llm", target_os = "macos"))]
use shutdown::{hard_exit_after_mesh_shutdown, relaunch_after_mesh_shutdown};
use shutdown::{is_restart_request, shut_down_app};

/// Native messaging helper entry runs before Tauri/single-instance and does not
/// launch another app, collect data, or adopt a caller-specified owner scope.
#[cfg(unix)]
pub fn browser_awareness_native_host_entry() -> Option<i32> {
    luca::companion_awareness::browser_runtime::browser_awareness_native_host_entry()
}
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
#[cfg(target_os = "macos")]
use tauri::Listener;
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};
use url::Url;

#[cfg(target_os = "macos")]
const INITIAL_RENDER_READY_EVENT: &str = "initial-render-ready";

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
        && left.username().is_empty()
        && left.password().is_none()
        && right.username().is_empty()
        && right.password().is_none()
}

fn is_packaged_shell_url(url: &Url) -> bool {
    if url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
    {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        return url.scheme() == "http"
            && url.host_str() == Some("tauri.localhost")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none();
    }
    #[cfg(not(target_os = "windows"))]
    false
}

fn allows_shell_navigation_for(url: &Url, dev_url: Option<&Url>) -> bool {
    if url.as_str() == "about:blank" || is_packaged_shell_url(url) {
        return true;
    }
    if dev_url.is_some_and(|origin| same_origin(origin, url)) {
        return true;
    }
    luca::artifacts::presentation::allows_navigation(url) || commands::allows_navigation(url)
}

fn allows_shell_navigation<R: tauri::Runtime>(webview: &tauri::Webview<R>, url: &Url) -> bool {
    let dev_url = if tauri::is_dev() {
        webview.app_handle().config().build.dev_url.as_ref()
    } else {
        None
    };
    allows_shell_navigation_for(url, dev_url)
}

fn reveal_initial_window<R: tauri::Runtime>(window: &tauri::Window<R>) {
    if let Err(error) = window.show() {
        luca_log!(warn, "buzz-desktop: failed to reveal main window: {error}");
        return;
    }
    if let Err(error) = window.set_focus() {
        luca_log!(warn, "buzz-desktop: failed to focus main window: {error}");
    }
}

/// The onboarding card, not a workspace: a stranger's first launch opens at
/// card size instead of the maximized geometry `tauri.conf.json` declares.
///
/// These ARE the card's own dimensions (`POLYPHONIC_CARD_WIDTH` /
/// `POLYPHONIC_CARD_HEIGHT` in `polyphonicOnboardingGeometry.ts`), and they
/// are the window's INNER size — `set_size` maps to `set_inner_size` — so the
/// card fills the window edge to edge with no transparent margin around it.
/// The card drops its own 2rem gutter while it floats, for the same reason.
const FIRST_RUN_WINDOW_WIDTH: f64 = 1040.0;
const FIRST_RUN_WINDOW_HEIGHT: f64 = 584.0;

/// Size the main window for a first run. An owner who has completed onboarding
/// keeps their restored geometry — see `first_run::is_confirmed_first_run`,
/// which the reveal plugin asks once and hands to everything that depends on
/// the answer. This never calls `restore_state`, which would deadlock against
/// the window-state plugin.
fn size_window_for_first_run(window: &tauri::Window, first_run: bool) {
    if !first_run {
        return;
    }
    if let Err(error) = window.unmaximize() {
        luca_log!(
            warn,
            "buzz-desktop: failed to unmaximize the first-run window: {error}"
        );
    }
    if let Err(error) = window.set_size(tauri::LogicalSize::new(
        FIRST_RUN_WINDOW_WIDTH,
        FIRST_RUN_WINDOW_HEIGHT,
    )) {
        luca_log!(
            warn,
            "buzz-desktop: failed to size the first-run window: {error}"
        );
        return;
    }
    commands::center_on_current_monitor(window);
}

/// What the window-state plugin keeps: everything but visibility, which the
/// reveal below owns.
fn window_state_flags() -> StateFlags {
    StateFlags::all() & !StateFlags::VISIBLE
}

/// The window's first size, before anyone has set one (SHELL_BUILD.md,
/// WP-09a): 1440 × 900, or the screen's usable area less 40 on each side
/// when that is smaller, never under the window's minimum (800 × 500,
/// `tauri.conf.json`). Logical points.
const FIRST_WINDOW_WIDTH: f64 = 1440.0;
const FIRST_WINDOW_HEIGHT: f64 = 900.0;
const FIRST_WINDOW_MARGIN: f64 = 40.0;
const MIN_WINDOW_WIDTH: f64 = 800.0;
const MIN_WINDOW_HEIGHT: f64 = 500.0;

/// The first size for a screen whose usable area (less the menu bar and
/// the Dock) is `usable_width` × `usable_height` points.
fn first_window_size(usable_width: f64, usable_height: f64) -> (f64, f64) {
    let fit = |preferred: f64, usable: f64, minimum: f64| {
        preferred
            .min(usable - 2.0 * FIRST_WINDOW_MARGIN)
            .max(minimum)
    };
    (
        fit(FIRST_WINDOW_WIDTH, usable_width, MIN_WINDOW_WIDTH),
        fit(FIRST_WINDOW_HEIGHT, usable_height, MIN_WINDOW_HEIGHT),
    )
}

/// Whether the window-state plugin holds a saved geometry for `label`: what
/// the person last set, which it restores (maximized included).
fn has_saved_window_state<R: tauri::Runtime>(app: &tauri::AppHandle<R>, label: &str) -> bool {
    let Ok(dir) = app.path().app_config_dir() else {
        return false;
    };
    let Ok(raw) = std::fs::read(dir.join(app.filename())) else {
        return false;
    };
    serde_json::from_slice::<serde_json::Value>(&raw)
        .map(|states| states.get(label).is_some())
        .unwrap_or(false)
}

/// The main window's first open: the first size, centred on the screen it
/// is on, not maximized. Every later open restores what was last set.
fn size_window_for_first_open(window: &tauri::Window) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        luca_log!(info, "buzz-desktop: no monitor to size the first window on");
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (width, height) = first_window_size(
        f64::from(area.size.width) / scale,
        f64::from(area.size.height) / scale,
    );
    if let Err(error) = window.unmaximize() {
        luca_log!(
            warn,
            "buzz-desktop: failed to unmaximize the first window: {error}"
        );
    }
    if let Err(error) = window.set_size(tauri::LogicalSize::new(width, height)) {
        luca_log!(
            warn,
            "buzz-desktop: failed to size the first window: {error}"
        );
        return;
    }
    commands::center_on_current_monitor(window);
}

/// How long the window rests before its geometry is written down.
const WINDOW_STATE_SAVE_DEBOUNCE_MS: u64 = 600;

/// The window-state plugin saves only on a normal quit, so a crash or a
/// kill lost the size. Also save once a resize or a move has rested. On the
/// main thread, as the plugin's own save at quit is: it holds its cache
/// while it reads the window, and the window answers on the main thread.
fn save_window_state_as_it_changes(window: &tauri::Window) {
    let generation = Arc::new(AtomicU64::new(0));
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if !matches!(
            event,
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
        ) {
            return;
        }
        let current = generation.fetch_add(1, Ordering::SeqCst) + 1;
        let generation = generation.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(
                WINDOW_STATE_SAVE_DEBOUNCE_MS,
            ))
            .await;
            if generation.load(Ordering::SeqCst) != current {
                return;
            }
            let saver = app.clone();
            if let Err(error) = app.run_on_main_thread(move || {
                if let Err(error) = saver.save_window_state(window_state_flags()) {
                    luca_log!(
                        warn,
                        "buzz-desktop: failed to save the window's state: {error}"
                    );
                }
            }) {
                luca_log!(
                    warn,
                    "buzz-desktop: failed to schedule the window's save: {error}"
                );
            }
        });
    });
}

#[cfg(target_os = "macos")]
fn set_initial_window_backing<R: tauri::Runtime>(window: &tauri::Window<R>) {
    // The window remains transparent at runtime for vibrancy. Use an opaque
    // native backing only across the first visible frames so the previous app
    // cannot show through before WebKit has submitted its first surface.
    if let Err(error) = window.set_background_color(Some(tauri::window::Color(17, 21, 24, 255))) {
        luca_log!(
            warn,
            "buzz-desktop: failed to set initial window backing: {error}"
        );
    }
}

#[cfg(target_os = "macos")]
async fn clear_initial_window_backing<R: tauri::Runtime>(window: &tauri::Window<R>) {
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    if let Err(error) = window.set_background_color(None) {
        luca_log!(
            warn,
            "buzz-desktop: failed to clear initial window backing: {error}"
        );
    }
}

#[cfg(target_os = "macos")]
async fn wait_for_stable_initial_window_geometry<R: tauri::Runtime>(window: &tauri::Window<R>) {
    const MAX_POLLS: usize = 120;
    const REQUIRED_STABLE_POLLS: usize = 4;

    let mut previous_bounds = None;
    let mut stable_polls = 0;

    for _ in 0..MAX_POLLS {
        // Accept whatever geometry the window-state plugin restores — maximized
        // or a normal saved size. macOS applies the restore asynchronously, so
        // we only need consecutive identical outer bounds to know it settled.
        // Gating on `is_maximized()` here would leave `bounds` permanently
        // `None` for restored non-maximized windows and stall the reveal until
        // the poll timeout.
        let bounds = match (window.outer_position(), window.outer_size()) {
            (Ok(position), Ok(size)) => Some((position.x, position.y, size.width, size.height)),
            _ => None,
        };

        if bounds.is_some() && bounds == previous_bounds {
            stable_polls += 1;
            if stable_polls >= REQUIRED_STABLE_POLLS {
                return;
            }
        } else {
            stable_polls = 0;
        }
        previous_bounds = bounds;

        tokio::time::sleep(std::time::Duration::from_millis(16)).await;
    }

    luca_log!(
        info,
        "buzz-desktop: initial window geometry did not settle before reveal timeout"
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // mesh-llm's async chains (model download, node start/join) overflow
    // tokio's default 2 MiB worker stacks — a stack-guard SIGABRT, not a
    // panic. Upstream mesh-llm and mesh-console both run on 8 MiB worker
    // stacks for this reason; give Tauri's command runtime the same headroom
    // before anything else touches tauri::async_runtime.
    #[cfg(feature = "mesh-llm")]
    match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(crate::mesh_llm::MESH_WORKER_STACK_SIZE)
        .build()
    {
        Ok(runtime) => {
            tauri::async_runtime::set(runtime.handle().clone());
            // Keep the runtime alive for the process lifetime; dropping it
            // would shut down the workers Tauri now depends on.
            std::mem::forget(runtime);
            luca_log!(
                info,
                "buzz-mesh: installed tokio runtime with {} MiB worker stacks",
                crate::mesh_llm::MESH_WORKER_STACK_SIZE / (1024 * 1024)
            );
        }
        Err(error) => {
            // Fall back to Tauri's default runtime: the app still works,
            // only deep mesh-llm futures are at risk of stack overflow.
            luca_log!(
                warn,
                "buzz-mesh: failed to build big-stack tokio runtime, using default: {error}"
            );
        }
    }

    // Bound here rather than inline at `build` because the first-run answer has
    // to be known while the plugin chain is still being assembled: the init
    // script that carries it into the webview is a plugin, and Tauri creates
    // the config-declared main window before the `setup` hook runs. The
    // identifier comes from this same context, so the directory probed below is
    // the one the running app will use.
    let context = tauri::generate_context!();
    let first_run_at_launch =
        first_run::is_confirmed_first_run_before_app(&context.config().identifier);

    let builder = tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("shell-navigation-policy")
                .on_navigation(allows_shell_navigation)
                .build(),
        )
        // Before the document is parsed, so `index.html`'s pre-paint seed can
        // read it and a new owner never sees the previous owner's theme.
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("first-run-flag")
                .js_init_script(first_run::init_script(first_run_at_launch))
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Focus the existing window when a duplicate instance launches.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
            // Forward any deep link URLs from the duplicate launch.
            for arg in &argv {
                if deep_link::has_supported_deep_link_prefix(arg) {
                    handle_deep_link_url(app, arg);
                }
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // Visibility is excluded: the native reveal plugin below
                // shows the window after saved geometry has been restored.
                .with_state_flags(window_state_flags())
                .build(),
        )
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("initial-window-reveal")
                .on_webview_ready(|webview| {
                    if webview.label() != "main" {
                        return;
                    }

                    // macOS applies the restored geometry asynchronously. Wait
                    // for several identical outer bounds and for React to
                    // commit the startup surface before revealing it.
                    let window = webview.window();
                    let first_run = first_run::is_confirmed_first_run(window.app_handle());
                    // No geometry saved yet (and not the onboarding card's
                    // first run, which has its own size): the first size.
                    let first_open =
                        !first_run && !has_saved_window_state(window.app_handle(), "main");

                    #[cfg(target_os = "macos")]
                    {
                        // AppKit draws a hairline under an overlay title bar
                        // whatever the web side paints there. The main
                        // window's top chrome owns its own edges; this is a
                        // second line nothing in CSS can reach.
                        commands::set_titlebar_separator_hidden(&window, true);

                        // Apple's glass beneath the page, for the frame and
                        // the rail (macOS 26 and later; native_glass.rs).
                        native_glass::attach(&webview);

                        if first_run {
                            // Nothing but the card is on screen for a first
                            // run, so there is no window frame to put a
                            // stoplight cluster in the corner of. Hidden here,
                            // before the reveal, so they are never seen; the
                            // card asks for them back at the becoming through
                            // `set_main_window_traffic_lights_hidden`.
                            commands::set_traffic_lights_hidden(&window, true);
                        } else {
                            // The opaque backing exists so the previous app's
                            // pixels cannot show through the transparent
                            // window before WebKit submits its first surface.
                            // A first run must not have it: it would paint a
                            // slab in exactly the transparent margin the
                            // floating card is there to leave empty, and the
                            // document is already painting its own opaque boot
                            // colour by the time the reveal waits on it.
                            set_initial_window_backing(&window);
                        }

                        let (initial_render_tx, initial_render_rx) = tokio::sync::oneshot::channel();
                        window
                            .app_handle()
                            .once(INITIAL_RENDER_READY_EVENT, move |_| {
                                let _ = initial_render_tx.send(());
                            });

                        tauri::async_runtime::spawn(async move {
                            // After the window-state plugin has issued its
                            // restore, so a first run ends on the card size.
                            size_window_for_first_run(&window, first_run);
                            if first_open {
                                size_window_for_first_open(&window);
                            }
                            wait_for_stable_initial_window_geometry(&window).await;
                            if first_run || first_open {
                                // Again, now that the resize has landed: the
                                // first attempt runs while `set_size` is still
                                // in flight on the main thread, so it centres
                                // the size the window is leaving, and it can
                                // run before the window server has told anyone
                                // which display the window is on. Still hidden
                                // here, so the correction costs no frame.
                                commands::center_on_current_monitor(&window);
                            }

                            if tokio::time::timeout(
                                std::time::Duration::from_secs(5),
                                initial_render_rx,
                            )
                            .await
                            .is_err()
                            {
                                luca_log!(info,
                                    "buzz-desktop: initial render did not commit before reveal timeout"
                                );
                            }

                            reveal_initial_window(&window);
                            save_window_state_as_it_changes(&window);
                            if !first_run {
                                clear_initial_window_backing(&window).await;
                            }
                        });
                    }

                    #[cfg(not(target_os = "macos"))]
                    {
                        size_window_for_first_run(&window, first_run);
                        if first_open {
                            size_window_for_first_open(&window);
                        }
                        reveal_initial_window(&window);
                        save_window_state_as_it_changes(&window);
                    }
                })
                .build(),
        )
        .plugin(native_websocket::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init());

    // The global-shortcut plugin is omitted from test builds: linking it into
    // the lib-test binary makes it fail to load on Windows
    // (STATUS_ENTRYPOINT_NOT_FOUND) before any test runs.
    #[cfg(not(test))]
    let builder = builder.plugin({
        use tauri_plugin_global_shortcut::ShortcutState;

        // Generation counter for the release delay task. Incremented on
        // every press — a delayed release only fires if the generation
        // hasn't changed (i.e. no new press happened during the delay).
        // This prevents press→release→press within 200 ms from having
        // the first release clobber the second press.
        let ptt_press_gen = Arc::new(std::sync::atomic::AtomicU64::new(0));

        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, _shortcut, event| {
                let state = match app.try_state::<AppState>() {
                    Some(s) => s,
                    None => return,
                };

                // Only act if a huddle is active and mode is PTT.
                let (is_ptt_mode, is_active) = match state.huddle_state.lock() {
                    Ok(hs) => (
                        hs.voice_input_mode == huddle::VoiceInputMode::PushToTalk,
                        matches!(
                            hs.phase,
                            huddle::HuddlePhase::Connected | huddle::HuddlePhase::Active
                        ),
                    ),
                    Err(_) => return,
                };

                if !is_ptt_mode || !is_active {
                    return;
                }

                match event.state {
                    ShortcutState::Pressed => {
                        // Bump generation — invalidates any pending release delay.
                        ptt_press_gen.fetch_add(1, std::sync::atomic::Ordering::Release);

                        if let Ok(hs) = state.huddle_state.lock() {
                            hs.ptt_active
                                .store(true, std::sync::atomic::Ordering::Release);
                            // Only cancel TTS if it's actually playing — avoids
                            // a stale cancel flag that drops the next queued message.
                            if hs.tts_active.load(std::sync::atomic::Ordering::Acquire) {
                                hs.tts_cancel
                                    .store(true, std::sync::atomic::Ordering::Release);
                            }
                        }
                        // Emit ptt-state=true to the frontend.
                        // The React side plays the press audio cue on this event
                        // (Web Audio API via HuddleContext). Rust-side rodio audio
                        // was considered but rejected: the rodio OutputStream must
                        // outlive the handler and sharing it across the shortcut
                        // closure adds lifecycle complexity for marginal gain.
                        // The React implementation is sufficient and simpler.
                        let _ = app.emit("ptt-state", true);
                    }
                    ShortcutState::Released => {
                        // Capture generation at release time.
                        let gen_at_release =
                            ptt_press_gen.load(std::sync::atomic::Ordering::Acquire);
                        let gen_arc = Arc::clone(&ptt_press_gen);
                        let app_handle = app.clone();
                        // 200 ms release delay — captures the tail of the utterance.
                        // Only applies if no new press happened during the delay.
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                            // Check generation — if it changed, a new press arrived.
                            if gen_arc.load(std::sync::atomic::Ordering::Acquire) != gen_at_release
                            {
                                return; // Superseded by a new press.
                            }
                            if let Some(state) = app_handle.try_state::<AppState>() {
                                if let Ok(hs) = state.huddle_state.lock() {
                                    hs.ptt_active
                                        .store(false, std::sync::atomic::Ordering::Release);
                                }
                            }
                            // Emit ptt-state=false — React plays the release audio cue.
                            let _ = app_handle.emit("ptt-state", false);
                        });
                    }
                }
            })
            .build()
    });

    // Register the updater only in configured release builds; omit it locally.
    #[cfg(buzz_updater_enabled)]
    let builder = if cfg!(debug_assertions) {
        builder
    } else {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    };

    #[cfg(not(buzz_updater_enabled))]
    let builder = builder;

    let app = builder
        .register_asynchronous_uri_scheme_protocol("buzz-media", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = media_proxy::handle_buzz_media(&app, &request).await;
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol("luca-artifact", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = crate::luca::companion_awareness::artifact_access::
                    serve_static_presentation(&app, &request);
                responder.respond(response);
            });
        })
        .manage(build_app_state())
        .manage(ClipboardState::new())
        .manage(PendingCommunityDeepLinks::default())
        .manage(commands::pairing::PairingHandle::new())
        // WP-LOCAL1: supervises the bundled single-node relay. `apply_workspace`
        // calls `app.state::<RuntimeState>()`, which panics unless it is managed.
        .manage(local_relay::RuntimeState::default())
        .setup(move |app| {
            let app_handle = app.handle().clone();

            // ── Phase 2: boot-time sentinel wipe ──────────────────────────────
            // Must run before migrations and identity resolution so the wipe
            // completes atomically on crash recovery.
            //
            // init_nest_dir is called early here (normally it runs inside
            // run_boot_migrations) so reset::run_boot_reset can call nest_dir().
            let app_data_dir = app_handle.buzz_path().app_data_dir().ok();

            // ── The app log ───────────────────────────────────────────────────
            // Everything above this point reached stderr only; `init` replays
            // the lines it buffered as soon as it knows where the file lives.
            if let Some(data_dir) = app_data_dir.as_ref() {
                crate::diag::init(data_dir);
                let version = app_handle.package_info().version.to_string();
                luca_log!(info, "{}", crate::diag::startup_header(&version, data_dir));
            }
            let is_dev_for_reset = app_data_dir
                .as_ref()
                .and_then(|data_dir| data_dir.file_name())
                .and_then(|name| name.to_str())
                .map(crate::migration::is_dev_data_dir_name)
                .unwrap_or(false);
            crate::managed_agents::init_nest_dir(is_dev_for_reset);
            let native_state_isolation_requested =
                crate::managed_agents::native_state_isolation_requested();
            let reset_outcome = if let Some(data_dir) = app_data_dir.as_ref() {
                crate::reset::run_boot_reset(data_dir)
            } else {
                crate::reset::ResetOutcome::default()
            };

            if reset_outcome.failed {
                // Surface reset-failed state — skip identity resolution and
                // all side-effecting setup. The webview still loads so the
                // frontend can show the recovery screen via get_identity.
                let state = app_handle.state::<AppState>();
                state
                    .reset_failed
                    .store(true, std::sync::atomic::Ordering::Release);
                return Ok(());
            }

            // Run all pre-identity data migrations before state loads from disk.
            if reset_outcome.completed {
                migration::run_boot_migrations_after_reset(&app_handle);
            } else {
                migration::run_boot_migrations(&app_handle);
            }

            // Resolve persisted identity key (env var → file → generate+save).
            // This is fatal — the app should not start with an ephemeral identity
            // that will be lost on restart, as that silently breaks channel
            // memberships, DMs, and relay identity.
            let state = app_handle.state::<AppState>();
            if let Err(e) = resolve_persisted_identity(&app_handle, &state) {
                luca_log!(warn, "buzz-desktop: fatal: identity resolution failed: {e}");
                std::process::exit(1);
            }

            // When the identity is in recovery mode (lost = keyring empty after
            // migration, or keyring-locked = keyring unreachable but marker
            // present), all owner-keyed side effects (event sync, agent restore,
            // relay publish) are skipped. The frontend shows a recovery screen;
            // the user must relaunch after restoring the identity.
            let identity_lost = state
                .identity_lost
                .load(std::sync::atomic::Ordering::Acquire);
            let keyring_locked = state
                .keyring_locked
                .load(std::sync::atomic::Ordering::Acquire);
            let recovery_mode = identity_lost || keyring_locked;

            // App-owned executable selection must precede discovery/restore.
            crate::managed_agents::native_runtime_selection::init_native_runtime_selection(
                app_data_dir.as_deref(),
            );

            // Snapshot owner keys after identity resolution; the best-effort
            // event reconcile itself runs off the synchronous setup path below.
            let owner_keys = match state.keys.lock() {
                Ok(k) => k.clone(),
                Err(e) => {
                    luca_log!(info, "buzz-desktop: fatal: owner keys lock poisoned: {e}");
                    std::process::exit(1);
                }
            };

            // Establish the one process-owned encrypted continuity runtime
            // before persona backfill, event sync, or resident restoration.
            // Recovery, keychain, restore-journal, or store failures remain a
            // body-free degraded state and never block normal messaging.
            match (
                app_handle.buzz_path().app_data_dir(),
                luca_protocol::Hex64::parse(owner_keys.public_key().to_hex()),
            ) {
                (Ok(app_data_dir), Ok(owner_pubkey)) => {
                    state
                        .companion_awareness
                        .initialize(&app_data_dir, (!recovery_mode).then_some(&owner_pubkey));
                    state.initialize_continuity_runtime(&app_data_dir, owner_pubkey, recovery_mode);
                    if let Some(control_owner) = state.companion_awareness.control_owner() {
                        if let Ok(directory) =
                            state.companion_awareness.private_directory(&control_owner)
                        {
                            state
                                .companion_initiative
                                .initialize(&directory, &control_owner);
                            // Configuration restoration and raw-byte expiration
                            // only. No source watcher/capture/model starts here.
                            let source_app = app_handle.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                let state = source_app.state::<AppState>();
                                // Metadata recovery/idle eligibility only. Native
                                // invocation remains explicit-policy/idle gated.
                                let _ = state.companion_coordinator.initialize(source_app.clone());
                                // The one reader of what native sessions do after
                                // a send: files only, no session, model or page.
                                let _ = state.session_activity.initialize(source_app.clone());
                                #[cfg(unix)]
                                let _ = state.companion_browser.initialize(source_app.clone());
                                let _ = state.companion_sources.initialize(
                                    source_app.clone(),
                                    crate::luca::companion_awareness::source_runtime::
                                        desktop_source_bindings(),
                                );
                                // Both startup orders are valid: source runtime
                                // first or resident first. Only saved chat-approved
                                // following is eligible; every authority is rechecked.
                                for resident in crate::luca::managed_cognition::active_residents() {
                                    let _ = state.companion_sources.restore_following(&source_app, &resident);
                                }
                            });
                        }
                    }
                }
                _ => luca_log!(
                    info,
                    "buzz-desktop: continuity runtime unavailable this launch"
                ),
            }

            // Reconcile the owner-local artifact staging area and immutable
            // blob catalog off the setup thread. Artifact failures are
            // deliberately fail-soft and never block messaging or residents.
            let _ = crate::luca::artifacts::presentation::revoke_all();
            if let Ok(app_data_dir) = app_handle.buzz_path().app_data_dir() {
                let artifacts_app = app_handle.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    match crate::luca::artifacts::ArtifactStore::open(&app_data_dir)
                        .and_then(|mut store| store.reconcile())
                    {
                        Ok(report)
                            if report.removed_staging_entries > 0
                                || report.missing_blob_versions > 0
                                || report.removed_unreferenced_blobs > 0 =>
                        {
                            luca_log!(
                                info,
                                "luca-artifacts: reconciled staging={} missing={} garbage={}",
                                report.removed_staging_entries,
                                report.missing_blob_versions,
                                report.removed_unreferenced_blobs
                            );
                            let _ = artifacts_app.emit(
                                "luca://artifacts-changed",
                                serde_json::json!({
                                    "artifactId": "",
                                    "reason": "reconciled"
                                }),
                            );
                        }
                        Ok(_) => {}
                        Err(error) => luca_log!(
                            warn,
                            "luca-artifacts: startup reconciliation unavailable: {}",
                            error.code()
                        ),
                    }
                });
            }

            // Backfill the pinned persona snapshot for any pre-existing agent
            // that predates the record-authoritative-spawn cutover (persona_id
            // set but no source_version). Must run before
            // restore_managed_agents_on_launch so no agent spawns from an empty
            // snapshot. Synchronous and best-effort — a failure here must not
            // block launch, but a missing persona is logged loudly inside.
            if let Err(e) = backfill_persona_snapshots(&app_handle) {
                luca_log!(warn, "buzz-desktop: persona-snapshot backfill failed: {e}");
            }

            // Store the AppHandle so huddle commands can emit `huddle-state-changed`
            // events via `huddle::emit_huddle_state` without threading the handle
            // through every call site.
            if let Ok(mut guard) = state.app_handle.lock() {
                *guard = Some(app_handle.clone());
            }

            // Connected Brain uses one event-driven watcher and a debounced
            // single worker. Startup reconciliation is fail-soft and never
            // blocks messaging or native resident restoration.
            if let Err(error) =
                crate::luca::connected_brain::start_connected_source_watcher(app_handle.clone())
            {
                luca_log!(
                    warn,
                    "buzz-desktop: connected Brain watcher unavailable: {error}"
                );
            }

            // Bring up the runtime-owned shared-compute coordinator before
            // saved agents are restored. Its lifetime is tied to the app, not
            // a UI mount; it publishes discovery and reconciles membership for
            // MeshLLM's native admission and transport.
            #[cfg(feature = "mesh-llm")]
            {
                // Route mesh-llm's download progress (model weights, runtime)
                // onto Tauri events so the UI can render real progress.
                crate::mesh_llm::install_progress_sink(&app_handle);
                let mesh_app = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    crate::mesh_llm::start_coordinator(mesh_app).await;
                });
            }

            // Start the localhost media streaming proxy. Uses the shared HTTP
            // client so WARP tunnelling applies. The port is stored in AppState
            // and exposed to the frontend via the `get_media_proxy_port` command.
            let proxy_client = state.media_fetch_client.clone();
            let proxy_handle = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let port = media_proxy::spawn_media_proxy(proxy_client, proxy_handle.clone()).await;
                let state = proxy_handle.state::<AppState>();
                state
                    .media_proxy_port
                    .store(port, std::sync::atomic::Ordering::Relaxed);
            });

            // Create the Buzz nest (~/.buzz or ~/.buzz-dev for dev builds) before
            // agents are restored, so default_agent_workdir() resolves to the
            // nest directory. Ordinary launches fall back to $HOME if nest
            // creation fails; explicitly isolated launches fail closed.
            if let Err(error) = ensure_nest() {
                luca_log!(warn, "buzz-desktop: failed to create nest: {error}");
            }

            // Resolve the REPOS symlink from the persisted repos_dir BEFORE
            // agents are restored below, and decide whether restore is safe.
            // The frontend's apply_workspace runs only after React mounts —
            // later than the async agent restore — so without this an agent
            // could clone into the empty real REPOS dir, and once REPOS is
            // non-empty ensure_repos_symlink refuses forever. resolve_repos_at_boot
            // fails closed: if a repos_dir was configured but its symlink could
            // not be resolved (transiently unavailable external volume), it
            // returns false so we skip restore this launch rather than let an
            // agent clone into the wrong REPOS. See managed_agents::repos.
            let nest = managed_agents::nest_dir();
            let repos_ready = nest
                .as_deref()
                .map(managed_agents::resolve_repos_at_boot)
                .unwrap_or(true);
            let restore_agents = managed_agents::managed_agent_restore_allowed(
                nest.is_some(),
                managed_agents::native_state_isolation_requested(),
                repos_ready,
            );

            // Carry the agent's knowledge from the legacy nest (~/.sprout) into
            // the live nest after it exists. Must run after ensure_nest() so the
            // destination is present. Non-fatal.
            // On a real migration, emit a one-time hint so the user can delete
            // the now-inert ~/.sprout; the frontend dedupes the toast.
            // Suppressed when a reset completed this boot: the nest was wiped and
            // a fresh ~/.sprout-less state is exactly what we want.
            if !native_state_isolation_requested
                && !reset_outcome.completed
                && migration::migrate_legacy_nest()
            {
                let _ = app_handle.emit("legacy-nest-migrated", ());
            }

            // One-time migration for dev builds: copy accumulated knowledge
            // from the shared ~/.buzz nest into the new dedicated ~/.buzz-dev
            // nest so no work is lost when the nest is first namespaced.
            // Runs only when nest_dir() resolved to ~/.buzz-dev (dev instance).
            // Suppressed after a reset so re-importing ~/.buzz into ~/.buzz-dev
            // doesn't re-populate what was just wiped.
            let is_dev_nest = managed_agents::nest_dir()
                .and_then(|p| p.file_name().map(|n| n.to_os_string()))
                .is_some_and(|n| n == ".buzz-dev");
            if !reset_outcome.completed && is_dev_nest {
                migration::migrate_dev_nest();
            }

            // Create/update the local CLI symlink pointing to the
            // bundled CLI binary. Non-fatal: agents find CLI via PATH.
            if !native_state_isolation_requested {
                if let Ok(exe) = std::env::current_exe() {
                    if let Some(parent) = exe.parent() {
                        if let Err(error) = managed_agents::ensure_cli_symlink(parent, is_dev_nest)
                        {
                            luca_log!(warn, "buzz-desktop: failed to create CLI symlink: {error}");
                        }
                    }
                }
            }

            try_regenerate_nest(&app_handle);

            // Sync team-dir edits and reconcile persona/team/agent events after
            // setup can continue. It is best-effort retention backfill, unlike
            // identity resolution above, so JSON/SQLite/signing work must not
            // hold the boot path hostage. Skipped in recovery mode — the owner
            // key is ephemeral.
            if !recovery_mode {
                event_sync::spawn_event_sync(app_handle.clone(), owner_keys);
            }

            if let Some(mgr) = huddle::models::global_model_manager() {
                mgr.start_stt_download(state.http_client.clone());
                mgr.start_tts_download(state.http_client.clone());
            }

            // Handle deep link URLs received while the app is running (macOS)
            // and on cold start. The single-instance plugin handles forwarding
            // from duplicate launches on Windows/Linux.
            #[cfg(desktop)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let dl_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        handle_deep_link_url(&dl_handle, url.as_str());
                    }
                });
            }

            // Defer launch-time agent restoration until `apply_workspace` has
            // installed the active workspace relay and identity. Starting here
            // would race React initialization and send agents whose saved record
            // has no relay override to the localhost fallback. Preserve the
            // boot-time repos and identity recovery safety gates by only marking
            // restoration pending when both allow it.
            if restore_agents && !recovery_mode {
                state
                    .managed_agent_restore_pending
                    .store(true, Ordering::Release);
            }

            // WP-FIX3 / WP-LOCAL3: say out loud which relay this process will
            // dial before any workspace is applied, and how that was chosen.
            relay::log_effective_relay(&state, "boot");

            // Periodic sweep: reap orphaned agents from dead instances every 60s.
            // Catches agents that escaped both the Justfile trap and boot-time
            // reaping (e.g. a `just staging` Ctrl+C leak that only gets collected
            // by a different instance's periodic sweep).
            let sweep_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use std::collections::HashSet;
                use std::time::Duration;
                use tauri::Manager;
                let instance_id = managed_agents::current_instance_id(&sweep_handle);
                let state = sweep_handle.state::<AppState>();
                // Two-tick grace: only reap same-instance orphans seen on two
                // consecutive sweeps. Prevents killing a legitimately-starting
                // agent that spawned between the skip-list snapshot and the scan.
                let mut prev_orphans: HashSet<u32> = HashSet::new();
                loop {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    // Collect PIDs of our own live agents to avoid killing them.
                    let skip_pids: Vec<u32> = state
                        .managed_agent_processes
                        .lock()
                        .map(|runtimes| runtimes.values().map(|rt| rt.child.id()).collect())
                        .unwrap_or_default();
                    let prev = prev_orphans.clone();
                    let inst = instance_id.clone();
                    // Run the blocking syscall work off the async executor.
                    let new_orphans = tauri::async_runtime::spawn_blocking(move || {
                        let orphans = managed_agents::sweep_system_agent_processes_with_grace(
                            &inst, &skip_pids, &prev,
                        );
                        managed_agents::reap_dead_instance_agents(&inst, &skip_pids);
                        orphans
                    })
                    .await
                    .unwrap_or_default();
                    prev_orphans = new_orphans;
                }
            });

            // Drain events the retention store flagged `pending_sync` (UI
            // create/edit, delete tombstones, launch reconcile) to the relay.
            // One loop is the sole publisher for persona, team, and managed-
            // agent writers; a relay-unreachable tick leaves rows pending for
            // the next sweep.
            // Skipped in recovery mode — flushing under an ephemeral key would
            // publish events attributed to an identity the user doesn't own.
            if !recovery_mode {
                let flush_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use std::time::Duration;
                    use tauri::Manager;
                    let Ok(db_path) = managed_agents::managed_agents_base_dir(&flush_handle)
                        .map(|d| d.join("retention.db"))
                    else {
                        luca_log!(
                            info,
                            "buzz-desktop: event-flush: cannot resolve retention db path"
                        );
                        return;
                    };
                    loop {
                        let state = flush_handle.state::<AppState>();
                        if let Err(e) =
                            managed_agents::persona_events::flush_pending_events(&db_path, &state)
                                .await
                        {
                            luca_log!(info, "buzz-desktop: event-flush: {e}");
                        }
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    }
                });
            }

            // A dev-identified bundle names itself in the window title, so the
            // Window menu and Mission Control tell it apart from the beta build
            // (which renders the same UI). Release identities are left alone.
            if crate::commands::is_dev_identifier(&app.config().identifier) {
                if let Some(window) = app.get_webview_window("main") {
                    let base = {
                        let current = window.title().unwrap_or_default();
                        if current.trim().is_empty() {
                            app.config().product_name.clone().unwrap_or_default()
                        } else {
                            current
                        }
                    };
                    let marked = if base.trim().is_empty() {
                        "DEV".to_owned()
                    } else {
                        format!("{base} \u{b7} DEV")
                    };
                    if let Err(error) = window.set_title(&marked) {
                        luca_log!(
                            warn,
                            "buzz-desktop: could not set the DEV window title: {error}"
                        );
                    }
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_claude_api_connection,
            connect_claude_api_key,
            disconnect_claude_api_key,
            luca::quickchat::quickchat_capture_window,
            luca::activity_trace::luca_list_activity_traces,
            luca::quickchat::quickchat_get_effort,
            get_build_identity,
            take_pending_community_deep_link,
            acknowledge_pending_community_deep_link,
            title_bar_double_click,
            set_main_window_traffic_lights_hidden,
            set_traffic_lights_inset,
            center_window_on_its_monitor,
            set_artifact_canvas_window_open,
            get_preview_session,
            refresh_preview_health,
            detach_preview_session,
            append_ui_log,
            app_log_path,
            read_recent_app_log,
            get_identity,
            export_protected_owner_identity,
            preview_protected_owner_identity,
            confirm_protected_owner_identity_recovery,
            import_identity,
            persist_current_identity,
            get_profile,
            update_profile,
            get_user_profile,
            get_users_batch,
            get_user_notes,
            get_git_identity,
            get_project_repo_snapshot,
            get_project_repo_diff,
            get_project_local_repo_diff,
            get_project_local_repo_snapshot,
            get_project_repo_sync_status,
            list_project_local_repositories,
            clone_project_repository,
            create_project_remote_branch,
            delete_project_remote_branch,
            push_project_local_repository,
            pull_project_local_repository,
            sign_project_pull_request_review_request,
            publish_project_pull_request_merged_status,
            merge_project_pull_request,
            open_project_terminal,
            open_project_merge_recovery_terminal,
            search_users,
            get_presence,
            get_os_idle_seconds,
            get_default_relay_url,
            get_legacy_workspace_storage,
            is_shared_identity,
            get_relay_ws_url,
            get_relay_http_url,
            get_media_proxy_port,
            fetch_link_preview_title,
            discover_acp_auth_methods,
            discover_acp_providers,
            discover_native_residents,
            discover_git_bash_prerequisite,
            install_acp_runtime,
            connect_acp_runtime,
            discover_managed_agent_prereqs,
            sign_event,
            sign_nostr_identity_binding,
            sign_out,
            decrypt_observer_event,
            build_observer_control_event,
            create_auth_event,
            nip44_encrypt_to_self,
            nip44_decrypt_from_self,
            get_channels,
            create_channel,
            ensure_starter_channels,
            open_dm,
            hide_dm,
            get_channel_details,
            get_channel_members,
            update_channel,
            set_channel_topic,
            set_channel_purpose,
            archive_channel,
            unarchive_channel,
            delete_channel,
            add_channel_members,
            remove_channel_member,
            end_resident_visit,
            change_channel_member_role,
            join_channel,
            leave_channel,
            get_canvas,
            set_canvas,
            list_capability_skills,
            read_capability_skill,
            resolve_capability_skill_activation,
            get_resident_session_capabilities,
            list_harness_sessions,
            get_harness_session,
            pick_runtime_task_folder,
            resolve_runtime_task_project_folder,
            start_runtime_task,
            open_runtime_task_native_session,
            cancel_runtime_task,
            retry_runtime_task,
            retry_runtime_task_delivery,
            list_runtime_tasks,
            list_all_runtime_tasks,
            get_runtime_task_result,
            list_runtime_task_proposals,
            list_all_runtime_task_proposals,
            respond_runtime_task_proposal,
            get_remembered_runtime_task_access,
            forget_remembered_runtime_task_access,
            luca::repository_connection_proposals::list_repository_connection_proposals,
            luca::repository_connection_proposals::authorize_repository_connection_proposal,
            luca::repository_connection_proposals::finish_repository_connection_proposal,
            luca::project_proposals::list_project_proposals,
            luca::project_proposals::authorize_project_proposal,
            luca::project_proposals::finish_project_proposal,
            luca::resident_proposals::list_resident_proposals,
            luca::resident_proposals::authorize_resident_proposal,
            luca::resident_proposals::import_resident_proposal,
            luca::resident_proposals::prepare_native_resident_import,
            luca::resident_proposals::import_native_resident,
            luca::resident_proposals::finish_resident_proposal,
            list_artifacts,
            get_artifact,
            list_artifact_versions,
            get_artifact_preview_state,
            read_artifact_preview,
            prepare_artifact_preview,
            revoke_artifact_preview,
            import_artifact_from_picker,
            pin_artifact,
            revert_artifact,
            soft_delete_artifact,
            restore_artifact,
            export_artifact,
            list_artifact_receipts,
            get_feed,
            get_luca_owner_inbox,
            search_messages,
            send_channel_message,
            begin_luca_first_meeting,
            list_cancellable_managed_turns,
            list_managed_conversation_operational_status,
            probe_model_reachability,
            cancel_managed_turn,
            list_pending_managed_permissions,
            list_pending_managed_inputs,
            resolve_managed_input,
            resolve_managed_permission,
            get_resident_capability_settings,
            set_polyphonic_onboarding_status,
            set_household_access_level,
            set_resident_access_level,
            revoke_resident_capability_grant,
            revoke_permission_rule,
            get_resident_runtime_tier,
            get_resident_continuity,
            get_companion_awareness,
            get_companion_native_history_choice,
            set_companion_native_history_choice,
            set_companion_awareness_paused,
            withdraw_companion_awareness_grant,
            #[cfg(unix)]
            list_companion_browser_profiles,
            reveal_companion_browser_extension,
            #[cfg(unix)]
            pick_companion_browser_native_host,
            #[cfg(unix)]
            install_companion_browser_native_host,
            #[cfg(unix)]
            approve_companion_browser_pairing,
            #[cfg(unix)]
            set_companion_browser_source_choices,
            #[cfg(unix)]
            resume_companion_browser_source,
            #[cfg(unix)]
            disconnect_companion_browser_profile,
            list_companion_selected_sources,
            pick_companion_awareness_source,
            set_companion_source_choices,
            get_companion_initiative,
            set_companion_initiative_policy,
            retire_companion_shared_thread,
            list_companion_native_profiles,
            pick_companion_native_profile,
            follow_companion_work,
            list_companion_machine_sources,
            select_companion_machine_source,
            resume_companion_machine_source,
            remove_companion_machine_source,
            get_resident_continuity_activity,
            get_managed_turn_context_receipt,
            set_resident_continuity_enabled,
            correct_resident_handoff,
            forget_resident_handoff,
            retry_resident_handoff,
            list_resident_notebook_items,
            mnemos_view_status,
            mnemos_minds,
            link_mnemos_mind,
            connect_mnemos_view,
            disconnect_mnemos_view,
            read_mnemos_view,
            mnemos_place_minds,
            open_mnemos_mind,
            read_mnemos_place,
            write_mnemos_place,
            mnemos_place_hello,
            mnemos_place_picture,
            mnemos_place_item,
            close_mnemos_place,
            mnemos_place_shown,
            open_mnemos_own_page,
            get_resident_notebook_item,
            get_resident_notebook_revision_history,
            create_resident_journal_page,
            request_resident_journal_page_revision,
            cancel_resident_journal_page,
            retry_resident_journal_page,
            get_resident_journal_activity,
            correct_resident_memory_note,
            pin_resident_memory_note,
            annotate_resident_journal_page,
            archive_resident_notebook_item,
            forget_resident_notebook_item,
            get_resident_notebook_fixtures,
            list_resident_documents,
            read_resident_document,
            write_resident_document,
            get_resident_place,
            update_resident_place,
            set_resident_place_editing,
            list_resident_place_work,
            get_owner_brain_fixtures,
            get_owner_brain_state,
            pick_and_preview_owner_brain_source,
            preview_owner_brain_source,
            commit_owner_brain_import,
            cancel_owner_brain_import,
            grant_owner_brain_source,
            revoke_owner_brain_source,
            reconfirm_owner_brain_source,
            list_luca_mcp_registry,
            crate::luca::surface_control::resolve_polyphonic_app_control,
            save_luca_mcp_connection,
            test_luca_mcp_connection,
            delete_luca_mcp_connection,
            set_agent_mcp_grant,
            list_runtime_owned_mcp_catalog,
            list_runtime_connection_status,
            discover_connected_brain_sources,
            add_connected_brain_root,
            list_connected_brain_sources,
            list_connected_runtime_sessions,
            get_connected_runtime_session_context,
            attach_connected_runtime_session,
            connect_connected_brain_source,
            refresh_connected_brain_source,
            disconnect_connected_brain_source,
            reconfirm_connected_brain_source,
            revoke_connected_brain_resident,
            sync_conversation_context,
            get_conversation_context,
            update_conversation_context,
            pick_conversation_context_folder,
            promote_conversation_context_to_project,
            remove_conversation_context_override,
            send_managed_agent_channel_message,
            has_managed_agent_channel_message_marker,
            get_forum_posts,
            get_forum_thread,
            get_thread_replies,
            get_channel_window,
            get_channel_messages_before,
            edit_message,
            delete_message,
            add_reaction,
            remove_reaction,
            get_event,
            show_native_notification,
            upload_media,
            pick_and_upload_media,
            pick_and_upload_image,
            upload_media_bytes,
            download_image,
            save_png_data_url,
            download_file,
            fetch_media_bytes,
            commands::media_download::get_media_routing_context,
            copy_image_to_clipboard,
            copy_text_to_clipboard,
            fetch_snapshot_bytes,
            relay_requires_membership,
            list_relay_members,
            get_my_relay_membership,
            add_relay_member,
            remove_relay_member,
            change_relay_member_role,
            archive_identity,
            unarchive_identity,
            list_archived_identities,
            get_relay_self,
            resolve_oa_owner,
            list_relay_agents,
            list_managed_agents,
            create_managed_agent,
            luca::resident_registry::list_luca_residents,
            luca::resident_registry::create_luca_resident,
            luca::exchange::resolve_exchange,
            luca::exchange::get_exchange,
            luca::agent_inbox::query_agent_inbox,
            luca::agent_inbox::read_agent_inbox_task,
            luca::agent_inbox_reads::mark_agent_inbox_task_read,
            luca::agent_inbox_reads::get_agent_inbox_read_positions,
            luca::agent_inbox_send::send_agent_inbox_reply,
            luca::agent_inbox_send::send_agent_inbox_message,
            luca::operator_forge::get_operator_forge_settings,
            managed_agents::native_runtime_selection::get_hermes_runtime_selection,
            managed_agents::native_runtime_selection::choose_hermes_runtime_selection,
            managed_agents::native_runtime_selection::clear_hermes_runtime_selection,
            luca::operator_forge::list_native_provisioning_transactions,
            luca::operator_forge::save_operator_forge_preferences,
            luca::native_provisioning::preview_native_agent_provisioning,
            luca::native_provisioning::execute_native_agent_provisioning,
            luca::native_provisioning::reconcile_native_agent_provisioning,
            luca::native_provisioning::rollback_native_agent_provisioning,
            start_managed_agent,
            stop_managed_agent,
            try_stop_managed_agent_for_auto_restart,
            set_agent_managed_profiles,
            set_managed_agent_start_on_app_launch,
            set_managed_agent_auto_restart,
            delete_managed_agent,
            get_managed_agent_log,
            get_agent_models,
            discover_agent_models,
            get_agent_config_surface,
            get_runtime_file_config,
            get_baked_build_env_keys,
            get_baked_build_env,
            put_agent_session_config,
            get_global_agent_config,
            set_global_agent_config,
            mesh_start_node,
            mesh_stop_node,
            mesh_node_status,
            mesh_installed_models,
            mesh_model_catalog,
            update_managed_agent,
            discover_backend_providers,
            probe_backend_provider,
            list_personas,
            create_persona,
            update_persona,
            delete_persona,
            set_persona_active,
            reconcile_inbound_persona_event,
            list_channel_templates,
            create_channel_template,
            update_channel_template,
            delete_channel_template,
            duplicate_channel_template,
            list_teams,
            create_team,
            update_team,
            delete_team,
            export_agent_snapshot,
            preview_agent_snapshot_import,
            confirm_agent_snapshot_import,
            encode_agent_snapshot_for_send,
            export_team_snapshot,
            encode_team_snapshot_for_send,
            preview_team_snapshot_import,
            confirm_team_snapshot_import,
            get_channel_workflows,
            get_channels_workflows,
            get_workflow,
            create_workflow,
            update_workflow,
            delete_workflow,
            get_workflow_runs,
            get_run_approvals,
            trigger_workflow,
            grant_approval,
            deny_approval,
            publish_note,
            get_contact_list,
            set_contact_list,
            get_notes_timeline,
            get_global_notes,
            get_note,
            get_note_reactions,
            get_liked_notes,
            start_huddle,
            join_huddle,
            leave_huddle,
            end_huddle,
            get_huddle_state,
            push_audio_pcm,
            reconnect_huddle_audio,
            start_stt_pipeline,
            set_huddle_transcription_enabled,
            download_voice_models,
            get_model_status,
            set_tts_enabled,
            speak_agent_message,
            add_agent_to_huddle,
            check_pipeline_hotstart,
            confirm_huddle_active,
            perform_sidebar_default_haptic,
            get_huddle_agent_pubkeys,
            set_voice_input_mode,
            get_voice_input_mode,
            list_audio_output_devices,
            set_audio_output_device,
            get_audio_output_device,
            start_pairing,
            confirm_pairing_sas,
            cancel_pairing,
            apply_workspace,
            validate_repos_dir,
            get_active_workspace,
            fetch_workspace_icon,
            set_prevent_sleep_active,
            get_agent_memory,
            relay_reconnect_hook,
            relay_reconnect_hook_configured,
            observer_archive_default_enabled,
            agent_metric_archive_default_enabled,
            archive::archive_events,
            archive::create_save_subscription,
            archive::merge_save_subscription_kinds,
            archive::remove_save_subscription_kind,
            archive::list_save_subscriptions,
            archive::delete_save_subscription,
            archive::read_archived_events,
            archive::read_archived_observer_events_for_channel,
            archive::index_observer_channel_id,
            archive::read_unindexed_observer_rows,
            is_auto_update_supported,
            set_window_vibrancy,
            open_channel_popout,
            open_correspondence_popout,
            open_chat_view,
            first_run::is_first_run,
        ])
        .build(context)
        .expect("error while building tauri application");

    let shutdown_done = Arc::new(AtomicBool::new(false));

    #[cfg(unix)]
    shutdown::install_signal_handler(app.handle().clone(), Arc::clone(&shutdown_done));

    let run_shutdown_done = Arc::clone(&shutdown_done);
    let restart_requested = Arc::new(AtomicBool::new(false));
    app.run(move |app_handle, event| match event {
        RunEvent::ExitRequested { code, .. } => {
            crate::luca::managed_permission::cancel_all();
            if is_restart_request(code) {
                restart_requested.store(true, Ordering::SeqCst);
            }
            shut_down_app(app_handle, &run_shutdown_done);
        }
        RunEvent::Exit => {
            crate::luca::managed_permission::cancel_all();
            shut_down_app(app_handle, &run_shutdown_done);
            app_handle.state::<ClipboardState>().release();

            #[cfg(all(feature = "mesh-llm", target_os = "macos"))]
            if restart_requested.load(Ordering::SeqCst) {
                relaunch_after_mesh_shutdown(app_handle);
            }

            // AppKit terminates through libc exit(), which runs C++ static
            // destructors. The embedded ggml/Metal runtime currently aborts in
            // that destructor phase even after its node has stopped cleanly.
            // End the process only after Buzz and Mesh shutdown above, while
            // deliberately skipping those native global destructors.
            #[cfg(all(feature = "mesh-llm", target_os = "macos"))]
            hard_exit_after_mesh_shutdown();
        }
        _ => {}
    });
}

#[cfg(test)]
mod first_window_size_tests {
    use super::first_window_size;

    #[test]
    fn a_small_screen_gets_its_usable_area_less_forty_each_side() {
        assert_eq!(first_window_size(1280.0, 800.0), (1200.0, 720.0));
    }

    #[test]
    fn a_laptop_screen_narrower_than_1440_plus_the_margins() {
        assert_eq!(first_window_size(1512.0, 982.0), (1432.0, 900.0));
    }

    #[test]
    fn a_large_screen_gets_1440_by_900() {
        assert_eq!(first_window_size(5120.0, 2880.0), (1440.0, 900.0));
    }

    #[test]
    fn never_under_the_window_minimum() {
        assert_eq!(first_window_size(820.0, 520.0), (800.0, 500.0));
    }
}

#[cfg(test)]
mod shell_navigation_tests {
    use super::*;

    #[test]
    fn shell_policy_allows_only_packaged_and_exact_dev_origins() {
        let dev = Url::parse("http://localhost:1420").unwrap();
        assert!(allows_shell_navigation_for(
            &Url::parse("tauri://localhost/#/artifacts").unwrap(),
            None,
        ));
        assert!(allows_shell_navigation_for(
            &Url::parse("about:blank").unwrap(),
            None
        ));
        assert!(allows_shell_navigation_for(
            &Url::parse("http://localhost:1420/#/artifacts").unwrap(),
            Some(&dev),
        ));
        assert!(!allows_shell_navigation_for(
            &Url::parse("http://localhost:4173/#/artifacts").unwrap(),
            Some(&dev),
        ));
        assert!(!allows_shell_navigation_for(
            &Url::parse("https://example.com/").unwrap(),
            None,
        ));
        for value in [
            "file:///tmp/escape.html",
            "data:text/html,escape",
            "javascript:alert(1)",
        ] {
            assert!(!allows_shell_navigation_for(
                &Url::parse(value).unwrap(),
                None
            ));
        }
        assert!(!allows_shell_navigation_for(
            &Url::parse("http://localhost:1420/#/artifacts").unwrap(),
            None,
        ));
    }
}
