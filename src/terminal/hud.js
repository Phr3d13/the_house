import os from 'node:os';
import { format } from 'node:util';

export const DEFAULT_TERMINAL_HUD_SETTINGS = Object.freeze({
  terminal_hud_enabled: false,
  terminal_hud_layout: 'stacked',
  terminal_hud_server_pane_percent: 60,
  terminal_hud_refresh_ms: 1000,
  terminal_hud_scrollback_lines: 300,
  terminal_hud_theme: 'color',
  terminal_hud_log_level: 'info',
  terminal_hud_timestamp_format: 'local',
  terminal_hud_show_cpu: true,
  terminal_hud_show_memory: true,
  terminal_hud_show_disk: true,
  terminal_hud_show_gpu: true,
  terminal_hud_show_vram: true,
  terminal_hud_show_gpu_temperature: true,
  terminal_hud_show_health: true,
  terminal_hud_show_inference: true,
  terminal_hud_show_resident: true,
  terminal_hud_show_model: true,
  terminal_hud_show_runtime: true,
  terminal_hud_show_uptime: true,
});

const LOG_LEVELS = Object.freeze({ debug: 0, info: 1, warn: 2, error: 3 });
const CAPTURED_CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'];
const MAX_LOG_LINE_CHARS = 4096;
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[PX^_][\s\S]*?\u001b\\)/g;

function settingBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function cleanTerminalText(value) {
  return String(value ?? '')
    .replace(ANSI_PATTERN, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r/g, '');
}

function formatGiB(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'n/a';
  return (bytes / (1024 ** 3)).toFixed(1) + ' GB';
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function formatModelLabel(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    const providerId = typeof value.provider_id === 'string' ? value.provider_id.trim() : '';
    const modelId = typeof value.model_id === 'string' ? value.model_id.trim() : '';
    if (providerId && modelId) return providerId + '/' + modelId;
    if (modelId) return modelId;
  }
  return 'unknown';
}

function sumCpuTimes(cpus) {
  return cpus.reduce((result, cpu) => {
    for (const value of Object.values(cpu.times || {})) result.total += value;
    result.idle += Number(cpu.times?.idle || 0);
    return result;
  }, { total: 0, idle: 0 });
}

/**
 * A TTY-only terminal view. It observes console output but never owns or
 * controls the server or inference processes. When there is no interactive
 * terminal, start() leaves the normal console untouched.
 */
export class TerminalHud {
  constructor(options = {}) {
    this.stdout = options.stdout || process.stdout;
    this.stdin = options.stdin || process.stdin;
    this.consoleTarget = options.consoleTarget || console;
    this.getMetrics = options.getMetrics || (async () => ({}));
    this.getStatus = options.getStatus || (() => ({}));
    this.onLog = typeof options.onLog === 'function' ? options.onLog : null;
    this.onInterrupt = typeof options.onInterrupt === 'function' ? options.onInterrupt : null;
    this.setIntervalFn = options.setIntervalFn || setInterval;
    this.clearIntervalFn = options.clearIntervalFn || clearInterval;
    this.settings = { ...DEFAULT_TERMINAL_HUD_SETTINGS, ...(options.settings || {}) };
    this.logs = { server: [], inference: [] };
    this.viewStart = { server: null, inference: null };
    this.lastPaneState = { server: null, inference: null };
    this.activePane = 'server';
    this.paused = false;
    this.metrics = null;
    this.metricsError = null;
    this.cpuSample = null;
    this.cpuPercent = null;
    this.active = false;
    this.renderTimer = null;
    this.metricsTimer = null;
    this.metricsInFlight = false;
    this.outputUnavailable = false;
    this.originalConsole = new Map();
    this.previousRawMode = false;
    this.inputWasPaused = false;
    this.onInput = chunk => this.#handleInput(chunk);
    this.onResize = () => this.#draw();
    this.onOutputError = () => {
      this.outputUnavailable = true;
      this.stop();
    };
  }

  updateSettings(settings = {}) {
    const wasActive = this.active;
    this.settings = { ...DEFAULT_TERMINAL_HUD_SETTINGS, ...this.settings, ...settings };
    this.settings.terminal_hud_enabled = settingBoolean(
      this.settings.terminal_hud_enabled,
      DEFAULT_TERMINAL_HUD_SETTINGS.terminal_hud_enabled,
    );
    this.settings.terminal_hud_server_pane_percent = clampInteger(
      this.settings.terminal_hud_server_pane_percent, 60, 30, 70,
    );
    this.settings.terminal_hud_refresh_ms = clampInteger(this.settings.terminal_hud_refresh_ms, 1000, 250, 5000);
    this.settings.terminal_hud_scrollback_lines = clampInteger(this.settings.terminal_hud_scrollback_lines, 300, 50, 5000);
    for (const channel of ['server', 'inference']) {
      const excess = this.logs[channel].length - this.settings.terminal_hud_scrollback_lines;
      if (excess > 0) {
        this.logs[channel].splice(0, excess);
        if (this.viewStart[channel] !== null) this.viewStart[channel] = Math.max(0, this.viewStart[channel] - excess);
      }
    }

    if (wasActive && !this.settings.terminal_hud_enabled) {
      this.stop();
      return false;
    }
    // Updating configuration never starts a terminal during construction.
    // HouseServer explicitly starts the HUD after the HTTP listener is ready.
    if (this.active) {
      this.#schedule();
      this.#draw();
    }
    return this.active;
  }

  start() {
    if (this.active) return true;
    if (!this.settings.terminal_hud_enabled) return false;
    if (this.stdout?.isTTY !== true || this.stdin?.isTTY !== true) return false;

    this.inputWasPaused = this.stdin.isPaused?.() ?? false;
    this.previousRawMode = this.stdin.isRaw === true;
    try {
      if (typeof this.stdin.setRawMode === 'function') this.stdin.setRawMode(true);
    } catch {
      // A terminal that cannot enter raw mode should retain ordinary logs.
      return false;
    }

    this.active = true;
    this.outputUnavailable = false;
    this.stdin.setEncoding?.('utf8');
    this.stdin.on?.('data', this.onInput);
    this.stdin.resume?.();
    this.stdout.on?.('resize', this.onResize);
    this.stdout.on?.('error', this.onOutputError);
    this.stdout.on?.('close', this.onOutputError);
    this.#installConsoleCapture();

    if (!this.#write('\u001b[?1049h\u001b[?25l\u001b[2J\u001b[H')) {
      this.stop();
      return false;
    }
    this.#schedule();
    void this.#refreshMetrics();
    this.#draw();
    return true;
  }

  stop() {
    if (!this.active) return false;
    this.active = false;
    if (this.renderTimer) this.clearIntervalFn(this.renderTimer);
    if (this.metricsTimer) this.clearIntervalFn(this.metricsTimer);
    this.renderTimer = null;
    this.metricsTimer = null;

    this.stdin.off?.('data', this.onInput);
    this.stdout.off?.('resize', this.onResize);
    this.stdout.off?.('error', this.onOutputError);
    this.stdout.off?.('close', this.onOutputError);
    this.#restoreConsole();
    try {
      if (typeof this.stdin.setRawMode === 'function') this.stdin.setRawMode(this.previousRawMode);
    } catch {
      // Terminal restoration is best-effort; it must not interrupt shutdown.
    }
    if (this.inputWasPaused) this.stdin.pause?.();
    if (!this.outputUnavailable) this.#write('\u001b[0m\u001b[?25h\u001b[?1049l');
    return true;
  }

  #write(value) {
    if (this.outputUnavailable) return false;
    try {
      this.stdout.write(value);
      return true;
    } catch {
      this.outputUnavailable = true;
      return false;
    }
  }

  addLog(channel, message, level = 'info', options = {}) {
    if (!['server', 'inference'].includes(channel)) return false;
    const cleanMessage = cleanTerminalText(message);
    if (options.persist !== false) {
      try { this.onLog?.({ channel, message: cleanMessage, level }); } catch {}
    }
    const severity = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    const threshold = LOG_LEVELS[this.settings.terminal_hud_log_level] ?? LOG_LEVELS.info;
    if (severity < threshold) return false;

    const lines = cleanMessage.split('\n');
    const requestedTimestamp = options.timestamp == null ? null : new Date(options.timestamp);
    const at = requestedTimestamp && Number.isFinite(requestedTimestamp.getTime())
      ? requestedTimestamp
      : new Date();
    for (const line of lines) {
      if (!line && lines.length === 1) continue;
      const truncationSuffix = ' … [truncated]';
      const boundedLine = line.length > MAX_LOG_LINE_CHARS
        ? line.slice(0, MAX_LOG_LINE_CHARS - truncationSuffix.length) + truncationSuffix
        : line;
      this.logs[channel].push({ at, level, message: boundedLine });
    }
    const excess = this.logs[channel].length - this.settings.terminal_hud_scrollback_lines;
    if (excess > 0) {
      this.logs[channel].splice(0, excess);
      if (this.viewStart[channel] !== null) this.viewStart[channel] = Math.max(0, this.viewStart[channel] - excess);
    }
    return true;
  }

  #installConsoleCapture() {
    for (const method of CAPTURED_CONSOLE_METHODS) {
      const original = this.consoleTarget?.[method];
      if (typeof original !== 'function') continue;
      this.originalConsole.set(method, original);
      this.consoleTarget[method] = (...args) => {
        if (!this.active) return original.apply(this.consoleTarget, args);
        let message;
        try {
          message = format(...args);
        } catch {
          message = args.map(value => {
            try { return String(value); } catch { return '[unprintable log value]'; }
          }).join(' ');
        }
        const channel = /^\s*\[House inference(?: daemon)?\]/i.test(message) ? 'inference' : 'server';
        const level = method === 'warn' ? 'warn' : method === 'error' ? 'error' : method === 'debug' ? 'debug' : 'info';
        this.addLog(channel, message, level);
      };
    }
  }

  #restoreConsole() {
    for (const [method, original] of this.originalConsole) {
      this.consoleTarget[method] = original;
    }
    this.originalConsole.clear();
  }

  #schedule() {
    if (this.renderTimer) this.clearIntervalFn(this.renderTimer);
    if (this.metricsTimer) this.clearIntervalFn(this.metricsTimer);
    this.renderTimer = this.setIntervalFn(() => this.#draw(), this.settings.terminal_hud_refresh_ms);
    this.metricsTimer = this.setIntervalFn(() => void this.#refreshMetrics(), 5000);
    this.renderTimer?.unref?.();
    this.metricsTimer?.unref?.();
  }

  async #refreshMetrics() {
    if (!this.active || this.metricsInFlight) return;
    this.metricsInFlight = true;
    try {
      this.metrics = await this.getMetrics();
      this.metricsError = null;
    } catch (error) {
      this.metricsError = error?.message || String(error);
    } finally {
      const cpus = os.cpus();
      const sample = sumCpuTimes(cpus);
      if (this.cpuSample && sample.total > this.cpuSample.total) {
        const total = sample.total - this.cpuSample.total;
        const idle = sample.idle - this.cpuSample.idle;
        this.cpuPercent = Math.min(100, Math.max(0, ((total - idle) / total) * 100));
      }
      this.cpuSample = sample;
      this.metricsInFlight = false;
      this.#draw();
    }
  }

  #handleInput(chunk) {
    const input = String(chunk || '');
    if (input.includes('\u0003')) {
      // Raw TTY mode disables the terminal driver's normal SIGINT delivery.
      // Restore cooked mode before asking House to shut down, then invoke the
      // server's real shutdown callback instead of synthesizing process.emit().
      this.stop();
      if (this.onInterrupt) this.onInterrupt();
      else process.emit('SIGINT');
      return;
    }
    if (input.includes('q') || input.includes('Q')) {
      this.stop();
      return;
    }
    if (input.includes('\t')) {
      this.activePane = this.activePane === 'server' ? 'inference' : 'server';
      this.#draw(true);
      return;
    }
    if (input.includes('p') || input.includes('P')) {
      this.paused = !this.paused;
      this.#draw(true);
      return;
    }
    const state = this.lastPaneState[this.activePane];
    if (!state) return;
    if (input.includes('\u001b[5~') || input.includes('\u001b[A')) {
      this.#moveView(-Math.max(1, state.visibleRows - 2));
    } else if (input.includes('\u001b[6~') || input.includes('\u001b[B')) {
      this.#moveView(Math.max(1, state.visibleRows - 2));
    } else if (input.includes('\u001b[H') || input.includes('\u001b[1~')) {
      this.viewStart[this.activePane] = 0;
      this.#draw(true);
    } else if (input.includes('\u001b[F') || input.includes('\u001b[4~')) {
      this.viewStart[this.activePane] = null;
      this.#draw(true);
    } else if (input.includes('c') || input.includes('C')) {
      this.logs[this.activePane] = [];
      this.viewStart[this.activePane] = null;
      this.#draw(true);
    }
  }

  #moveView(delta) {
    const state = this.lastPaneState[this.activePane];
    if (!state) return;
    const current = this.viewStart[this.activePane] === null ? state.maxStart : this.viewStart[this.activePane];
    const next = Math.max(0, Math.min(state.maxStart, current + delta));
    this.viewStart[this.activePane] = next >= state.maxStart ? null : next;
    this.#draw(true);
  }

  #paint(text, colorCode) {
    if (this.settings.terminal_hud_theme !== 'color' || process.env.NO_COLOR !== undefined) return text;
    return '\u001b[' + colorCode + 'm' + text + '\u001b[0m';
  }

  #fit(text, width) {
    const value = cleanTerminalText(text);
    const characters = Array.from(value);
    return characters.length > width ? characters.slice(0, width).join('') : value.padEnd(width);
  }

  #frameLine(text, width, colorCode = null) {
    const body = this.#fit(text, Math.max(1, width - 4));
    const line = '│ ' + body + ' │';
    return colorCode ? this.#paint(line, colorCode) : line;
  }

  #border(width, left = '├', right = '┤') {
    return left + '─'.repeat(Math.max(0, width - 2)) + right;
  }

  #sectionHeader(title, width, active = false) {
    const label = (active ? '● ' : '') + title;
    const fill = Math.max(0, width - label.length - 5);
    return this.#paint('├─ ' + label + ' ' + '─'.repeat(fill) + '┤', active ? '36' : '90');
  }

  #timestamp(record) {
    switch (this.settings.terminal_hud_timestamp_format) {
      case 'none': return '';
      case 'iso': return record.at.toISOString().slice(11, 23) + ' ';
      default: return record.at.toLocaleTimeString() + ' ';
    }
  }

  #flattenLogLines(channel, width) {
    const lines = [];
    for (const record of this.logs[channel]) {
      const prefix = this.#timestamp(record) + record.level.toUpperCase().padEnd(5) + ' ';
      const message = cleanTerminalText(record.message);
      const firstWidth = Math.max(8, width - prefix.length);
      if (message.length <= firstWidth) {
        lines.push(prefix + message);
        continue;
      }
      let remaining = message;
      let first = true;
      while (remaining.length > 0) {
        const available = first ? firstWidth : Math.max(8, width - prefix.length);
        const part = Array.from(remaining).slice(0, available).join('');
        lines.push((first ? prefix : ' '.repeat(prefix.length)) + part);
        remaining = Array.from(remaining).slice(available).join('');
        first = false;
      }
    }
    return lines;
  }

  #paneRows(channel, visibleRows, width) {
    const lines = this.#flattenLogLines(channel, width);
    const maxStart = Math.max(0, lines.length - visibleRows);
    let start = this.viewStart[channel] === null
      ? maxStart
      : Math.min(maxStart, Math.max(0, this.viewStart[channel]));
    if (start >= maxStart) {
      this.viewStart[channel] = null;
      start = maxStart;
    }
    this.lastPaneState[channel] = { maxStart, visibleRows };
    const visible = lines.slice(start, start + visibleRows);
    if (!visible.length) visible.push(channel === 'server' ? 'Waiting for House server output…' : 'Waiting for inference output…');
    while (visible.length < visibleRows) visible.push('');
    return visible.map(line => this.#frameLine(line, width, channel === this.activePane ? '36' : null));
  }

  #statsLine() {
    const values = [];
    const memory = this.metrics?.memory;
    const gpuDevices = Array.isArray(this.metrics?.gpu?.devices) ? this.metrics.gpu.devices : [];
    const totalGpuMemory = gpuDevices.reduce((sum, device) => sum + (Number(device.memory_total_mib) || 0), 0);
    const usedGpuMemory = gpuDevices.reduce((sum, device) => sum + (Number(device.memory_used_mib) || 0), 0);
    const gpuUtil = gpuDevices.length
      ? gpuDevices.reduce((sum, device) => sum + (Number(device.utilization_percent) || 0), 0) / gpuDevices.length
      : null;
    const maxTemperature = gpuDevices.length
      ? Math.max(...gpuDevices.map(device => Number(device.temperature_celsius)).filter(Number.isFinite))
      : null;
    const disk = this.metrics?.disk?.house_data_directory;

    if (this.settings.terminal_hud_show_cpu) {
      values.push('CPU ' + (Number.isFinite(this.cpuPercent) ? Math.round(this.cpuPercent) + '%' : 'n/a'));
    }
    if (this.settings.terminal_hud_show_memory) {
      values.push('RAM ' + (memory ? formatGiB(memory.used_bytes) + '/' + formatGiB(memory.total_bytes) : 'n/a'));
    }
    if (this.settings.terminal_hud_show_disk) {
      values.push('DISK ' + (disk?.available && Number.isFinite(disk.used_bytes) && Number.isFinite(disk.total_bytes)
        ? formatGiB(disk.used_bytes) + '/' + formatGiB(disk.total_bytes) : 'n/a'));
    }
    if (this.settings.terminal_hud_show_gpu) {
      values.push('GPU ' + (Number.isFinite(gpuUtil) ? Math.round(gpuUtil) + '%' : 'n/a'));
    }
    if (this.settings.terminal_hud_show_vram) {
      values.push('VRAM ' + (totalGpuMemory > 0
        ? (usedGpuMemory / 1024).toFixed(1) + '/' + (totalGpuMemory / 1024).toFixed(1) + ' GB'
        : 'n/a'));
    }
    if (this.settings.terminal_hud_show_gpu_temperature) {
      values.push('GPU TEMP ' + (Number.isFinite(maxTemperature) ? Math.round(maxTemperature) + '°C' : 'n/a'));
    }
    return values.length ? values.join('  │  ') : 'Resource metrics hidden in Terminal Configurator';
  }

  #statusLine() {
    let status = {};
    try { status = this.getStatus() || {}; } catch {}
    const values = [];
    // Keep the pause state visible even when a long status line would clip its tail.
    if (this.paused) values.push('DISPLAY PAUSED');
    if (this.settings.terminal_hud_show_health) values.push('HOUSE ' + String(status.health || 'UNKNOWN').toUpperCase());
    if (this.settings.terminal_hud_show_inference) values.push('INFERENCE ' + String(status.inference || 'UNKNOWN').toUpperCase());
    if (this.settings.terminal_hud_show_resident) values.push('RESIDENT ' + (status.resident || 'none'));
    if (this.settings.terminal_hud_show_model) values.push('MODEL ' + formatModelLabel(status.model));
    if (this.settings.terminal_hud_show_runtime) values.push('RUNTIME ' + (status.runtime || 'unknown'));
    if (this.settings.terminal_hud_show_uptime) values.push('UP ' + formatUptime(status.uptime_seconds));
    return values.join('  │  ') || 'Status fields hidden in Terminal Configurator';
  }

  #drawStacked(width, height) {
    const contentRows = Math.max(3, height - 11);
    const serverContentRows = Math.max(1, Math.min(contentRows - 1,
      Math.round(contentRows * this.settings.terminal_hud_server_pane_percent / 100)));
    const inferenceContentRows = Math.max(1, contentRows - serverContentRows);
    const rows = [
      this.#border(width, '┌', '┐'),
      this.#frameLine('THE HOUSE  •  TERMINAL MONITOR  •  STACKED', width, '36'),
      this.#frameLine(this.#statsLine(), width, '32'),
      this.#border(width),
      this.#sectionHeader('HOUSE SERVER LOG', width, this.activePane === 'server'),
      ...this.#paneRows('server', serverContentRows, width),
      this.#border(width),
      this.#sectionHeader('INFERENCE LOG', width, this.activePane === 'inference'),
      ...this.#paneRows('inference', inferenceContentRows, width),
      this.#border(width),
      this.#frameLine(this.#statusLine(), width, '33'),
      this.#frameLine('TAB switch • PGUP/PGDN scroll • P pause • HOME/END • C clear • Q exit • Ctrl+C stop', width, '90'),
      this.#border(width, '└', '┘'),
    ];
    while (rows.length < height) rows.splice(rows.length - 2, 0, this.#frameLine('', width));
    return rows.slice(0, height);
  }

  #drawSideBySide(width, height) {
    const inner = width - 3;
    const leftWidth = Math.max(14, Math.floor(inner * this.settings.terminal_hud_server_pane_percent / 100));
    const rightWidth = Math.max(14, inner - leftWidth);
    const contentRows = Math.max(2, height - 10);
    const leftLines = this.#paneRows('server', contentRows, leftWidth + 4)
      .map(line => cleanTerminalText(line).replace(/^│ /, '').replace(/ │$/, ''));
    const rightLines = this.#paneRows('inference', contentRows, rightWidth + 4)
      .map(line => cleanTerminalText(line).replace(/^│ /, '').replace(/ │$/, ''));
    const horizontal = '├' + '─'.repeat(leftWidth) + '┬' + '─'.repeat(rightWidth) + '┤';
    const top = '┌' + '─'.repeat(leftWidth) + '┬' + '─'.repeat(rightWidth) + '┐';
    const heading = '│' + this.#fit(' HOUSE SERVER' + (this.activePane === 'server' ? ' ●' : ''), leftWidth) +
      '│' + this.#fit(' INFERENCE' + (this.activePane === 'inference' ? ' ●' : ''), rightWidth) + '│';
    const content = [];
    for (let index = 0; index < contentRows; index++) {
      content.push('│' + this.#fit(cleanTerminalText(leftLines[index] || '').replace(/^│ /, '').replace(/ │$/, ''), leftWidth) +
        '│' + this.#fit(cleanTerminalText(rightLines[index] || '').replace(/^│ /, '').replace(/ │$/, ''), rightWidth) + '│');
    }
    const rows = [
      this.#border(width, '┌', '┐'),
      this.#frameLine('THE HOUSE  •  TERMINAL MONITOR  •  SIDE BY SIDE', width, '36'),
      this.#frameLine(this.#statsLine(), width, '32'),
      this.#border(width),
      top,
      heading,
      ...content,
      horizontal,
      this.#frameLine(this.#statusLine(), width, '33'),
      this.#frameLine('TAB switch • PGUP/PGDN scroll • P pause • HOME/END • C clear • Q exit • Ctrl+C stop', width, '90'),
      this.#border(width, '└', '┘'),
    ];
    while (rows.length < height) rows.splice(rows.length - 2, 0, this.#frameLine('', width));
    return rows.slice(0, height);
  }

  #draw(force = false) {
    if (!this.active || (this.paused && !force)) return;
    const width = Number.isInteger(this.stdout.columns) ? this.stdout.columns : 100;
    const height = Number.isInteger(this.stdout.rows) ? this.stdout.rows : 30;
    if (width < 45 || height < 14) {
      if (!this.#write('\u001b[H' + 'The House terminal HUD needs a terminal at least 45 columns by 14 rows. Resize or press Q to return to normal logs.\n')) this.stop();
      return;
    }
    const rows = this.settings.terminal_hud_layout === 'side_by_side'
      ? this.#drawSideBySide(width, height)
      : this.#drawStacked(width, height);
    if (!this.#write('\u001b[H\u001b[2J' + rows.join('\n'))) this.stop();
  }
}
