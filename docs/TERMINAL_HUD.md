# Terminal HUD

House includes an optional terminal HUD for monitoring the server and its inference service. It is configured from the **Terminal Configurator** in the server WebUI and is separate from both browser clients and resident conversations.

## Activation and fallback

The HUD is disabled by default. Enable it in the server WebUI and save the configuration.

When enabled, House starts the HUD only when both standard input and standard output are attached to an interactive TTY. A background service, container without an allocated terminal, CI process, or redirected-output launch continues using ordinary logs. The HUD is a renderer only: it does not start, stop, or supervise House or the inference daemon.

Settings are persisted in House's private `settings.env` operational settings file. Changes are applied to a running HUD immediately where an interactive terminal is available. The setting also persists across server restarts.

## Layout

The default layout is stacked:

1. A resource statistics line at the top.
2. The House server log pane.
3. The inference log pane.
4. A status line at the bottom.

The owner can switch to side-by-side panes and adjust the percentage of log space assigned to the House server pane. Each pane maintains its own bounded scrollback and can be inspected independently.

The renderer redraw interval is configurable. Resource sampling is deliberately separate and runs no more frequently than every five seconds, so a faster screen refresh does not launch repeated system probes.

## Configurable options

- Layout: stacked or side by side.
- Pane allocation: 30–70% for the House server pane.
- Screen refresh: 250 ms to 5 seconds.
- Per-pane scrollback: 50–5,000 log lines.
- Theme: color or monochrome.
- Minimum log level: debug, info, warning, or error.
- Timestamp display: local time, ISO time, or hidden.
- Resource metrics: CPU utilization, system RAM, House data-directory disk use, GPU utilization, VRAM, and GPU temperature.
- Status fields: House health, inference status, active resident, active model, runtime, and uptime.

Metrics without a supported provider are displayed as unavailable instead of preventing the HUD from running. GPU readings use the existing House diagnostics collector.

## Keyboard controls

| Key | Action |
| --- | --- |
| Tab | Switch the active log pane |
| Page Up / Page Down | Scroll the active pane |
| P | Pause / resume screen updates while log capture continues |
| Home / End | Move to oldest / newest output |
| C | Clear the active pane's retained history |
| Q | Close the HUD and return to ordinary terminal output |
| Ctrl+C | Request House's normal graceful shutdown |

Closing the HUD with Q does not stop House. The original console methods, terminal cursor, alternate-screen state, and input mode are restored during normal shutdown as well.

## Implementation notes

The HUD captures House's console output into bounded in-memory buffers, with a 4,096-character cap per retained line. Output prefixed with `[House inference]` or `[House inference daemon]` is routed to the inference pane; other console messages go to the House server pane. It does not create a new persistent log archive.

The default configuration remains opt-in, preserving existing launch behavior until the owner enables the HUD.
