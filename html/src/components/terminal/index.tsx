import { bind } from 'decko';
import { Component, h } from 'preact';
import { Xterm, XtermOptions, isMobileDevice } from './xterm';

import '@xterm/xterm/css/xterm.css';
import { Modal } from '../modal';
import { Keyboard } from '../keyboard';

interface Props extends XtermOptions {
    id: string;
}

interface State {
    modal: boolean;
    showKeyboard: boolean;
    nativeKeyboardActive: boolean;
}

export class Terminal extends Component<Props, State> {
    private container: HTMLElement;
    private xtermContainer: HTMLElement;
    private xterm: Xterm;
    private unmountCleanups: Array<() => void> = [];

    constructor(props: Props) {
        super(props);
        this.xterm = new Xterm(props, this.showModal);
        this.state = {
            modal: false,
            showKeyboard: false,
            nativeKeyboardActive: false,
        };
    }

    private static readonly ZOOM_LEVELS = [
        { ratio: 0.8, label: '80%' },
        { ratio: 0.9, label: '90%' },
        { ratio: 1.0, label: '100%' },
        { ratio: 1.1, label: '110%' },
        { ratio: 1.2, label: '120%' },
    ];
    private zoomIndex = 2; // 100% default

    async componentDidMount() {
        const tokenPromise = this.xterm.refreshToken();
        this.xterm.open(this.xtermContainer);
        await tokenPromise;
        this.xterm.connect();

        // Single authoritative ResizeObserver on the dedicated flex xterm-host:
        // handles keyboard open/close, layout mode switches, safe-area & viewport changes in one clean resize.
        if (typeof ResizeObserver !== 'undefined' && this.xtermContainer) {
            let lastW = Math.round(this.xtermContainer.clientWidth);
            let lastH = Math.round(this.xtermContainer.clientHeight);
            let resizeRafId: number | null = null;
            const ro = new ResizeObserver(entries => {
                const entry = entries[0];
                if (!entry) return;
                const w = Math.round(entry.contentRect.width);
                const h = Math.round(entry.contentRect.height);
                if (w > 0 && h > 0 && (w !== lastW || h !== lastH)) {
                    lastW = w;
                    lastH = h;
                    if (resizeRafId === null) {
                        resizeRafId = requestAnimationFrame(() => {
                            resizeRafId = null;
                            this.xterm.fit();
                        });
                    }
                }
            });
            ro.observe(this.xtermContainer);
            this.unmountCleanups.push(() => {
                if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
                ro.disconnect();
            });
        }

        const isMobile = isMobileDevice();
        if (isMobile) {
            // Block default WebKit page gesture zoom on iOS
            const preventGesture = (e: Event) => e.preventDefault();
            document.addEventListener('gesturestart', preventGesture, { passive: false });
            document.addEventListener('gesturechange', preventGesture, { passive: false });
            document.addEventListener('gestureend', preventGesture, { passive: false });
            this.unmountCleanups.push(() => {
                document.removeEventListener('gesturestart', preventGesture);
                document.removeEventListener('gesturechange', preventGesture);
                document.removeEventListener('gestureend', preventGesture);
            });

            // Apply inputmode="none" to the helper textarea to block native keyboard
            const textarea = this.container.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
            if (textarea) {
                textarea.setAttribute('inputmode', 'none');
            }

            // Tap-to-focus, Long-press paste, 1-finger tmux/alt-screen swipe scroll, and 2-finger pinch zoom
            let longPressTimer: number | null = null;
            let touchStartX = 0;
            let touchStartY = 0;
            let touchLastY = 0;
            let touchLastX = 0;
            let touchScrollAccumY = 0;
            let touchScrolling = false;
            let touchScrollRafId: number | null = null;
            let touchScrollLastSent = 0;
            let initialPinchDist = 0;

            const TOUCH_SCROLL_STEP_PX = 28;
            const TOUCH_SCROLL_CADENCE_MS = 32;

            const flushTouchScroll = () => {
                touchScrollRafId = null;
                if (Math.abs(touchScrollAccumY) < TOUCH_SCROLL_STEP_PX) return;

                const now = performance.now();
                if (now - touchScrollLastSent < TOUCH_SCROLL_CADENCE_MS) {
                    touchScrollRafId = requestAnimationFrame(flushTouchScroll);
                    return;
                }

                const dir: -1 | 1 = touchScrollAccumY < 0 ? -1 : 1;
                const steps = Math.min(2, Math.floor(Math.abs(touchScrollAccumY) / TOUCH_SCROLL_STEP_PX));
                touchScrollAccumY -= dir * steps * TOUCH_SCROLL_STEP_PX;
                if (Math.abs(touchScrollAccumY) > TOUCH_SCROLL_STEP_PX * 3) {
                    touchScrollAccumY = dir * TOUCH_SCROLL_STEP_PX * 3;
                }
                touchScrollLastSent = now;

                for (let i = 0; i < steps; i++) {
                    this.xterm.sendScrollStep(dir, touchLastX, touchLastY);
                }

                if (Math.abs(touchScrollAccumY) >= TOUCH_SCROLL_STEP_PX) {
                    touchScrollRafId = requestAnimationFrame(flushTouchScroll);
                }
            };

            const resetTouchScroll = () => {
                touchScrolling = false;
                touchScrollAccumY = 0;
                if (touchScrollRafId !== null) {
                    cancelAnimationFrame(touchScrollRafId);
                    touchScrollRafId = null;
                }
            };

            const onTouchStart = (e: TouchEvent) => {
                const target = e.target as HTMLElement;
                if (target?.closest?.('.virtual-keyboard-container, .floating-keyboard-btn, .key-popup')) {
                    return;
                }

                if (e.touches.length === 2) {
                    if (longPressTimer !== null) {
                        clearTimeout(longPressTimer);
                        longPressTimer = null;
                    }
                    resetTouchScroll();
                    initialPinchDist = Math.hypot(
                        e.touches[0].clientX - e.touches[1].clientX,
                        e.touches[0].clientY - e.touches[1].clientY
                    );
                    return;
                }

                if (e.touches.length === 1) {
                    touchStartX = e.touches[0].clientX;
                    touchStartY = e.touches[0].clientY;
                    touchLastX = touchStartX;
                    touchLastY = touchStartY;
                    resetTouchScroll();

                    // Tap to focus helper textarea without auto-showing virtual keyboard (only when virtual keyboard is not open)
                    if (!this.state.showKeyboard && textarea && document.activeElement !== textarea) {
                        textarea.focus();
                    }

                    // Long press paste (only when virtual keyboard is not open)
                    if (!this.state.showKeyboard) {
                        longPressTimer = window.setTimeout(async () => {
                            longPressTimer = null;
                            if (navigator.clipboard && navigator.clipboard.readText) {
                                try {
                                    const text = await navigator.clipboard.readText();
                                    if (text) {
                                        this.xterm.sendData(text);
                                    }
                                } catch (err) {
                                    // Clipboard access permission denied or unavailable
                                }
                            }
                        }, 600);
                    }
                }
            };

            const onTouchMove = (e: TouchEvent) => {
                const target = e.target as HTMLElement;
                if (target?.closest?.('.virtual-keyboard-container, .floating-keyboard-btn, .key-popup')) {
                    return;
                }

                if (e.touches.length === 2 && initialPinchDist > 0) {
                    const currentDist = Math.hypot(
                        e.touches[0].clientX - e.touches[1].clientX,
                        e.touches[0].clientY - e.touches[1].clientY
                    );
                    const ratio = currentDist / initialPinchDist;
                    if (ratio > 1.25 && this.zoomIndex < Terminal.ZOOM_LEVELS.length - 1) {
                        this.zoomIndex++;
                        this.applyZoom();
                        initialPinchDist = currentDist;
                    } else if (ratio < 0.75 && this.zoomIndex > 0) {
                        this.zoomIndex--;
                        this.applyZoom();
                        initialPinchDist = currentDist;
                    }
                    return;
                }

                if (e.touches.length === 1) {
                    const curX = e.touches[0].clientX;
                    const curY = e.touches[0].clientY;
                    const diffX = Math.abs(curX - touchStartX);
                    const diffY = Math.abs(curY - touchStartY);

                    if (longPressTimer !== null && (diffX > 10 || diffY > 10)) {
                        clearTimeout(longPressTimer);
                        longPressTimer = null;
                    }

                    if (!touchScrolling && diffY > 10 && diffY > diffX && this.xterm.isAlternateOrMouseActive()) {
                        touchScrolling = true;
                        touchLastY = curY;
                        touchLastX = curX;
                    }

                    if (touchScrolling) {
                        e.preventDefault();
                        // Natural touch direction: dragging finger down pulls older output down (scroll up / negative delta)
                        const deltaY = touchLastY - curY;
                        touchLastY = curY;
                        touchLastX = curX;

                        if ((touchScrollAccumY > 0 && deltaY < 0) || (touchScrollAccumY < 0 && deltaY > 0)) {
                            touchScrollAccumY = 0;
                        }
                        touchScrollAccumY += deltaY;

                        if (Math.abs(touchScrollAccumY) >= TOUCH_SCROLL_STEP_PX && touchScrollRafId === null) {
                            flushTouchScroll();
                        }
                    }
                }
            };

            const onTouchEnd = () => {
                if (longPressTimer !== null) {
                    clearTimeout(longPressTimer);
                    longPressTimer = null;
                }
                resetTouchScroll();
                initialPinchDist = 0;
            };

            this.container.addEventListener('touchstart', onTouchStart, { passive: true });
            this.container.addEventListener('touchmove', onTouchMove, { passive: false });
            this.container.addEventListener('touchend', onTouchEnd, { passive: true });
            this.container.addEventListener('touchcancel', onTouchEnd, { passive: true });
            this.unmountCleanups.push(() => {
                resetTouchScroll();
                this.container.removeEventListener('touchstart', onTouchStart);
                this.container.removeEventListener('touchmove', onTouchMove);
                this.container.removeEventListener('touchend', onTouchEnd);
                this.container.removeEventListener('touchcancel', onTouchEnd);
            });

            // Sync app height to actual mobile visualViewport (handles dynamic URL bar & native keyboard)
            const syncViewportHeight = () => {
                const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
                if (h > 0) {
                    document.documentElement.style.setProperty('--app-height', `${Math.round(h)}px`);
                }
            };
            syncViewportHeight();

            // Orientation change handling
            const onOrientationChange = () => {
                setTimeout(() => {
                    syncViewportHeight();
                    this.xterm.fit();
                }, 300);
            };

            window.addEventListener('orientationchange', onOrientationChange);
            screen.orientation?.addEventListener('change', onOrientationChange);
            this.unmountCleanups.push(() => {
                window.removeEventListener('orientationchange', onOrientationChange);
                screen.orientation?.removeEventListener('change', onOrientationChange);
            });

            // VisualViewport resize listener for software keyboard & mobile address bar changes
            if (window.visualViewport) {
                const onVisualViewportResize = () => {
                    syncViewportHeight();
                    // ResizeObserver on xtermContainer handles the actual fit once flex layout updates
                };
                window.visualViewport.addEventListener('resize', onVisualViewportResize);
                window.visualViewport.addEventListener('scroll', onVisualViewportResize);
                this.unmountCleanups.push(() => {
                    window.visualViewport?.removeEventListener('resize', onVisualViewportResize);
                    window.visualViewport?.removeEventListener('scroll', onVisualViewportResize);
                });
            }
        }
    }

    @bind
    private applyZoom() {
        const level = Terminal.ZOOM_LEVELS[this.zoomIndex];
        this.xterm.setFontScale(level.ratio, level.label);
    }

    componentWillUnmount() {
        for (const cleanup of this.unmountCleanups) {
            cleanup();
        }
        this.unmountCleanups = [];
        this.xterm.dispose();
    }

    @bind
    openKeyboard() {
        const textarea = this.xtermContainer?.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
        if (textarea) {
            textarea.setAttribute('inputmode', 'none');
            textarea.blur();
        }
        // Flex layout + ResizeObserver on xtermContainer performs one single atomic fit()
        this.setState({ showKeyboard: true });
    }

    render({ id }: Props, { modal, showKeyboard, nativeKeyboardActive }: State) {
        const isMobile = isMobileDevice();
        return (
            <div id={id} ref={c => (this.container = c as HTMLElement)}>
                <div class="xterm-host" ref={c => (this.xtermContainer = c as HTMLElement)} />
                <Modal show={modal}>
                    <label class="file-label">
                        <input onChange={this.sendFile} class="file-input" type="file" multiple />
                        <span class="file-cta">Choose files…</span>
                    </label>
                </Modal>
                {showKeyboard && (
                    <Keyboard
                        nativeKeyboardActive={nativeKeyboardActive}
                        onKeyPress={data => this.xterm.sendData(data)}
                        onToggleNativeKeyboard={this.toggleNativeKeyboard}
                        onClose={() => {
                            const textarea = this.xtermContainer?.querySelector(
                                '.xterm-helper-textarea'
                            ) as HTMLTextAreaElement;
                            if (textarea) {
                                textarea.setAttribute('inputmode', 'none');
                                textarea.blur();
                            }
                            this.setState({ showKeyboard: false, nativeKeyboardActive: false });
                        }}
                    />
                )}
                {isMobile && !showKeyboard && (
                    <button
                        aria-label="Show virtual keyboard"
                        class="floating-keyboard-btn"
                        onClick={this.openKeyboard}
                        onTouchEnd={e => {
                            e.preventDefault();
                            this.openKeyboard();
                        }}
                    >
                        ⌨️
                    </button>
                )}
            </div>
        );
    }

    @bind
    showModal() {
        this.setState({ modal: true });
    }

    @bind
    sendFile(event: Event) {
        this.setState({ modal: false });
        const files = (event.target as HTMLInputElement).files;
        if (files) this.xterm.sendFile(files);
    }

    @bind
    toggleNativeKeyboard() {
        const textarea = this.xtermContainer?.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
        if (textarea) {
            const currentMode = textarea.getAttribute('inputmode');
            if (currentMode === 'none') {
                textarea.setAttribute('inputmode', 'text');
                textarea.focus();
                this.setState({ nativeKeyboardActive: true });
            } else {
                textarea.setAttribute('inputmode', 'none');
                textarea.blur();
                textarea.focus();
                this.setState({ nativeKeyboardActive: false });
            }
        }
    }
}
