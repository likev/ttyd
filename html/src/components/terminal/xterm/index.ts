import { bind } from 'decko';
import type { IDisposable, ITerminalOptions } from '@xterm/xterm';
import { Terminal } from '@xterm/xterm';
import { CanvasAddon } from '@xterm/addon-canvas';
import { WebglAddon } from '@xterm/addon-webgl';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ImageAddon } from '@xterm/addon-image';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { OverlayAddon } from './addons/overlay';
import { ZmodemAddon } from './addons/zmodem';

import '@xterm/xterm/css/xterm.css';

declare const __ENABLE_EXTRAS__: boolean;

const CMD_PAUSE_BYTES = new Uint8Array(['2'.charCodeAt(0)]);
const CMD_RESUME_BYTES = new Uint8Array(['3'.charCodeAt(0)]);

interface TtydTerminal extends Terminal {
    fit(): void;
}

declare global {
    interface Window {
        term: TtydTerminal;
    }
}

enum Command {
    // server side
    OUTPUT = '0',
    SET_WINDOW_TITLE = '1',
    SET_PREFERENCES = '2',

    // client side
    INPUT = '0',
    RESIZE_TERMINAL = '1',
    PAUSE = '2',
    RESUME = '3',
}
type Preferences = ITerminalOptions & ClientOptions;

export type RendererType = 'dom' | 'canvas' | 'webgl';

export function isMobileDevice(): boolean {
    return (
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 0 && /Macintosh/i.test(navigator.userAgent))
    );
}

export interface ClientOptions {
    rendererType: RendererType;
    disableLeaveAlert: boolean;
    disableResizeOverlay: boolean;
    enableZmodem: boolean;
    enableTrzsz: boolean;
    enableSixel: boolean;
    titleFixed?: string;
    isWindows: boolean;
    trzszDragInitTimeout: number;
    unicodeVersion: string;
    mobileFontSize?: number;
    columns?: number;
}

export interface FlowControl {
    limit: number;
    highWater: number;
    lowWater: number;
}

export interface XtermOptions {
    wsUrl: string;
    wtUrl?: string;
    tokenUrl: string;
    flowControl: FlowControl;
    clientOptions: ClientOptions;
    termOptions: ITerminalOptions;
}

interface WebTransportCloseInfo {
    closeCode?: number;
    reason?: string;
}

interface WebTransportBidiStream {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
}

interface WebTransportLike {
    readonly ready: Promise<void>;
    readonly closed: Promise<WebTransportCloseInfo>;
    createBidirectionalStream(): Promise<WebTransportBidiStream>;
    close(closeInfo?: WebTransportCloseInfo): void;
}

type WebTransportCtor = new (url: string) => WebTransportLike;

function toDisposable(f: () => void): IDisposable {
    return { dispose: f };
}

function addEventListener(target: EventTarget, type: string, listener: EventListener): IDisposable {
    target.addEventListener(type, listener);
    return toDisposable(() => target.removeEventListener(type, listener));
}

export class Xterm {
    private disposables: IDisposable[] = [];
    private textEncoder = new TextEncoder();
    private textDecoder = new TextDecoder();
    private written = 0;
    private pending = 0;
    private flowPaused = false;
    private writeQueue: Uint8Array[] = [];
    private writeQueueBytes = 0;
    private writeRafId?: number;
    private lastWriteFlush = 0;
    private syntheticWheels = new WeakSet<WheelEvent>();
    private wheelAccumY = 0;
    private wheelLastSent = 0;
    private wheelRafId?: number;
    private wheelLastPos = { clientX: 0, clientY: 0, altKey: false };
    private fitTimer?: number;
    private lastSentCols = 0;
    private lastSentRows = 0;
    private desiredRenderer: RendererType = 'webgl';
    private webglContextLost = false;

    public terminal: Terminal;
    private fitAddon = new FitAddon();
    private overlayAddon = new OverlayAddon();
    private webglAddon?: WebglAddon;
    private canvasAddon?: CanvasAddon;
    private zmodemAddon?: ZmodemAddon;

    private socket?: WebSocket;
    private wt?: WebTransportLike;
    private wtWriter?: WritableStreamDefaultWriter<Uint8Array>;
    private wtReader?: ReadableStreamDefaultReader<Uint8Array>;
    private wtWriteChain: Promise<void> = Promise.resolve();
    private transportMode: 'wt' | 'ws' = 'ws';
    private wtCompressed = false;
    private wtDisabled = false;
    private token?: string;
    private opened = false;
    private title?: string;
    private titleFixed?: string;
    private resizeOverlay = true;
    private reconnect = true;
    private doReconnect = true;
    private reconnectTrigger?: () => void;
    private reconnectDisposables: IDisposable[] = [];

    private writeFunc = (data: Uint8Array) => this.writeData(data);

    constructor(
        private options: XtermOptions,
        private sendCb: () => void
    ) {}

    dispose() {
        if (this.writeRafId !== undefined) {
            cancelAnimationFrame(this.writeRafId);
            this.writeRafId = undefined;
        }
        if (this.wheelRafId !== undefined) {
            cancelAnimationFrame(this.wheelRafId);
            this.wheelRafId = undefined;
        }
        this.wheelAccumY = 0;
        this.writeQueue.length = 0;
        this.writeQueueBytes = 0;
        if (this.fitTimer !== undefined) {
            clearTimeout(this.fitTimer);
            this.fitTimer = undefined;
        }
        this.closeWebTransport();
        this.reconnectTrigger = undefined;
        for (const d of this.reconnectDisposables) {
            d.dispose();
        }
        this.reconnectDisposables.length = 0;
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables.length = 0;
    }

    @bind
    private register<T extends IDisposable>(d: T): T {
        this.disposables.push(d);
        return d;
    }

    @bind
    public sendFile(files: FileList) {
        this.zmodemAddon?.sendFile(files);
    }

    @bind
    public async refreshToken() {
        try {
            const resp = await fetch(this.options.tokenUrl);
            if (resp.ok) {
                const json = await resp.json();
                this.token = json.token;
            }
        } catch (e) {
            console.error(`[ttyd] fetch ${this.options.tokenUrl}: `, e);
        }
    }

    @bind
    private onWindowUnload(event: BeforeUnloadEvent) {
        event.preventDefault();
        if (this.isTransportOpen()) {
            const message = 'Close terminal? this will also terminate the command.';
            event.returnValue = message;
            return message;
        }
        return undefined;
    }

    private isTransportOpen(): boolean {
        if (this.transportMode === 'wt') {
            return Boolean(this.wt && this.wtWriter);
        }
        return this.socket?.readyState === WebSocket.OPEN;
    }

    private closeWebTransport() {
        const wt = this.wt;
        const reader = this.wtReader;
        const writer = this.wtWriter;
        this.wt = undefined;
        this.wtReader = undefined;
        this.wtWriter = undefined;
        this.wtWriteChain = Promise.resolve();
        try {
            reader?.cancel().catch(() => {});
        } catch {
            // ignore
        }
        try {
            writer?.close().catch(() => {});
        } catch {
            // ignore
        }
        try {
            wt?.close();
        } catch {
            // ignore
        }
    }

    private sendRaw(payload: Uint8Array) {
        if (this.transportMode === 'wt') {
            const writer = this.wtWriter;
            if (!writer) return;
            const framed = new Uint8Array(4 + payload.length);
            const len = payload.length;
            framed[0] = (len >>> 24) & 0xff;
            framed[1] = (len >>> 16) & 0xff;
            framed[2] = (len >>> 8) & 0xff;
            framed[3] = len & 0xff;
            framed.set(payload, 4);
            this.wtWriteChain = this.wtWriteChain.then(() => writer.write(framed)).catch(() => {});
            return;
        }
        this.socket?.send(payload);
    }

    @bind
    public open(parent: HTMLElement) {
        if (isMobileDevice()) {
            const mobileSize = this.options.clientOptions.mobileFontSize || 16;
            if ((this.options.termOptions.fontSize || 13) < mobileSize) {
                this.options.termOptions.fontSize = mobileSize;
            }
            // Reclaim xterm 6 FitAddon's 14px desktop scrollbar gutter on mobile
            if (!this.options.termOptions.overviewRuler) {
                this.options.termOptions.overviewRuler = { width: 1 };
            }
        }
        this.syncThemeBackground(this.options.termOptions.theme?.background);
        this.terminal = new Terminal(this.options.termOptions);
        const { terminal, fitAddon, overlayAddon } = this;
        window.term = terminal as TtydTerminal;
        window.term.fit = () => {
            this.fit();
        };

        terminal.loadAddon(fitAddon);
        terminal.loadAddon(overlayAddon);
        terminal.loadAddon(new WebLinksAddon());
        terminal.attachCustomWheelEventHandler(this.onCustomWheel);

        terminal.open(parent);
        this.fit();
        requestAnimationFrame(() => this.fit());
    }

    private syncThemeBackground(bg?: string) {
        if (!bg) return;
        document.documentElement.style.setProperty('--term-bg', bg);
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', bg);
    }

    @bind
    public isAlternateOrMouseActive(): boolean {
        if (!this.terminal) return false;
        return this.terminal.modes.mouseTrackingMode !== 'none' || this.terminal.buffer.active.type === 'alternate';
    }

    @bind
    public sendScrollStep(
        direction: -1 | 1,
        clientX: number,
        clientY: number,
        mods?: { altKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }
    ) {
        const { terminal } = this;
        if (!terminal) return;

        if (terminal.modes.mouseTrackingMode !== 'none' && terminal.element) {
            const ev = new WheelEvent('wheel', {
                deltaY: direction,
                deltaMode: WheelEvent.DOM_DELTA_LINE,
                clientX,
                clientY,
                altKey: Boolean(mods?.altKey),
                ctrlKey: Boolean(mods?.ctrlKey),
                shiftKey: Boolean(mods?.shiftKey),
                bubbles: true,
                cancelable: true,
            });
            this.syntheticWheels.add(ev);
            terminal.element.dispatchEvent(ev);
            return;
        }

        if (terminal.buffer.active.type === 'alternate') {
            const appCursor = terminal.modes.applicationCursorKeysMode;
            const seq = direction < 0 ? (appCursor ? '\x1bOA' : '\x1b[A') : appCursor ? '\x1bOB' : '\x1b[B';
            this.sendData(seq);
        }
    }

    @bind
    private flushCoalescedWheel() {
        this.wheelRafId = undefined;
        const STEP_PX = 40;
        const CADENCE_MS = 32;
        if (Math.abs(this.wheelAccumY) < STEP_PX) return;

        const now = performance.now();
        if (now - this.wheelLastSent < CADENCE_MS) {
            this.wheelRafId = requestAnimationFrame(this.flushCoalescedWheel);
            return;
        }

        const dir: -1 | 1 = this.wheelAccumY < 0 ? -1 : 1;
        const steps = Math.min(2, Math.floor(Math.abs(this.wheelAccumY) / STEP_PX));
        this.wheelAccumY -= dir * steps * STEP_PX;
        // Clamp runaway trackpad momentum so tmux isn't flooded with delayed ticks
        if (Math.abs(this.wheelAccumY) > STEP_PX * 3) {
            this.wheelAccumY = dir * STEP_PX * 3;
        }
        this.wheelLastSent = now;

        const { clientX, clientY, altKey } = this.wheelLastPos;
        for (let i = 0; i < steps; i++) {
            this.sendScrollStep(dir, clientX, clientY, { altKey });
        }

        if (Math.abs(this.wheelAccumY) >= STEP_PX) {
            this.wheelRafId = requestAnimationFrame(this.flushCoalescedWheel);
        }
    }

    @bind
    private onCustomWheel(e: WheelEvent): boolean {
        if (this.syntheticWheels.has(e)) return true;
        if (!this.terminal || this.terminal.modes.mouseTrackingMode === 'none') return true;
        if (e.ctrlKey || e.shiftKey || e.deltaY === 0) return true;

        const STEP_PX = 40;
        const CADENCE_MS = 32;
        const px =
            e.deltaMode === WheelEvent.DOM_DELTA_LINE
                ? e.deltaY * 24
                : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
                  ? e.deltaY * 400
                  : e.deltaY;

        // Reset remainder on direction reversal for instant responsiveness
        if ((this.wheelAccumY > 0 && px < 0) || (this.wheelAccumY < 0 && px > 0)) {
            this.wheelAccumY = 0;
        }

        this.wheelAccumY += px;
        this.wheelLastPos = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey };

        const now = performance.now();
        if (now - this.wheelLastSent >= CADENCE_MS && Math.abs(this.wheelAccumY) >= STEP_PX) {
            const dir: -1 | 1 = this.wheelAccumY < 0 ? -1 : 1;
            this.wheelAccumY -= dir * STEP_PX;
            this.wheelLastSent = now;
            if (Math.abs(this.wheelAccumY) >= STEP_PX && this.wheelRafId === undefined) {
                this.wheelRafId = requestAnimationFrame(this.flushCoalescedWheel);
            }
            return true;
        }

        e.preventDefault();
        if (Math.abs(this.wheelAccumY) >= STEP_PX && this.wheelRafId === undefined) {
            this.wheelRafId = requestAnimationFrame(this.flushCoalescedWheel);
        }
        return false;
    }

    @bind
    public fit() {
        if (this.fitTimer !== undefined) {
            clearTimeout(this.fitTimer);
            this.fitTimer = undefined;
        }
        this.fitAddon.fit();
        if (this.terminal && this.terminal.cols < 30 && (this.terminal.options.fontSize || 13) > 10) {
            this.terminal.options.fontSize = Math.max(10, (this.terminal.options.fontSize || 13) - 1);
            this.fitAddon.fit();
        }
    }

    @bind
    public scheduleFit(delayMs = 60) {
        if (this.fitTimer !== undefined) {
            clearTimeout(this.fitTimer);
        }
        this.fitTimer = window.setTimeout(() => {
            this.fitTimer = undefined;
            this.fit();
        }, delayMs);
    }

    @bind
    public setFontScale(scaleRatio: number, percentLabel: string) {
        const baseSize = this.options.clientOptions.mobileFontSize || 16;
        const newSize = Math.max(10, Math.round(baseSize * scaleRatio));
        if (this.terminal) {
            this.terminal.options.fontSize = newSize;
            this.fitAddon.fit();
            this.overlayAddon.showOverlay(`Font: ${percentLabel} (${newSize}px)`, 600);
        }
    }

    @bind
    private initListeners() {
        const { terminal, overlayAddon, register, sendData } = this;
        register(
            terminal.onTitleChange(data => {
                if (data && data !== '' && !this.titleFixed) {
                    document.title = data + ' | ' + this.title;
                }
            })
        );
        register(terminal.onData(data => sendData(data)));
        register(terminal.onBinary(data => sendData(Uint8Array.from(data, v => v.charCodeAt(0)))));
        register(
            terminal.onResize(({ cols, rows }) => {
                if (cols === this.lastSentCols && rows === this.lastSentRows) return;
                this.lastSentCols = cols;
                this.lastSentRows = rows;
                const msg = JSON.stringify({ columns: cols, rows: rows });
                this.sendRaw(this.textEncoder.encode(Command.RESIZE_TERMINAL + msg));
                if (this.resizeOverlay) overlayAddon.showOverlay(`${cols}x${rows}`, 300);
            })
        );
        register(
            terminal.onSelectionChange(() => {
                const selection = this.terminal.getSelection();
                if (!selection) return;
                this.copyToClipboard(selection, true).then(ok => {
                    if (ok) this.overlayAddon?.showOverlay('\u2702', 200);
                });
            })
        );
        register(
            terminal.parser.registerOscHandler(52, data => {
                const idx = data.indexOf(';');
                if (idx === -1) return false;
                const payload = data.slice(idx + 1);
                // Never answer clipboard read queries ('?') for security
                if (!payload || payload === '?') return true;
                try {
                    const binary = atob(payload);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) {
                        bytes[i] = binary.charCodeAt(i);
                    }
                    const text = this.textDecoder.decode(bytes);
                    this.copyToClipboard(text, false).then(ok => {
                        if (ok) this.overlayAddon?.showOverlay('\u2702', 200);
                    });
                } catch (e) {
                    console.warn('[ttyd] failed to decode OSC 52 clipboard payload', e);
                }
                return true;
            })
        );
        register(addEventListener(window, 'resize', () => this.scheduleFit()));
        register(addEventListener(document, 'visibilitychange', this.onVisibilityChange));
        register(addEventListener(window, 'beforeunload', this.onWindowUnload));
    }

    @bind
    private async copyToClipboard(text: string, allowSelectionFallback: boolean): Promise<boolean> {
        if (navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch {
                // Fall through to execCommand fallback
            }
        }
        if (allowSelectionFallback) {
            try {
                return document.execCommand('copy');
            } catch {
                return false;
            }
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return ok;
        } catch {
            return false;
        }
    }

    @bind
    private onVisibilityChange() {
        if (document.visibilityState === 'visible') {
            if (this.writeQueue.length > 0) {
                this.flushWriteQueue();
            }
            if (this.webglContextLost && this.desiredRenderer === 'webgl') {
                this.webglContextLost = false;
                this.setRendererType('webgl');
            }
        }
    }

    @bind
    private flushWrite(data: string | Uint8Array) {
        const { terminal } = this;
        const { limit, highWater, lowWater } = this.options.flowControl;

        this.written += data.length;
        if (this.written > limit) {
            terminal.write(data, () => {
                this.pending = Math.max(this.pending - 1, 0);
                if (this.flowPaused && this.pending < lowWater) {
                    this.flowPaused = false;
                    this.sendRaw(CMD_RESUME_BYTES);
                }
            });
            this.pending++;
            this.written = 0;
            if (!this.flowPaused && this.pending > highWater) {
                this.flowPaused = true;
                this.sendRaw(CMD_PAUSE_BYTES);
            }
        } else {
            terminal.write(data);
        }
    }

    @bind
    private flushWriteQueue() {
        if (this.writeRafId !== undefined) {
            cancelAnimationFrame(this.writeRafId);
            this.writeRafId = undefined;
        }
        const count = this.writeQueue.length;
        if (count === 0) return;

        this.lastWriteFlush = performance.now();
        if (count === 1) {
            const single = this.writeQueue[0];
            this.writeQueue.length = 0;
            this.writeQueueBytes = 0;
            this.flushWrite(single);
            return;
        }

        const merged = new Uint8Array(this.writeQueueBytes);
        let offset = 0;
        for (let i = 0; i < count; i++) {
            const chunk = this.writeQueue[i];
            merged.set(chunk, offset);
            offset += chunk.length;
        }
        this.writeQueue.length = 0;
        this.writeQueueBytes = 0;
        this.flushWrite(merged);
    }

    @bind
    public writeData(data: string | Uint8Array) {
        if (typeof data === 'string') {
            this.flushWriteQueue();
            this.flushWrite(data);
            return;
        }
        if (data.length === 0) return;

        // When hidden, rAF is paused by browsers; flush directly so flow control stays active
        if (document.hidden) {
            this.flushWriteQueue();
            this.flushWrite(data);
            return;
        }

        // Flush immediately on idle (>=16ms since last flush) for 0ms interactive typing echo;
        // batch rapid bursts (e.g. AI streaming / spinners) into one terminal.write per animation frame.
        const now = performance.now();
        if (this.writeQueue.length === 0 && now - this.lastWriteFlush >= 16) {
            this.lastWriteFlush = now;
            this.flushWrite(data);
            return;
        }

        this.writeQueue.push(data);
        this.writeQueueBytes += data.length;
        if (this.writeQueueBytes >= 65536) {
            this.flushWriteQueue();
        } else if (this.writeRafId === undefined) {
            this.writeRafId = requestAnimationFrame(this.flushWriteQueue);
        }
    }

    @bind
    public sendData(data: string | Uint8Array) {
        const { textEncoder } = this;
        if (!this.isTransportOpen()) {
            if (this.reconnectTrigger) {
                const isEnter =
                    (typeof data === 'string' && (data === '\r' || data === '\n')) ||
                    (data instanceof Uint8Array && (data[0] === 13 || data[0] === 10));
                if (isEnter) {
                    this.reconnectTrigger();
                }
            }
            return;
        }

        if (typeof data === 'string') {
            const payload = new Uint8Array(data.length * 3 + 1);
            payload[0] = Command.INPUT.charCodeAt(0);
            const stats = textEncoder.encodeInto(data, payload.subarray(1));
            this.sendRaw(payload.subarray(0, (stats.written as number) + 1));
        } else {
            const payload = new Uint8Array(data.length + 1);
            payload[0] = Command.INPUT.charCodeAt(0);
            payload.set(data, 1);
            this.sendRaw(payload);
        }
    }

    @bind
    public connect() {
        const params = new URLSearchParams(window.location.search);
        const forceWs = params.get('transport') === 'ws';
        const WTCtor = (globalThis as unknown as { WebTransport?: WebTransportCtor }).WebTransport;

        if (typeof WTCtor === 'function' && this.options.wtUrl && !forceWs && !this.wtDisabled) {
            this.connectWebTransport(WTCtor, this.options.wtUrl);
            return;
        }
        this.connectWebSocket();
    }

    private connectWebSocket() {
        this.transportMode = 'ws';
        this.socket = new WebSocket(this.options.wsUrl, ['tty']);
        const { socket, register } = this;

        socket.binaryType = 'arraybuffer';
        register(addEventListener(socket, 'open', this.onSocketOpen));
        register(addEventListener(socket, 'message', this.onSocketData as EventListener));
        register(addEventListener(socket, 'close', this.onSocketClose as EventListener));
        register(addEventListener(socket, 'error', () => (this.doReconnect = false)));
    }

    private async connectWebTransport(WTCtor: WebTransportCtor, wtUrl: string) {
        let wt: WebTransportLike | undefined;
        let timeoutId: number | undefined;
        let decompressor: TransformStream<Uint8Array, Uint8Array> | undefined;
        try {
            const DS = (globalThis as unknown as {
                DecompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array>;
            }).DecompressionStream;
            if (typeof DS === 'function') {
                try {
                    decompressor = new DS('deflate-raw');
                } catch {
                    decompressor = undefined;
                }
            }

            let targetUrl = wtUrl;
            if (decompressor) {
                const u = new URL(wtUrl);
                u.searchParams.set('compress', 'deflate');
                targetUrl = u.toString();
            }

            wt = new WTCtor(targetUrl);
            await Promise.race([
                wt.ready,
                new Promise<never>((_, reject) => {
                    timeoutId = window.setTimeout(() => reject(new Error('WebTransport handshake timeout')), 3000);
                }),
            ]);
            if (timeoutId !== undefined) clearTimeout(timeoutId);

            const stream = await wt.createBidirectionalStream();
            this.transportMode = 'wt';
            this.wtCompressed = Boolean(decompressor);
            this.wt = wt;
            this.wtWriter = stream.writable.getWriter();
            const readable = decompressor ? stream.readable.pipeThrough(decompressor) : stream.readable;
            this.wtReader = readable.getReader();
            this.wtWriteChain = Promise.resolve();

            const activeWt = wt;
            activeWt.closed
                .then(info => {
                    if (this.wt === activeWt) {
                        this.onTransportClose(info?.closeCode ?? 1006);
                    }
                })
                .catch(() => {
                    if (this.wt === activeWt) {
                        this.onTransportClose(1006);
                    }
                });

            this.onTransportOpen();
            this.readWtLoop(this.wtReader, activeWt);
        } catch (err) {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            console.warn('[ttyd] WebTransport unavailable, falling back to WebSocket:', err);
            try {
                wt?.close();
            } catch {
                // ignore
            }
            this.wtDisabled = true;
            this.connectWebSocket();
        }
    }

    private async readWtLoop(reader: ReadableStreamDefaultReader<Uint8Array>, activeWt: WebTransportLike) {
        let acc = new Uint8Array(65536);
        let accLen = 0;

        try {
            while (this.wt === activeWt) {
                const { value, done } = await reader.read();
                if (done) break;
                if (!value || value.length === 0) continue;

                if (accLen + value.length > acc.length) {
                    let nextCap = acc.length * 2;
                    while (nextCap < accLen + value.length) nextCap *= 2;
                    const grown = new Uint8Array(nextCap);
                    grown.set(acc.subarray(0, accLen), 0);
                    acc = grown;
                }
                acc.set(value, accLen);
                accLen += value.length;

                let offset = 0;
                while (accLen - offset >= 4) {
                    const frameLen =
                        ((acc[offset] << 24) | (acc[offset + 1] << 16) | (acc[offset + 2] << 8) | acc[offset + 3]) >>>
                        0;
                    if (accLen - offset < 4 + frameLen) break;
                    // Copy frame payload out so acc can be safely reused/compacted
                    const frame = acc.slice(offset + 4, offset + 4 + frameLen);
                    offset += 4 + frameLen;
                    this.onTransportData(frame);
                }

                if (offset > 0) {
                    const remaining = accLen - offset;
                    if (remaining > 0) {
                        acc.copyWithin(0, offset, accLen);
                    }
                    accLen = remaining;
                }
            }
        } catch (err) {
            if (this.wt === activeWt) {
                console.warn('[ttyd] WebTransport stream read ended:', err);
            }
        }
    }

    @bind
    private onSocketOpen() {
        this.onTransportOpen();
    }

    private onTransportOpen() {
        console.log(
            this.transportMode === 'wt'
                ? `[ttyd] connected via WebTransport (HTTP/3${this.wtCompressed ? ', deflate-raw' : ''})`
                : '[ttyd] connected via WebSocket'
        );

        this.written = 0;
        this.pending = 0;
        this.flowPaused = false;
        this.lastWriteFlush = 0;
        if (this.writeRafId !== undefined) {
            cancelAnimationFrame(this.writeRafId);
            this.writeRafId = undefined;
        }
        this.writeQueue.length = 0;
        this.writeQueueBytes = 0;

        const { textEncoder, terminal, overlayAddon } = this;
        this.lastSentCols = terminal.cols;
        this.lastSentRows = terminal.rows;
        const msg = JSON.stringify({ AuthToken: this.token ?? '', columns: terminal.cols, rows: terminal.rows });
        this.sendRaw(textEncoder.encode(msg));

        if (this.opened) {
            terminal.reset();
            terminal.options.disableStdin = false;
            overlayAddon.showOverlay('Reconnected', 300);
        } else {
            this.opened = true;
        }

        this.reconnectTrigger = undefined;
        this.doReconnect = this.reconnect;
        this.initListeners();
        terminal.focus();
    }

    @bind
    private onSocketClose(event: CloseEvent) {
        this.onTransportClose(event.code);
    }

    private onTransportClose(code: number) {
        const label = this.transportMode === 'wt' ? 'webtransport' : 'websocket';
        console.log(`[ttyd] ${label} connection closed with code: ${code}`);

        const { refreshToken, connect, doReconnect, overlayAddon } = this;
        overlayAddon.showOverlay('Connection Closed');
        this.dispose();

        const reconnectNow = () => {
            // Reuse cached token unless auth failed (1008 policy violation) or token wasn't fetched yet
            if (this.token !== undefined && code !== 1008) {
                connect();
            } else {
                refreshToken().then(connect);
            }
        };

        // 1000: CLOSE_NORMAL
        if (code !== 1000 && doReconnect) {
            overlayAddon.showOverlay('Reconnecting...');
            reconnectNow();
        } else {
            const { terminal } = this;
            const triggerReconnect = () => {
                if (!this.reconnectTrigger) return;
                this.reconnectTrigger = undefined;
                for (const d of this.reconnectDisposables) {
                    d.dispose();
                }
                this.reconnectDisposables.length = 0;
                overlayAddon.showOverlay('Reconnecting...');
                reconnectNow();
            };
            this.reconnectTrigger = triggerReconnect;

            this.reconnectDisposables.push(
                terminal.onKey(e => {
                    const domEvent = e.domEvent;
                    if (domEvent.key === 'Enter') {
                        triggerReconnect();
                    }
                }),
                terminal.onData(data => {
                    if (data === '\r' || data === '\n') {
                        triggerReconnect();
                    }
                })
            );
            overlayAddon.showOverlay('Press ⏎ to Reconnect');
        }
    }

    @bind
    private parseOptsFromUrlQuery(query: string): Preferences {
        const { terminal } = this;
        const { clientOptions } = this.options;
        const prefs = {} as Preferences;
        const queryObj = Array.from(new URLSearchParams(query) as unknown as Iterable<[string, string]>);

        for (const [k, queryVal] of queryObj) {
            let v = clientOptions[k];
            if (v === undefined) v = terminal.options[k];
            switch (typeof v) {
                case 'boolean':
                    prefs[k] = queryVal === 'true' || queryVal === '1';
                    break;
                case 'number':
                case 'bigint':
                    prefs[k] = Number.parseInt(queryVal, 10);
                    break;
                case 'string':
                    prefs[k] = queryVal;
                    break;
                case 'object':
                    prefs[k] = JSON.parse(queryVal);
                    break;
                default:
                    console.warn(`[ttyd] maybe unknown option: ${k}=${queryVal}, treating as string`);
                    prefs[k] = queryVal;
                    break;
            }
        }

        return prefs;
    }

    @bind
    private onSocketData(event: MessageEvent) {
        this.onTransportData(new Uint8Array(event.data as ArrayBuffer));
    }

    private onTransportData(raw: Uint8Array) {
        if (raw.length === 0) return;
        const { textDecoder } = this;
        const cmd = String.fromCharCode(raw[0]);
        const data = raw.subarray(1);

        switch (cmd) {
            case Command.OUTPUT:
                this.writeFunc(data);
                break;
            case Command.SET_WINDOW_TITLE:
                this.title = textDecoder.decode(data);
                document.title = this.title;
                break;
            case Command.SET_PREFERENCES:
                this.applyPreferences({
                    ...this.options.clientOptions,
                    ...JSON.parse(textDecoder.decode(data)),
                    ...this.parseOptsFromUrlQuery(window.location.search),
                } as Preferences);
                break;
            default:
                console.warn(`[ttyd] unknown command: ${cmd}`);
                break;
        }
    }

    @bind
    private applyPreferences(prefs: Preferences) {
        const { terminal, fitAddon, register } = this;
        if (__ENABLE_EXTRAS__ && (prefs.enableZmodem || prefs.enableTrzsz)) {
            this.zmodemAddon = new ZmodemAddon({
                zmodem: prefs.enableZmodem,
                trzsz: prefs.enableTrzsz,
                windows: prefs.isWindows,
                trzszDragInitTimeout: prefs.trzszDragInitTimeout,
                onSend: this.sendCb,
                sender: this.sendData,
                writer: this.writeData,
            });
            this.writeFunc = data => this.zmodemAddon?.consume(data);
            terminal.loadAddon(register(this.zmodemAddon));
        }

        for (const [key, value] of Object.entries(prefs)) {
            switch (key) {
                case 'rendererType':
                    this.setRendererType(value);
                    break;
                case 'disableLeaveAlert':
                    if (value) {
                        window.removeEventListener('beforeunload', this.onWindowUnload);
                        console.log('[ttyd] Leave site alert disabled');
                    }
                    break;
                case 'disableResizeOverlay':
                    if (value) {
                        console.log('[ttyd] Resize overlay disabled');
                        this.resizeOverlay = false;
                    }
                    break;
                case 'disableReconnect':
                    if (value) {
                        console.log('[ttyd] Reconnect disabled');
                        this.reconnect = false;
                        this.doReconnect = false;
                    }
                    break;
                case 'enableZmodem':
                    if (value) console.log('[ttyd] Zmodem enabled');
                    break;
                case 'enableTrzsz':
                    if (value) console.log('[ttyd] trzsz enabled');
                    break;
                case 'trzszDragInitTimeout':
                    if (value) console.log(`[ttyd] trzsz drag init timeout: ${value}`);
                    break;
                case 'enableSixel':
                    if (__ENABLE_EXTRAS__ && value) {
                        terminal.loadAddon(register(new ImageAddon()));
                        console.log('[ttyd] Sixel enabled');
                    }
                    break;
                case 'titleFixed':
                    if (!value || value === '') return;
                    console.log(`[ttyd] setting fixed title: ${value}`);
                    this.titleFixed = value;
                    document.title = value;
                    break;
                case 'isWindows':
                    if (value) console.log('[ttyd] is windows');
                    break;
                case 'mobileFontSize':
                    if (isMobileDevice() && typeof value === 'number' && value > 0) {
                        terminal.options.fontSize = value;
                        this.fit();
                    }
                    break;
                case 'columns':
                    if (typeof value === 'number' && value > 0) {
                        terminal.resize(value, terminal.rows);
                    }
                    break;
                case 'unicodeVersion':
                    switch (value) {
                        case 6:
                        case '6':
                            console.log('[ttyd] setting Unicode version: 6');
                            break;
                        case 11:
                        case '11':
                        default:
                            console.log('[ttyd] setting Unicode version: 11');
                            terminal.loadAddon(new Unicode11Addon());
                            terminal.unicode.activeVersion = '11';
                            break;
                    }
                    break;
                default:
                    console.log(`[ttyd] option: ${key}=${JSON.stringify(value)}`);
                    if (terminal.options[key] instanceof Object) {
                        terminal.options[key] = Object.assign({}, terminal.options[key], value);
                    } else {
                        terminal.options[key] = value;
                    }
                    if (key === 'theme' && value && typeof value === 'object' && 'background' in value) {
                        this.syncThemeBackground((value as { background?: string }).background);
                    }
                    if (key.indexOf('font') === 0) fitAddon.fit();
                    break;
            }
        }
    }

    @bind
    private setRendererType(value: RendererType) {
        const { terminal } = this;
        this.desiredRenderer = value;
        const disposeCanvasRenderer = () => {
            try {
                this.canvasAddon?.dispose();
            } catch {
                // ignore
            }
            this.canvasAddon = undefined;
        };
        const disposeWebglRenderer = () => {
            try {
                this.webglAddon?.dispose();
            } catch {
                // ignore
            }
            this.webglAddon = undefined;
        };
        const enableCanvasRenderer = () => {
            if (!__ENABLE_EXTRAS__) {
                disposeWebglRenderer();
                return;
            }
            if (this.canvasAddon) return;
            this.canvasAddon = new CanvasAddon();
            disposeWebglRenderer();
            try {
                this.terminal.loadAddon(this.canvasAddon);
                console.log('[ttyd] canvas renderer loaded');
            } catch (e) {
                console.log('[ttyd] canvas renderer could not be loaded, falling back to dom renderer', e);
                disposeCanvasRenderer();
            }
        };
        const enableWebglRenderer = () => {
            if (this.webglAddon) return;
            this.webglAddon = new WebglAddon();
            disposeCanvasRenderer();
            try {
                this.webglAddon.onContextLoss(() => {
                    this.webglContextLost = true;
                    disposeWebglRenderer();
                });
                terminal.loadAddon(this.webglAddon);
                this.webglContextLost = false;
                console.log('[ttyd] WebGL renderer loaded');
                // Re-fit after switching to WebGL in case cell metrics differ from DOM renderer
                requestAnimationFrame(() => this.fit());
            } catch (e) {
                console.log('[ttyd] WebGL renderer could not be loaded, falling back to dom renderer', e);
                disposeWebglRenderer();
                enableCanvasRenderer();
            }
        };

        switch (value) {
            case 'canvas':
                enableCanvasRenderer();
                break;
            case 'webgl':
                enableWebglRenderer();
                break;
            case 'dom':
                disposeWebglRenderer();
                disposeCanvasRenderer();
                console.log('[ttyd] dom renderer loaded');
                break;
            default:
                break;
        }
    }
}
