// ==UserScript==
// @name         NEUMOOC 智能助手
// @namespace    http://tampermonkey.net/
// @version      1.7.0
// @description  NEUMOOC 智能助手 - 支持单选/多选/判断/填空/程序设计题一键答题，可自定义动作快捷键，可选考试反检测与复制粘贴解锁
// @author       LuBanQAQ
// @license      PolyForm-Noncommercial-1.0.0
// @match        https://*.neumooc.com/*
// @match        https://study.neusoft.edu.cn/*
// @match        https://study.nsu.edu.cn/*
// @match        https://*.nsu.edu.cn/*
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/LuBanQAQ/neumooc-script/main/neumooc-script.user.js
// @updateURL    https://raw.githubusercontent.com/LuBanQAQ/neumooc-script/main/neumooc-script.user.js
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @grant        GM_getResourceText
// @require      https://cdn.jsdelivr.net/npm/sweetalert2@11
// @resource     sweetalert2_css https://cdn.jsdelivr.net/npm/sweetalert2@11/dist/sweetalert2.min.css
// @connect      *
// ==/UserScript==


(function () {
    "use strict";

    // --- 功能开关（持久化，默认关闭） ---
    let antiDetectEnabled = GM_getValue("antiDetectEnabled", false) === true;
    let clipboardUnlockEnabled = GM_getValue("clipboardUnlockEnabled", false) === true;

    /* #region anti-check
     * 考试反检测模块（可选，通过面板开关启用）。
     *  - 伪装 document.hidden / visibilityState / hasFocus，避免切页或失焦被判为离开考试。
     *  - 接管 XMLHttpRequest，拦截监考 recordLog 的 logType=18 上报并伪造成功响应。
     *  - 解除页面复制粘贴限制（独立开关）。
     * 脚本以 document-start 运行，因此这些 hook 能在页面自身逻辑之前安装。
     */

    const ANTI_CHECK_RECORD_LOG_PATH = "/web-api/smartexam/invigilation-center/recordLog";
    const ANTI_CHECK_BLOCKED_LOG_TYPE = "18";
    const ANTI_CHECK_MOCK_BODY = JSON.stringify({ code: 0, msg: "", data: true });
    const ANTI_CHECK_MOCK_STATES = [1, 2, 3, 4];
    const CLIPBOARD_BLOCKED_EVENTS = ["copy", "cut", "paste", "selectstart", "select", "contextmenu", "dragstart", "drag"];

    function parseAntiCheckBody(body) {
        if (body == null) return null;
        if (typeof body === "string") {
            try {
                return JSON.parse(body);
            } catch (error) {
                const matched = body.match(/(?:^|&)logType=([^&]*)/);
                return matched ? { logType: decodeURIComponent(matched[1]) } : null;
            }
        }
        if (typeof body !== "object") return null;
        if (typeof body.forEach === "function") {
            const plain = {};
            try {
                body.forEach((value, name) => {
                    plain[name] = value;
                });
                return plain;
            } catch (error) {
                return null;
            }
        }
        return body;
    }

    function isBlockedExamLog(url, body) {
        if (typeof url !== "string" || !url.includes(ANTI_CHECK_RECORD_LOG_PATH)) return false;
        const payload = parseAntiCheckBody(body);
        if (!payload || typeof payload !== "object") return false;
        return String(payload.logType) === ANTI_CHECK_BLOCKED_LOG_TYPE;
    }

    function installAntiDetectHooks(pageWindow, pageDocument, notify) {
        const report = typeof notify === "function" ? notify : () => {};
        const w = pageWindow || window;
        const d = pageDocument || document;

        try {
            Object.defineProperty(d, "hidden", { get: () => false, configurable: true });
            Object.defineProperty(d, "visibilityState", { get: () => "visible", configurable: true });
        } catch (error) {
            report(`⚠️ 页面可见性伪装失败：${error}`);
        }
        try {
            d.hasFocus = () => true;
        } catch (error) {
            report(`⚠️ hasFocus 伪装失败：${error}`);
        }

        const OriginalXHR = w.XMLHttpRequest;
        if (typeof OriginalXHR !== "function") {
            report("⚠️ 未找到 XMLHttpRequest，监考日志拦截未安装。");
            return null;
        }

        class HookedXHR extends OriginalXHR {
            constructor() {
                super();
                this.__antiCheckUrl = "";
                this.__antiCheckMethod = "";
            }

            open(method, url, ...rest) {
                this.__antiCheckMethod = method;
                this.__antiCheckUrl = url;
                return super.open(method, url, ...rest);
            }

            send(body) {
                if (isBlockedExamLog(this.__antiCheckUrl, body)) {
                    report(`🛡️ 已拦截监考上报 ${this.__antiCheckMethod || "POST"} ${this.__antiCheckUrl}（logType=18）`);
                    this.__antiCheckMockResponse();
                    return undefined;
                }
                return super.send(body);
            }

            __antiCheckMockResponse() {
                const self = this;
                const EventCtor = w.Event || (typeof Event === "undefined" ? null : Event);
                const ProgressCtor = w.ProgressEvent || (typeof ProgressEvent === "undefined" ? null : ProgressEvent);
                let index = 0;

                const defineReadonly = (prop, value) => {
                    try {
                        Object.defineProperty(self, prop, { get: () => value, configurable: true });
                    } catch (error) {}
                };

                const dispatch = (type) => {
                    try {
                        if (EventCtor) self.dispatchEvent(new EventCtor(type));
                    } catch (error) {}
                };

                const nextState = () => {
                    if (index >= ANTI_CHECK_MOCK_STATES.length) return;
                    const readyState = ANTI_CHECK_MOCK_STATES[index++];
                    defineReadonly("readyState", readyState);
                    if (readyState >= 2) {
                        defineReadonly("status", 200);
                        defineReadonly("statusText", "OK");
                        defineReadonly("responseURL", self.__antiCheckUrl);
                    }
                    if (readyState === 4) {
                        defineReadonly("response", ANTI_CHECK_MOCK_BODY);
                        defineReadonly("responseText", ANTI_CHECK_MOCK_BODY);
                    }
                    try {
                        if (typeof self.onreadystatechange === "function") self.onreadystatechange();
                        dispatch("readystatechange");
                        if (readyState === 4) {
                            try {
                                if (ProgressCtor) self.dispatchEvent(new ProgressCtor("load"));
                                if (ProgressCtor) self.dispatchEvent(new ProgressCtor("loadend"));
                            } catch (error) {}
                            if (typeof self.onload === "function") self.onload();
                        }
                    } catch (error) {}
                    if (index < ANTI_CHECK_MOCK_STATES.length) setTimeout(nextState, 0);
                };

                setTimeout(nextState, 0);
            }
        }

        w.XMLHttpRequest = HookedXHR;
        report("🛡️ 考试反检测已启用：页面始终报告为可见且聚焦。");
        return HookedXHR;
    }

    function installClipboardUnlockHooks(pageWindow, pageDocument, notify) {
        const report = typeof notify === "function" ? notify : () => {};
        const w = pageWindow || window;
        const d = pageDocument || document;
        let blockWriteText = false;

        // 1. 在 copy/cut 事件期间屏蔽 clipboard.writeText，防止页面清空剪贴板。
        try {
            const clipboard = w.navigator && w.navigator.clipboard;
            if (clipboard && typeof clipboard.writeText === "function") {
                const originalWriteText = clipboard.writeText.bind(clipboard);
                clipboard.writeText = function (text) {
                    if (blockWriteText) {
                        report(`🛡️ 已拦截 clipboard.writeText("${text}")`);
                        return Promise.resolve();
                    }
                    return originalWriteText(text);
                };
            }
        } catch (error) {}

        // 2. 过滤 copy/cut 上的空监听器和「preventDefault + writeText」恶意监听器。
        const EventTargetProto = w.EventTarget && w.EventTarget.prototype;
        if (EventTargetProto && typeof EventTargetProto.addEventListener === "function") {
            const originalAdd = EventTargetProto.addEventListener;
            const isEmptyHandler = (handler) => {
                try {
                    const compact = Function.prototype.toString.call(handler).replace(/\s/g, "");
                    return compact === "()=>{}" || compact === "function(){}";
                } catch (error) {
                    return false;
                }
            };
            const isHostileHandler = (handler) => {
                try {
                    const src = Function.prototype.toString.call(handler);
                    return src.includes("preventDefault") && src.includes("writeText");
                } catch (error) {
                    return false;
                }
            };
            EventTargetProto.addEventListener = function (type, handler, options) {
                if ((type === "copy" || type === "cut") && typeof handler === "function") {
                    if (isEmptyHandler(handler)) {
                        report(`🛡️ 已过滤空的 ${type} 监听器`);
                        return undefined;
                    }
                    if (isHostileHandler(handler)) {
                        report(`🛡️ 已过滤恶意的 ${type} 监听器`);
                        return undefined;
                    }
                }
                return originalAdd.call(this, type, handler, options);
            };
        }

        // 3. 捕获阶段接管 preventDefault，让浏览器正常写入/读取剪贴板。
        ["copy", "cut"].forEach((type) => {
            d.addEventListener(type, (event) => {
                blockWriteText = true;
                try {
                    event.preventDefault = () => {};
                } catch (error) {}
                setTimeout(() => {
                    blockWriteText = false;
                }, 0);
            }, true);
        });
        d.addEventListener("paste", (event) => {
            try {
                event.preventDefault = () => {};
            } catch (error) {}
        }, true);

        // 4. CSS 解除 user-select 限制。
        try {
            if (d.createElement) {
                const style = d.createElement("style");
                style.textContent = `
                    * {
                        -webkit-user-select: text !important;
                        -moz-user-select: text !important;
                        -ms-user-select: text !important;
                        user-select: text !important;
                        pointer-events: auto !important;
                    }
                `;
                const mount = () => {
                    try {
                        (d.head || d.documentElement).appendChild(style);
                    } catch (error) {}
                };
                if (d.readyState === "loading") {
                    d.addEventListener("DOMContentLoaded", mount, { once: true });
                } else {
                    mount();
                }
            }
        } catch (error) {}

        // 5. 清理元素上通过 on* 属性绑定的复制限制。
        const clearInlineHandlers = (el) => {
            CLIPBOARD_BLOCKED_EVENTS.forEach((type) => {
                try {
                    el["on" + type] = null;
                } catch (error) {}
            });
        };
        try {
            const ObserverCtor = w.MutationObserver;
            const startObserver = () => {
                if (!ObserverCtor || !d.body) return;
                try {
                    const observer = new ObserverCtor((mutations) => {
                        mutations.forEach((mutation) => {
                            mutation.addedNodes.forEach((node) => {
                                if (node.nodeType !== 1) return;
                                clearInlineHandlers(node);
                                if (node.querySelectorAll) node.querySelectorAll("*").forEach(clearInlineHandlers);
                            });
                        });
                    });
                    observer.observe(d.body, { childList: true, subtree: true });
                } catch (error) {}
            };
            if (d.body) {
                startObserver();
            } else {
                d.addEventListener("DOMContentLoaded", startObserver, { once: true });
            }
        } catch (error) {}

        // 6. 吞掉 document/window 上 on* 属性赋值。
        CLIPBOARD_BLOCKED_EVENTS.forEach((type) => {
            [d, w].forEach((target) => {
                try {
                    Object.defineProperty(target, "on" + type, {
                        get: () => null,
                        set: () => {},
                        configurable: true,
                    });
                } catch (error) {}
            });
        });

        report("🛡️ 复制粘贴限制解除已启用。");
        return true;
    }
    /* #endregion anti-check */

    /* #region panel-hotkey
     * 快捷键与启动偏好。
     *  - 面板显示/隐藏：始终可用的 Alt+X（保持原有行为）。
     *  - 动作快捷键：批量答题 / 全自动 / 终止 / 单题，键位由用户录制并持久化。
     *  - 启动偏好：刷新后是否自动显示面板；默认关闭，避免每次刷新都弹出。
     */

    // 每个动作的快捷键默认值。key 为 null 表示默认未绑定。
    const HOTKEY_STORAGE_KEY = "actionHotkeys";
    const START_VISIBLE_STORAGE_KEY = "panelVisibleOnStart";

    const HOTKEY_ACTIONS = [
        { id: "bulk", name: "批量回答全部题目", desc: "一键提取并答完所有题目", def: { key: "W", alt: true, ctrl: false, shift: false } },
        { id: "auto", name: "全自动循环答题", desc: "逐题作答直到最后一题", def: { key: "E", alt: true, ctrl: false, shift: false } },
        { id: "stop", name: "终止当前答题", desc: "停止批量答题或全自动答题", def: { key: "2", alt: true, ctrl: false, shift: false } },
        { id: "single", name: "解答当前单题", desc: "只处理当前这一道题", def: { key: "T", alt: true, ctrl: false, shift: false } },
    ];

    const ACTION_BY_ID = new Map(HOTKEY_ACTIONS.map((a) => [a.id, a]));

    const cloneCombo = (combo) => (combo ? { key: combo.key, alt: !!combo.alt, ctrl: !!combo.ctrl, shift: !!combo.shift } : null);

    function loadActionHotkeys() {
        let stored = {};
        try {
            const raw = GM_getValue(HOTKEY_STORAGE_KEY, "");
            stored = raw ? JSON.parse(raw) : {};
        } catch (error) {
            stored = {};
        }
        const out = {};
        HOTKEY_ACTIONS.forEach((action) => {
            out[action.id] = Object.prototype.hasOwnProperty.call(stored, action.id)
                ? cloneCombo(stored[action.id])
                : cloneCombo(action.def);
        });
        return out;
    }

    function saveActionHotkeys(map) {
        try {
            GM_setValue(HOTKEY_STORAGE_KEY, JSON.stringify(map));
        } catch (error) {}
    }

    // 按键事件 -> { key, alt, ctrl, shift }。修饰键单独按下不算一个完整组合。
    // 数字/字母键统一归一成 event.code 对应的字符（Digit2 -> "2"、KeyQ -> "Q"），
    // 这样 Alt+数字 这类组合不会因为键盘布局或 AltGr 让 event.key 变成别的符号而失效。
    function normalizeEventKey(event) {
        const code = String(event.code || "");
        const digit = /^Digit([0-9])$/.exec(code);
        if (digit) return digit[1];
        const numpad = /^Numpad([0-9])$/.exec(code);
        if (numpad) return numpad[1];
        const letter = /^Key([A-Z])$/.exec(code);
        if (letter) return letter[1];
        const raw = String(event.key || "");
        if (!raw) return "";
        return raw.length === 1 ? raw.toUpperCase() : raw;
    }

    function comboFromEvent(event) {
        if (!event) return null;
        const key = String(event.key || "");
        if (!key) return null;
        if (["Alt", "Control", "Shift", "Meta"].includes(key)) return null;
        return {
            key: normalizeEventKey(event),
            alt: !!event.altKey,
            ctrl: !!event.ctrlKey,
            shift: !!event.shiftKey,
        };
    }

    function comboMatchesEvent(combo, event) {
        if (!combo || !combo.key || !event) return false;
        const eventKey = normalizeEventKey(event);
        if (!eventKey) return false;
        if (combo.key !== eventKey) return false;
        if (!!combo.alt !== !!event.altKey) return false;
        if (!!combo.ctrl !== !!event.ctrlKey) return false;
        if (!!combo.shift !== !!event.shiftKey) return false;
        return true;
    }

    // 组合键显示文本：Alt+Shift+S / Esc / Ctrl+K
    function formatCombo(combo) {
        if (!combo || !combo.key) return "未绑定";
        const parts = [];
        if (combo.ctrl) parts.push("Ctrl");
        if (combo.alt) parts.push("Alt");
        if (combo.shift) parts.push("Shift");
        const keyName = combo.key === "Escape" ? "Esc"
            : combo.key === " " ? "Space"
            : combo.key.length === 1 ? combo.key.toUpperCase()
            : combo.key;
        parts.push(keyName);
        return parts.join("+");
    }

    // 浏览器保留键：这些组合录进来也用不了，直接拒绝并提示。
    function isReservedCombo(combo) {
        if (!combo || !combo.key) return false;
        if (combo.key === "F5" || combo.key === "F11" || combo.key === "F12") return true;
        if (combo.ctrl && !combo.alt && !combo.shift && ["W", "T", "N", "R", "L"].includes(combo.key)) return true;
        return false;
    }

    function findActionByEvent(event, hotkeys) {
        for (const action of HOTKEY_ACTIONS) {
            if (comboMatchesEvent(hotkeys[action.id], event)) return action.id;
        }
        return null;
    }

    function isTogglePanelHotkey(event) {
        if (!event || !event.altKey) return false;
        if (event.ctrlKey || event.metaKey || event.shiftKey) return false;
        if (event.code === "KeyX") return true;
        return typeof event.key === "string" && event.key.toLowerCase() === "x";
    }

    // 输入类元素里按键不应触发全局快捷键，否则会干扰正常打字。
    function isEditableTarget(event) {
        const el = event && event.target;
        if (!el || el.nodeType !== 1) return false;
        const tag = el.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        if (el.isContentEditable) return true;
        // CodeMirror / 富文本编辑器
        return !!el.closest?.('[contenteditable="true"], .cm-editor, .wangEditor-extra-style');
    }

    function createPanelToggle({ panel, floatingBall, onToggle }) {
        if (!panel) return () => false;
        return () => {
            const isVisible = panel.style.display !== "none";
            const nextVisible = !isVisible;
            panel.style.display = nextVisible ? "" : "none";
            if (floatingBall) floatingBall.style.display = "none";
            if (typeof onToggle === "function") onToggle(nextVisible);
            return nextVisible;
        };
    }
    /* #endregion panel-hotkey */

    // 面板尚未创建时先缓存提示，创建后统一输出到运行日志。
    const antiCheckQueue = [];
    let antiCheckNotify = (message) => {
        antiCheckQueue.push(message);
    };

    function getPageWindow() {
        try {
            return typeof unsafeWindow !== "undefined" && unsafeWindow ? unsafeWindow : window;
        } catch (error) {
            return window;
        }
    }

    let antiDetectInstalled = false;
    let clipboardUnlockInstalled = false;

    function installAntiDetect() {
        if (antiDetectInstalled) return true;
        try {
            const hooked = installAntiDetectHooks(getPageWindow(), document, (message) => antiCheckNotify(message));
            if (!hooked) return false;
            antiDetectInstalled = true;
            return true;
        } catch (error) {
            antiCheckNotify(`❌ 考试反检测安装失败：${error}`);
            return false;
        }
    }

    function installClipboardUnlock() {
        if (clipboardUnlockInstalled) return true;
        try {
            installClipboardUnlockHooks(getPageWindow(), document, (message) => antiCheckNotify(message));
            clipboardUnlockInstalled = true;
            return true;
        } catch (error) {
            antiCheckNotify(`❌ 复制粘贴解锁安装失败：${error}`);
            return false;
        }
    }

    if (antiDetectEnabled) antiDetectEnabled = installAntiDetect();
    if (clipboardUnlockEnabled) clipboardUnlockEnabled = installClipboardUnlock();

    // anti-check 需要尽早安装，因此脚本以 document-start 启动；
    // 面板等 DOM 依赖代码等 body 就绪后再初始化。
    if (document.body) {
        startAssistant();
    } else {
        document.addEventListener("DOMContentLoaded", startAssistant, { once: true });
    }

    function startAssistant() {
    installStudyProgressProbe();

    // --- 配置区 ---
    const selectors = {
        questionBox: ".item-box",
        questionText: ".qusetion-info > .info-item > .value",
        optionLabel: ".choices > label.el-radio, .choices > label.el-checkbox",
        optionText:
            ".el-radio__label .choices-html, .el-checkbox__label .choices-html",
        prevButton: ".left-bottom button:first-of-type",
        nextButton: ".left-bottom button:last-of-type",
        submitButton: ".infoCellRight .el-button--primary",
        examContainer: ".respondPaperContainer",
        answerCardNumbers: ".right-box .q-num-box",
        activeAnswerCardNumber: ".right-box .q-num-box.is-q-active",
        blankInput: "input:not([type]):not([readonly]):not([disabled]), input[type='text']:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled])",
        blankEditor: '[data-slate-editor][contenteditable="true"]',
        // --- 程序设计题（CodeMirror 6） ---
        // 代码真实数据源是隐藏的 el-input，CodeMirror 只是渲染层；必须写 input 才能同步 Vue。
        codeHiddenInput: ".info-box .el-input.el-input--default[style*='display: none'] input.el-input__inner",
        codeMirrorContent: ".code-mirror-container .cm-content",
        codeMirrorEditor: ".code-mirror-container .cm-editor",
        // 控制台：输入区是 textarea，输出区是只读展示，二者不在同一节点。
        consoleBox: ".console-box",
        consoleInput: ".console-box .info-cont textarea.el-textarea__inner",
        consoleSubmit: ".console-box .submit-btn",
        consoleOutputRadio: ".console-box .radio-btn label.el-radio-button",
        langLabel: ".info-item .label",
    };

    // --- AI 配置 ---
    let aiConfig = {
        apiKey: GM_getValue("apiKey", ""),
        apiEndpoint: GM_getValue(
            "apiEndpoint",
            "https://api.openai.com/v1/chat/completions"
        ),
        model: GM_getValue("model", "gpt-3.5-turbo"),
    };

    const defaultBulkPrompt = `你是一个严谨的考试答题助手。下面提供一组题目的结构化 JSON 数据，请基于题目内容和选项推理正确答案，并严格遵循以下要求：
题目 JSON 中包含 selectionType 字段（single/multiple/judge/blank），请结合该字段决定答案格式。
1. 仅返回 JSON 对象，键为题目序号（index 字段），值为正确选项的大写字母或填空题答案文本。
2. 当 selectionType 为 single 时，值写单个字母，例如 "A"。
3. 当 selectionType 为 multiple 时，值写数组或用逗号分隔的多个大写字母，例如 ["A","C"] 或 "A,C"。
4. 当 selectionType 为 judge 时，使用 A 表示"正确"、B 表示"错误"。
5. 当 selectionType 为 blank 时，值写字符串答案。如有多个空，写数组，例如 ["北京","上海"]。
6. 不要添加解释、Markdown、自然语言描述。

题目数据：
{{questions}}`;
    let bulkPromptTemplate = GM_getValue("bulkPromptTemplate", defaultBulkPrompt);

    let isAutoAnswering = false;
    let autoGeneration = 0;
    let isBulkJsonAnswering = false;
    let bulkTaskPending = false;
    let singleTaskPending = false;

    // --- GUI 样式 ---
    GM_addStyle(`
        #control-panel { position: fixed; top: 128px; right: 20px; width: 348px; background: #f7f8fb; border: 1px solid rgba(37, 99, 235, 0.14); border-radius: 8px; box-shadow: 0 18px 42px rgba(15,23,42,0.16), 0 2px 8px rgba(15,23,42,0.08); z-index: 100000; font-family: Arial, "Microsoft YaHei", sans-serif; color: #162033; overflow: hidden; }
        #control-panel-header { padding: 11px 12px; cursor: move; background: #ffffff; color: #162033; border-bottom: 1px solid #e7ebf2; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
        #control-panel-title { display: flex; align-items: center; gap: 8px; font-weight: 800; font-size: 14px; letter-spacing: 0; }
        #control-panel-title::before { content: ""; width: 8px; height: 18px; border-radius: 4px; background: #2563eb; display: inline-block; }
        #control-panel-version { padding: 2px 6px; border-radius: 999px; background: #eef2ff; color: #4f46e5; font-weight: 700; font-size: 11px; }
        #control-panel-body { padding: 10px; display: block; max-height: 74vh; overflow-y: auto; scrollbar-width: thin; }
        #control-panel-body.minimized { display: none; }
        #control-panel button { display: flex; width: 100%; min-height: 36px; align-items: center; justify-content: flex-start; padding: 8px 10px; border: 1px solid #dfe5ee; border-radius: 6px; background: #fff; color: #1f2937; cursor: pointer; text-align: left; font-size: 13px; line-height: 1.25; box-sizing: border-box; box-shadow: 0 1px 0 rgba(15,23,42,0.03); transition: background-color 0.15s, border-color 0.15s, box-shadow 0.15s, transform 0.08s; }
        #control-panel button:hover { background-color: #f8fbff; border-color: #b7c7e6; box-shadow: 0 2px 8px rgba(37,99,235,0.08); }
        #control-panel button:active { transform: translateY(1px); }
        #control-panel button:disabled { cursor: not-allowed; opacity: 0.65; transform: none; }
        #control-panel .btn-primary { background: #2563eb; color: white; border-color: #2563eb; box-shadow: 0 6px 14px rgba(37,99,235,0.18); }
        #control-panel .btn-primary:hover { background-color: #1d4ed8; border-color: #1d4ed8; box-shadow: 0 8px 18px rgba(37,99,235,0.24); }
        #control-panel .btn-danger { background-color: #dc3545; color: white; border-color: #dc3545; }
        #control-panel .btn-danger:hover { background-color: #bd2635; border-color: #bd2635; }
        #control-panel .btn-info { background-color: #0f766e; color: white; border-color: #0f766e; box-shadow: 0 6px 14px rgba(15,118,110,0.14); }
        #control-panel .btn-info:hover { background-color: #0b645d; border-color: #0b645d; }
        #control-panel label { display: block; margin: 8px 0 5px; color: #64748b; font-size: 12px; font-weight: 700; }
        #control-panel input[type="text"] { width: 100%; padding: 8px 9px; border: 1px solid #dfe5ee; border-radius: 6px; box-sizing: border-box; background: #fbfdff; color: #172033; outline: none; }
        #control-panel textarea { width: 100%; padding: 8px 9px; border: 1px solid #dfe5ee; border-radius: 6px; box-sizing: border-box; background: #fbfdff; color: #172033; font-family: inherit; font-size: 12px; resize: vertical; min-height: 96px; outline: none; }
        #control-panel input[type="text"]:focus, #control-panel textarea:focus { border-color: #93b4ee; box-shadow: 0 0 0 3px rgba(37,99,235,0.10); background: #fff; }
        #log-area { padding: 8px 9px; height: 132px; overflow-y: auto; background: #fbfdff; border: 1px solid #dfe5ee; border-radius: 6px; color: #334155; font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-wrap: break-word; }
        #log-area div { padding: 3px 0; border-bottom: 1px solid #edf1f7; }
        #log-area div:last-child { border-bottom: 0; }
        #minimize-btn { cursor: pointer; font-weight: bold; font-size: 18px; line-height: 1; padding: 2px 8px; border-radius: 6px; color: #64748b; background-color: #f1f5f9; transition: background-color 0.2s, color 0.2s; }
        #minimize-btn:hover { background-color: #e2e8f0; color: #1e293b; }
        .panel-section { margin-bottom: 9px; padding: 10px; background: rgba(255,255,255,0.86); border: 1px solid #e6ebf2; border-radius: 8px; }
        .panel-section:last-child { margin-bottom: 0; }
        .panel-section-title { margin-bottom: 8px; color: #475569; font-weight: 800; font-size: 12px; letter-spacing: 0.02em; }
        .panel-section-title::after { content: ""; display: block; width: 22px; height: 2px; margin-top: 5px; border-radius: 2px; background: #94a3b8; }
        .panel-actions { display: grid; gap: 7px; }
        .panel-actions.two-cols { grid-template-columns: 1fr 1fr; }
        .collapsible-header { cursor: pointer; display: flex; align-items: center; justify-content: space-between; margin-bottom: 0; padding: 10px; background: rgba(255,255,255,0.86); border: 1px solid #e6ebf2; border-radius: 8px; color: #475569; font-weight: 800; font-size: 12px; letter-spacing: 0.02em; }
        .collapsible-header::after { content: "展开"; color: #64748b; font-weight: 700; font-size: 11px; }
        .collapsible-header:has(+ .collapsible-content.visible)::after { content: "收起"; }
        .collapsible-content { display: none; margin: -1px 0 9px; padding: 0 10px 10px; background: rgba(255,255,255,0.86); border: 1px solid #e6ebf2; border-top: 0; border-radius: 0 0 8px 8px; }
        .collapsible-content.visible { display: block; }
        .switch-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 9px 0; border-bottom: 1px solid #eef2f7; }
        .switch-row:last-of-type { border-bottom: 0; padding-bottom: 4px; }
        .switch-copy { flex: 1; min-width: 0; }
        .switch-name { color: #334155; font-weight: 800; font-size: 12px; }
        .switch-desc { margin-top: 3px; color: #7c8798; font-size: 11px; line-height: 1.5; }
        #control-panel .switch-btn { width: auto; min-width: 66px; min-height: 28px; flex: none; justify-content: center; padding: 4px 10px; border-radius: 999px; border-color: #e2e8f0; background: #f1f5f9; color: #64748b; font-size: 12px; font-weight: 700; }
        #control-panel .switch-btn.is-on { background: #ecfdf5; border-color: #a7f3d0; color: #047857; box-shadow: 0 2px 8px rgba(4,120,87,0.12); }
        #control-panel .switch-btn.is-on:hover { background: #d1fae5; border-color: #6ee7b7; }
        .switch-hint { margin-top: 8px; color: #94a3b8; font-size: 11px; line-height: 1.5; }
        .panel-hotkey-hint { margin-top: 7px; text-align: right; color: #94a3b8; font-size: 11px; }
        .panel-hotkey-hint kbd { display: inline-block; padding: 1px 5px; border: 1px solid #dfe5ee; border-bottom-width: 2px; border-radius: 4px; background: #fff; color: #64748b; font-family: inherit; font-size: 10px; font-weight: 700; }

        /* 快捷键设置区 */
        .hotkey-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0; border-bottom: 1px solid #eef2f7; }
        .hotkey-row:last-of-type { border-bottom: 0; }
        .hotkey-copy { flex: 1; min-width: 0; }
        .hotkey-name { color: #334155; font-weight: 800; font-size: 12px; }
        .hotkey-desc { margin-top: 2px; color: #94a3b8; font-size: 11px; line-height: 1.4; }
        #control-panel .hotkey-btn { width: auto; min-width: 96px; min-height: 28px; flex: none; justify-content: center; padding: 4px 9px; border-radius: 6px; border: 1px solid #dfe5ee; background: #fbfdff; color: #475569; font-size: 11px; font-weight: 700; font-family: Consolas, "Courier New", monospace; }
        #control-panel .hotkey-btn:hover { background: #eef4ff; border-color: #b7c7e6; }
        #control-panel .hotkey-btn.is-recording { background: #fff7ed; border-color: #fdba74; color: #c2410c; animation: hotkey-pulse 1s ease-in-out infinite; }
        #control-panel .hotkey-btn.is-unbound { color: #b0b8c4; font-style: italic; font-family: inherit; }
        @keyframes hotkey-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(251,146,60,0.35); } 50% { box-shadow: 0 0 0 4px rgba(251,146,60,0.12); } }
        .hotkey-tip { margin-top: 8px; color: #94a3b8; font-size: 11px; line-height: 1.5; }

    /* 悬浮球样式 */
    #floating-ball { position: fixed; width: 48px; height: 48px; border-radius: 50%; background-color: #2563eb; color: #fff; display: none; align-items: center; justify-content: center; box-shadow: 0 8px 18px rgba(37,99,235,0.24); z-index: 100001; cursor: move; user-select: none; }
    #floating-ball span { pointer-events: none; font-size: 18px; }
    `);

    // --- 创建 GUI ---
    const panel = document.createElement("div");
    panel.id = "control-panel";
    panel.innerHTML = `
        <div id="control-panel-header">
            <span id="control-panel-title">🎓 智能助手 <span id="control-panel-version">v1.7.0</span></span>
            <span id="minimize-btn">-</span>
        </div>
        <div id="control-panel-body">
            <div class="panel-section">
                <div class="panel-section-title">核心操作</div>
                <div class="panel-actions">
                    <button id="ai-single-solve-btn">🤖 AI 解答当前题目</button>
                    <button id="answer-all-btn" class="btn-info">🧠 一键提取并答完所有题目</button>
                    <button id="full-auto-btn" class="btn-primary">⚡️ 开始全自动 AI 答题</button>
                </div>
            </div>

            <div class="panel-section">
                <div class="panel-section-title">学习资料</div>
                <div class="panel-actions">
                    <button id="direct-finish-video-btn" class="btn-primary">⚡ 学习资料直传完成</button>
                    <button id="finish-video-btn">🎬 完成当前视频</button>
                </div>

            </div>

            <div class="collapsible-header">🛡️ 反检测 / 解锁</div>
            <div class="collapsible-content">
                <div class="switch-row">
                    <div class="switch-copy">
                        <div class="switch-name">考试反检测</div>
                        <div class="switch-desc">始终报告页面可见且窗口聚焦，并拦截监考 recordLog 的 logType=18 上报。</div>
                    </div>
                    <button id="toggle-anti-detect" class="switch-btn" aria-pressed="false">未启用</button>
                </div>
                <div class="switch-row">
                    <div class="switch-copy">
                        <div class="switch-name">解除复制粘贴限制</div>
                        <div class="switch-desc">允许自由选择、复制、粘贴，清理页面对剪贴板事件的拦截。</div>
                    </div>
                    <button id="toggle-clipboard-unlock" class="switch-btn" aria-pressed="false">未启用</button>
                </div>
                <div class="switch-hint">启用后立即生效；关闭后需刷新页面才能完全恢复页面原有行为。</div>
            </div>

            <div class="collapsible-header">🛠️ 辅助工具</div>
            <div class="collapsible-content">
                <div class="panel-actions">
                    <button id="copy-question-btn" class="btn-info">📋 复制当前题目和选项</button>
                    <div class="panel-actions two-cols">
                        <button id="test-prev-btn">◀️ 上一题</button>
                        <button id="test-next-btn">▶️ 下一题</button>
                    </div>
                </div>
            </div>

            <div class="collapsible-header">⌨️ 快捷键</div>
            <div class="collapsible-content">
                <div class="switch-row">
                    <div class="switch-copy">
                        <div class="switch-name">刷新后自动显示面板</div>
                        <div class="switch-desc">关闭时刷新页面不会弹出面板，按 Alt+X 或点悬浮球可随时呼出。</div>
                    </div>
                    <button id="toggle-panel-on-start" class="switch-btn is-on" aria-pressed="true">自动显示</button>
                </div>
                <div id="hotkey-list"></div>
                <div class="panel-actions">
                    <button id="reset-hotkeys-btn">↺ 恢复默认快捷键</button>
                </div>
                <div class="hotkey-tip">点右侧键位后直接按下想要的组合键即可录制（Esc 取消）。在输入框、代码区打字时不会触发这些快捷键。</div>
            </div>

            <div class="collapsible-header">⚙️ AI 配置</div>
            <div class="collapsible-content">
                <label>API Key</label>
                <input type="text" id="api-key-input" placeholder="输入你的 API Key">
                <label>API Endpoint</label>
                <input type="text" id="api-endpoint-input">
                <label>Model</label>
                <input type="text" id="model-input">
                <div class="panel-actions">
                    <button id="save-config-btn">保存配置</button>
                </div>
                <label>批量答题提示词（包含 {{questions}} 占位符）</label>
                <textarea id="bulk-prompt-input" placeholder="自定义批量问答提示词，使用 {{questions}} 插入题目 JSON"></textarea>
                <div class="panel-actions">
                    <button id="save-bulk-prompt-btn">保存提示词</button>
                </div>
            </div>

            <div class="panel-section">
                <div class="panel-section-title">运行日志</div>
                <div id="log-area">等待操作...</div>
                <div class="panel-hotkey-hint">⌨️ <kbd>Alt</kbd> + <kbd>X</kbd> 显示 / 隐藏面板</div>
            </div>
        </div>
    `;
    document.body.appendChild(panel);

    // 创建悬浮球
    const floatingBall = document.createElement('div');
    floatingBall.id = 'floating-ball';
    floatingBall.innerHTML = '<span>❏</span>';
    document.body.appendChild(floatingBall);
    document.getElementById("api-key-input").value = GM_getValue("apiKey", "");
    document.getElementById("api-endpoint-input").value = GM_getValue(
        "apiEndpoint",
        "https://api.openai.com/v1/chat/completions"
    );
    document.getElementById("model-input").value = GM_getValue(
        "model",
        "gpt-3.5-turbo"
    );
    document.getElementById("bulk-prompt-input").value = bulkPromptTemplate;

    const log = (message) => {
        const logArea = document.getElementById("log-area");
        if (logArea) {
            const entry = document.createElement("div");
            entry.textContent = new Date().toLocaleTimeString() + ": " + message;
            logArea.appendChild(entry);
            logArea.scrollTop = logArea.scrollHeight;
        }
    };

    // --- 启动偏好：刷新后是否自动显示面板（默认不显示） ---
    let panelVisibleOnStart = GM_getValue(START_VISIBLE_STORAGE_KEY, true) !== false;
    if (!panelVisibleOnStart) {
        // 面板创建后立刻收起，悬浮球也不显示，保证页面干净；按 Alt+X 可随时呼出。
        panel.style.display = "none";
        floatingBall.style.display = "none";
    }

    const syncStartVisibleSwitch = () => {
        const btn = document.getElementById("toggle-panel-on-start");
        if (!btn) return;
        btn.textContent = panelVisibleOnStart ? "自动显示" : "不显示";
        btn.classList.toggle("is-on", panelVisibleOnStart);
        btn.setAttribute("aria-pressed", panelVisibleOnStart ? "true" : "false");
    };
    document.getElementById("toggle-panel-on-start")?.addEventListener("click", () => {
        panelVisibleOnStart = !panelVisibleOnStart;
        GM_setValue(START_VISIBLE_STORAGE_KEY, panelVisibleOnStart);
        syncStartVisibleSwitch();
        log(panelVisibleOnStart ? "✅ 已设置：刷新页面后自动显示面板。" : "✅ 已设置：刷新页面后不显示面板，按 Alt+X 呼出。");
    });
    syncStartVisibleSwitch();

    // --- 动作快捷键：面板渲染 + 录制 ---
    let actionHotkeys = loadActionHotkeys();
    // 正在录制的动作 id；录制期间拦截全局按键分发。
    let recordingActionId = null;

    const renderHotkeyRow = (action) => {
        const combo = actionHotkeys[action.id];
        const isRecording = recordingActionId === action.id;
        const label = isRecording ? "请按组合键…" : formatCombo(combo);
        const unbound = !combo || !combo.key;
        return `
            <div class="hotkey-row">
                <div class="hotkey-copy">
                    <div class="hotkey-name">${action.name}</div>
                    <div class="hotkey-desc">${action.desc}</div>
                </div>
                <button class="hotkey-btn${isRecording ? " is-recording" : ""}${unbound && !isRecording ? " is-unbound" : ""}"
                        data-hotkey-action="${action.id}" title="点击后按下组合键">${label}</button>
            </div>`;
    };

    const renderHotkeyList = () => {
        const list = document.getElementById("hotkey-list");
        if (!list) return;
        list.innerHTML = HOTKEY_ACTIONS.map(renderHotkeyRow).join("");
        list.querySelectorAll("[data-hotkey-action]").forEach((btn) => {
            btn.addEventListener("click", (event) => {
                event.stopPropagation();
                const id = btn.dataset.hotkeyAction;
                recordingActionId = recordingActionId === id ? null : id;
                renderHotkeyList();
                if (recordingActionId) log(`⌨️ 正在录制「${ACTION_BY_ID.get(id).name}」快捷键，请按下组合键，Esc 取消。`);
            });
        });
    };
    renderHotkeyList();

    // 录制状态下的按键处理。返回 true 表示已消费该事件。
    const handleRecordingKey = (event) => {
        if (!recordingActionId) return false;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
            const name = ACTION_BY_ID.get(recordingActionId)?.name || "";
            recordingActionId = null;
            renderHotkeyList();
            log(`⌨️ 已取消录制「${name}」。`);
            return true;
        }
        const combo = comboFromEvent(event);
        // 只按下修饰键时继续等待，不结束录制。
        if (!combo) return true;
        if (isReservedCombo(combo)) {
            log(`⚠️ ${formatCombo(combo)} 是浏览器保留键，请换一个组合。`);
            return true;
        }
        const id = recordingActionId;
        const action = ACTION_BY_ID.get(id);
        // 同一个键位不能同时绑两个动作，先解绑旧的。
        Object.keys(actionHotkeys).forEach((otherId) => {
            if (otherId !== id && comboMatchesEvent(actionHotkeys[otherId], event)) {
                actionHotkeys[otherId] = null;
                log(`ℹ️ 「${ACTION_BY_ID.get(otherId).name}」原快捷键 ${formatCombo(combo)} 已被占用，已解除绑定。`);
            }
        });
        actionHotkeys[id] = combo;
        saveActionHotkeys(actionHotkeys);
        recordingActionId = null;
        renderHotkeyList();
        log(`✅ 「${action?.name || id}」快捷键已设为 ${formatCombo(combo)}。`);
        return true;
    };

    document.getElementById("reset-hotkeys-btn")?.addEventListener("click", () => {
        actionHotkeys = {};
        HOTKEY_ACTIONS.forEach((a) => { actionHotkeys[a.id] = cloneCombo(a.def); });
        saveActionHotkeys(actionHotkeys);
        recordingActionId = null;
        renderHotkeyList();
        log("↺ 快捷键已恢复默认。");
    });

    // 清除单个动作绑定（录制时按 Backspace 或 Delete）。
    const clearRecordingBinding = () => {
        if (!recordingActionId) return false;
        const id = recordingActionId;
        const action = ACTION_BY_ID.get(id);
        actionHotkeys[id] = null;
        saveActionHotkeys(actionHotkeys);
        recordingActionId = null;
        renderHotkeyList();
        log(`✅ 已解除「${action?.name || id}」的快捷键绑定。`);
        return true;
    };


    // 不让助手按钮的鼠标按下动作提前关闭正在编辑的答案框。
    for (const id of ["ai-single-solve-btn", "answer-all-btn", "full-auto-btn"]) {
        document.getElementById(id)?.addEventListener("mousedown", event => {
            if (event.button === 0) { event.preventDefault(); event.stopPropagation(); }
        });
        document.getElementById(id)?.addEventListener("mouseup", event => event.stopPropagation());
    }

    // --- GUI 事件绑定 ---
    document.querySelectorAll(".collapsible-header").forEach((header) => {
        header.addEventListener("click", () =>
            header.nextElementSibling.classList.toggle("visible")
        );
    });

    // --- 反检测 / 解锁开关 ---
    const syncAntiCheckSwitch = (buttonId, enabled) => {
        const button = document.getElementById(buttonId);
        if (!button) return;
        button.textContent = enabled ? "已启用" : "未启用";
        button.classList.toggle("is-on", enabled);
        button.setAttribute("aria-pressed", enabled ? "true" : "false");
    };

    const bindAntiCheckSwitch = (options) => {
        const button = document.getElementById(options.buttonId);
        if (!button) return;
        button.addEventListener("click", () => {
            const next = !options.isEnabled();
            const applied = next ? options.install() : false;
            options.setEnabled(applied);
            GM_setValue(options.storageKey, applied);
            syncAntiCheckSwitch(options.buttonId, applied);
            if (applied) {
                log(`✅ ${options.name}已启用。`);
            } else if (next) {
                log(`❌ ${options.name}启用失败，已保持关闭。`);
            } else {
                log(`⏹️ ${options.name}已关闭，刷新页面后完全生效。`);
            }
        });
        syncAntiCheckSwitch(options.buttonId, options.isEnabled());
    };

    bindAntiCheckSwitch({
        buttonId: "toggle-anti-detect",
        storageKey: "antiDetectEnabled",
        name: "考试反检测",
        isEnabled: () => antiDetectEnabled,
        setEnabled: (value) => {
            antiDetectEnabled = value;
        },
        install: () => installAntiDetect(),
    });
    bindAntiCheckSwitch({
        buttonId: "toggle-clipboard-unlock",
        storageKey: "clipboardUnlockEnabled",
        name: "解除复制粘贴限制",
        isEnabled: () => clipboardUnlockEnabled,
        setEnabled: (value) => {
            clipboardUnlockEnabled = value;
        },
        install: () => installClipboardUnlock(),
    });

    antiCheckNotify = (message) => log(message);
    antiCheckQueue.splice(0).forEach((message) => log(message));

    // --- 快捷键：Alt+X 显示 / 隐藏面板 + 动作快捷键分发 ---
    const PANEL_HOTKEY_LABEL = "Alt+X";
    const togglePanelByHotkey = createPanelToggle({
        panel,
        floatingBall,
        onToggle: (visible) =>
            log(
                visible
                    ? `⌨️ ${PANEL_HOTKEY_LABEL} 面板已显示。`
                    : `⌨️ ${PANEL_HOTKEY_LABEL} 面板已隐藏，再按一次恢复。`
            ),
    });
    document.addEventListener(
        "keydown",
        (event) => {
            // 1. 录制中：优先消费按键（Esc 取消、Delete/Backspace 解绑）。
            if (recordingActionId) {
                if (event.key === "Backspace" || event.key === "Delete") {
                    event.preventDefault();
                    event.stopPropagation();
                    clearRecordingBinding();
                    return;
                }
                handleRecordingKey(event);
                return;
            }

            // 2. 输入类场景不触发全局快捷键，避免影响正常打字与写代码。
            if (isEditableTarget(event)) return;

            // 3. Alt+X 显示 / 隐藏面板，始终可用。
            if (isTogglePanelHotkey(event)) {
                event.preventDefault();
                event.stopPropagation();
                togglePanelByHotkey();
                return;
            }

            // 4. 用户自定义的动作快捷键。
            const actionId = findActionByEvent(event, actionHotkeys);
            if (!actionId) return;
            event.preventDefault();
            event.stopPropagation();
            runHotkeyAction(actionId);
        },
        true
    );

    document.getElementById("save-config-btn").addEventListener("click", () => {
        aiConfig.apiKey = document.getElementById("api-key-input").value.trim();
        aiConfig.apiEndpoint = document
            .getElementById("api-endpoint-input")
            .value.trim();
        aiConfig.model = document.getElementById("model-input").value.trim();
        GM_setValue("apiKey", aiConfig.apiKey);
        GM_setValue("apiEndpoint", aiConfig.apiEndpoint);
        GM_setValue("model", aiConfig.model);
        log("✅ AI配置已保存。");
    });

    document
        .getElementById("save-bulk-prompt-btn")
        .addEventListener("click", () => {
            bulkPromptTemplate = document
                .getElementById("bulk-prompt-input")
                .value.trim();
            if (!bulkPromptTemplate) {
                bulkPromptTemplate = defaultBulkPrompt;
                document.getElementById("bulk-prompt-input").value = bulkPromptTemplate;
            }
            GM_setValue("bulkPromptTemplate", bulkPromptTemplate);
            log("✅ 批量提示词已保存。");
        });

    let isDragging = false,
        dragStartTime = 0,
        hasMoved = false,
        offsetX,
        offsetY;
    const panelHeader = document.getElementById("control-panel-header");
    panelHeader.addEventListener("mousedown", (e) => {
        isDragging = true;
        hasMoved = false;
        dragStartTime = Date.now();
        offsetX = e.clientX - panel.offsetLeft;
        offsetY = e.clientY - panel.offsetTop;
        document.body.style.userSelect = "none";
    });
    document.addEventListener("mousemove", (e) => {
        if (isDragging) {
            // 记录拖动状态，用于防止松手时触发点击事件
            hasMoved = true;
            // 使用 requestAnimationFrame 减少页面抖动
            requestAnimationFrame(() => {
                panel.style.left = `${e.clientX - offsetX}px`;
                panel.style.top = `${e.clientY - offsetY}px`;
            });
        }
    });
    document.addEventListener("mouseup", (e) => {
        // 检查是否真的进行了拖动且不是简单点击
        const wasDragging = isDragging && hasMoved;
        // 检查拖动时间，过滤掉快速点击
        const dragTime = Date.now() - dragStartTime;

        isDragging = false;
        document.body.style.userSelect = "auto";

        // 防止拖动结束时误触发最小化按钮的点击事件
        if (wasDragging && e.target.id === "minimize-btn") {
            e.preventDefault();
            e.stopPropagation();
        }
    });
    // 为最小化按钮添加单独的点击处理
    document.getElementById("minimize-btn").addEventListener("click", (e) => {
            // 点击最小化 => 隐藏面板，显示悬浮球
            const rect = panel.getBoundingClientRect();
            panel.style.display = 'none';

            // 将悬浮球放在当前面板的位置附近，确保在可视区域内
            const ballTop = Math.max(10, Math.min(rect.top, window.innerHeight - 58));
            const ballLeft = Math.max(10, Math.min(rect.left, window.innerWidth - 58));

            floatingBall.style.top = `${ballTop}px`;
            floatingBall.style.left = `${ballLeft}px`;
            floatingBall.style.right = 'auto';
            floatingBall.style.display = 'flex';
        });

        // 悬浮球拖拽 & 点击恢复
        let ballDragging = false, ballStartX = 0, ballStartY = 0, ballOffsetX = 0, ballOffsetY = 0, ballMoved = false, ballDownTime = 0;
        floatingBall.addEventListener('mousedown', (e) => {
            ballDragging = true;
            ballMoved = false;
            ballDownTime = Date.now();
            const rect = floatingBall.getBoundingClientRect();
            ballOffsetX = e.clientX - rect.left;
            ballOffsetY = e.clientY - rect.top;
            document.body.style.userSelect = 'none';
        });
        document.addEventListener('mousemove', (e) => {
            if (!ballDragging) return;
            ballMoved = true;
            requestAnimationFrame(() => {
                let x = e.clientX - ballOffsetX;
                let y = e.clientY - ballOffsetY;
                // 边界限制，避免抖动
                const maxX = window.innerWidth - floatingBall.offsetWidth - 4;
                const maxY = window.innerHeight - floatingBall.offsetHeight - 4;
                x = Math.min(Math.max(4, x), maxX);
                y = Math.min(Math.max(4, y), maxY);
                floatingBall.style.left = `${x}px`;
                floatingBall.style.top = `${y}px`;
                floatingBall.style.right = 'auto';
            });
        });
        document.addEventListener('mouseup', (e) => {
            if (!ballDragging) return;
            const wasDrag = ballDragging && ballMoved;
            ballDragging = false;
            document.body.style.userSelect = 'auto';
            // 如果是拖拽，不触发打开
            if (wasDrag) {
                e.preventDefault();
                e.stopPropagation();
            } else {
                // 视为点击：恢复面板
                const rect = floatingBall.getBoundingClientRect();
                floatingBall.style.display = 'none';
                panel.style.display = 'block';

                // 将面板移动到悬浮球位置附近，确保面板完全在可视区域内
                const panelWidth = 320; // 面板宽度
                const panelHeight = Math.min(panel.offsetHeight || 400, window.innerHeight * 0.8); // 面板高度，最大不超过屏幕80%

                // 计算面板位置，确保不超出屏幕边界
                let panelLeft = rect.left;
                let panelTop = rect.top;

                // 右边界检查
                if (panelLeft + panelWidth > window.innerWidth - 20) {
                    panelLeft = window.innerWidth - panelWidth - 20;
                }
                // 左边界检查
                if (panelLeft < 20) {
                    panelLeft = 20;
                }
                // 下边界检查
                if (panelTop + panelHeight > window.innerHeight - 20) {
                    panelTop = window.innerHeight - panelHeight - 20;
                }
                // 上边界检查
                if (panelTop < 20) {
                    panelTop = 20;
                }

                panel.style.left = `${panelLeft}px`;
                panel.style.top = `${panelTop}px`;
                panel.style.right = 'auto'; // 确保不使用right定位
            }
        });


    // =================================================================
    // 核心修改部分：修正 clickButton 函数
    // =================================================================
    const clickButton = (selector, logMsg, errorMsg) => {
        const button = document.querySelector(selector);
        // 增加检查：按钮必须存在、未被禁用，并且样式上是可见的
        if (
            button &&
            !button.disabled &&
            window.getComputedStyle(button).display !== "none"
        ) {
            button.click();
            log(logMsg);
            return true;
        }
        log(errorMsg);
        return false;
    };

    document
        .getElementById("test-prev-btn")
        .addEventListener("click", () =>
            clickButton(
                selectors.prevButton,
                "点击了“上一题”。",
                "未找到“上一题”按钮。"
            )
        );
    document
        .getElementById("test-next-btn")
        .addEventListener("click", () =>
            clickButton(
                selectors.nextButton,
                "点击了“下一题”。",
                "未找到“下一题”按钮。"
            )
        );

    document.getElementById("copy-question-btn").addEventListener("click", () => {
        const questionBox = getCurrentQuestionBox();
        if (!questionBox) {
            log("❌ 未找到题目。");
            return;
        }
        const questionTitleElement = questionBox.querySelector(
            selectors.questionText
        );
        if (!questionTitleElement) {
            log("❌ 未找到题目正文。");
            return;
        }
        const questionText = questionTitleElement.innerText.trim();
        const options = Array.from(
            questionBox.querySelectorAll(selectors.optionLabel)
        );
        let formattedString = `【题目】\n${questionText}\n\n【选项】\n`;
        options.forEach((opt, i) => {
            const letter = String.fromCharCode(65 + i);
            const text = opt.querySelector(selectors.optionText)?.innerText.trim();
            formattedString += `${letter}. ${text}\n`;
        });
        navigator.clipboard.writeText(formattedString).then(
            () => log("✅ 当前题目已复制到剪贴板！"),
            (err) => log("❌ 复制失败: " + err)
        );
    });

    // --- 完成当前视频 ---
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const safeParseJson = (text) => {
    const raw = String(text ?? "");
    if (!raw.trim()) {
        throw new Error("响应为空，无法解析 JSON");
    }
    try {
        return JSON.parse(raw);
    } catch (err) {
        throw new Error(
            "响应不是合法 JSON。\n原始响应前 500 字符：\n" + raw.slice(0, 500)
        );
    }
};

const extractMessageContentFromResponse = (res) => {
    console.log("[AI] HTTP状态码:", res.status);
    console.log("[AI] 原始响应:", res.responseText);

    if (res.status < 200 || res.status >= 300) {
        throw new Error(
            `接口状态异常: ${res.status}\n响应前 500 字符:\n${String(res.responseText || "").slice(0, 500)}`
        );
    }

    const data = safeParseJson(res.responseText);

    if (data?.error) {
        throw new Error(
            "接口返回错误: " +
                (data.error.message || JSON.stringify(data.error))
        );
    }

    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
        throw new Error(
            "响应 JSON 结构异常，未找到 choices[0].message.content。\n响应前 500 字符:\n" +
                String(res.responseText || "").slice(0, 500)
        );
    }

    return content;
};

    function installStudyProgressProbe() {
        const source = `(() => {
            if (window.__neumoocStudyProgressProbeInstalled) return;
            window.__neumoocStudyProgressProbeInstalled = true;
            const key = "__neumooc_study_progress_requests__";
            const idsFrom = (text) => Array.from(String(text || "").matchAll(/\\d{12,}/g)).map((m) => m[0]);
            const save = (item) => {
                try {
                    const url = String(item.url || "");
                    const body = typeof item.body === "string" ? item.body : "";
                    const haystack = (url + "\\n" + body).toLowerCase();
                    if (!/(learn|study|course|resource|video|progress|record|play|finish|complete|duration|time)/.test(haystack)) return;
                    if (!/(neumooc|neusoft|neuedu|studentlearncourse|courseStudy)/i.test(url + location.href)) return;
                    item.ts = Date.now();
                    item.pageUrl = location.href;
                    item.pageIds = idsFrom(location.href);
                    const list = JSON.parse(localStorage.getItem(key) || "[]");
                    const identity = [item.type, item.method, item.url, item.body].join("\\n");
                    const next = list.filter((old) => [old.type, old.method, old.url, old.body].join("\\n") !== identity);
                    next.unshift(item);
                    localStorage.setItem(key, JSON.stringify(next.slice(0, 120)));
                } catch (err) {}
            };
            const normalizeBody = (body) => {
                if (body == null) return "";
                if (typeof body === "string") return body;
                if (body instanceof URLSearchParams) return body.toString();
                if (body instanceof FormData) {
                    const params = new URLSearchParams();
                    body.forEach((value, name) => {
                        if (typeof value === "string") params.append(name, value);
                    });
                    return params.toString();
                }
                try { return JSON.stringify(body); } catch (err) { return ""; }
            };
            const normalizeHeaders = (headers) => {
                const out = {};
                try {
                    if (!headers) return out;
                    new Headers(headers).forEach((value, name) => {
                        out[name] = value;
                    });
                } catch (err) {}
                return out;
            };
            const originalFetch = window.fetch;
            if (typeof originalFetch === "function") {
                window.fetch = function(input, init) {
                    try {
                        const url = typeof input === "string" ? input : input && input.url;
                        const method = (init && init.method) || (input && input.method) || "GET";
                        const body = init && "body" in init ? normalizeBody(init.body) : "";
                        const headers = normalizeHeaders((init && init.headers) || (input && input.headers));
                        const item = { type: "fetch", url, method, body, headers };
                        const result = originalFetch.apply(this, arguments);
                        result.then((res) => {
                            try {
                                item.status = res.status;
                                res.clone().text().then((text) => {
                                    item.responseText = String(text || "").slice(0, 5000);
                                    save(item);
                                }).catch(() => save(item));
                            } catch (err) {
                                save(item);
                            }
                        }).catch(() => save(item));
                        return result;
                    } catch (err) {}
                    return originalFetch.apply(this, arguments);
                };
            }
            const originalOpen = XMLHttpRequest.prototype.open;
            const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
            const originalSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function(method, url) {
                this.__neumoocProbe = { type: "xhr", method, url, headers: {} };
                return originalOpen.apply(this, arguments);
            };
            XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
                try {
                    if (this.__neumoocProbe) this.__neumoocProbe.headers[String(name).toLowerCase()] = String(value);
                } catch (err) {}
                return originalSetRequestHeader.apply(this, arguments);
            };
            XMLHttpRequest.prototype.send = function(body) {
                try {
                    const item = this.__neumoocProbe || {};
                    item.body = normalizeBody(body);
                    this.addEventListener("loadend", () => {
                        try {
                            item.status = this.status;
                            item.responseText = String(this.responseText || "").slice(0, 5000);
                        } catch (err) {}
                        save(item);
                    }, { once: true });
                } catch (err) {}
                return originalSend.apply(this, arguments);
            };
            const originalBeacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
            if (originalBeacon) {
                navigator.sendBeacon = function(url, data) {
                    try { save({ type: "beacon", method: "POST", url, body: normalizeBody(data) }); } catch (err) {}
                    return originalBeacon(url, data);
                };
            }
        })();`;
        try {
            const script = document.createElement("script");
            script.textContent = source;
            (document.documentElement || document.head || document.body).appendChild(script);
            script.remove();
        } catch (err) {}
        try {
            const run = new Function(source);
            run();
        } catch (err) {}
    }

    const progressCaptureKey = "__neumooc_study_progress_requests__";
    const completionFieldPattern = /(progress|process|percent|rate|current|position|play|watch|study|learn|view|duration|time|finish|complete|end|status)/i;

    function getPageIds(url = location.href) {
        return Array.from(String(url || "").matchAll(/\d{12,}/g)).map((m) => m[0]);
    }

    function rebaseCapturedText(text, sourceIds, targetIds) {
        let next = String(text || "");
        sourceIds.forEach((id, index) => {
            if (targetIds[index] && targetIds[index] !== id) {
                next = next.split(id).join(targetIds[index]);
            }
        });
        return next;
    }

    function completionValueForKey(key, oldValue, duration) {
        const name = String(key || "").toLowerCase();
        if (/(isfinish|isfinished|finished|complete|completed|iscomplete|iscompleted|endflag|finishflag)/.test(name)) {
            if (typeof oldValue === "boolean") return true;
            if (typeof oldValue === "string") return "1";
            return 1;
        }
        if (/(status|state)/.test(name)) {
            if (typeof oldValue === "string") return /finish|complete|done|1/i.test(oldValue) ? oldValue : "completed";
            return oldValue === 0 ? 1 : oldValue;
        }
        if (/(progress|process|percent)/.test(name)) return 100;
        if (/(rate)/.test(name)) return 1;
        if (/(duration|totaltime|videotime|alltime)/.test(name)) return duration;
        if (/(current|position|play|watch|study|learn|view|time|end)/.test(name)) return duration;
        return oldValue;
    }

    function markJsonCompleted(value, duration) {
        if (Array.isArray(value)) {
            return value.map((item) => markJsonCompleted(item, duration));
        }
        if (value && typeof value === "object") {
            const out = {};
            Object.entries(value).forEach(([key, child]) => {
                out[key] = completionFieldPattern.test(key)
                    ? completionValueForKey(key, child, duration)
                    : markJsonCompleted(child, duration);
            });
            return out;
        }
        return value;
    }

    function completeUrlEncodedBody(body, duration) {
        const params = new URLSearchParams(body);
        let changed = false;
        Array.from(params.keys()).forEach((key) => {
            if (completionFieldPattern.test(key)) {
                params.set(key, String(completionValueForKey(key, params.get(key), duration)));
                changed = true;
            }
        });
        return changed ? params.toString() : body;
    }

    function completeRequestBody(body, duration) {
        const raw = String(body || "");
        if (!raw) return raw;
        try {
            const json = JSON.parse(raw);
            return JSON.stringify(markJsonCompleted(json, duration));
        } catch (err) {}
        if (raw.includes("=")) return completeUrlEncodedBody(raw, duration);
        return raw;
    }

    function completeRequestUrl(url, duration) {
        try {
            const next = new URL(url, location.href);
            let changed = false;
            next.searchParams.forEach((value, key) => {
                if (completionFieldPattern.test(key)) {
                    next.searchParams.set(key, String(completionValueForKey(key, value, duration)));
                    changed = true;
                }
            });
            return changed ? next.toString() : String(url);
        } catch (err) {
            return String(url || "");
        }
    }

    function buildReplayHeaders(item, body) {
        const headers = {};
        Object.entries(item.headers || {}).forEach(([name, value]) => {
            const lower = String(name).toLowerCase();
            if (!/^(accept-encoding|connection|content-length|cookie|host|origin|referer|user-agent)$/i.test(lower)) {
                headers[lower] = value;
            }
        });
        if (body && !headers["content-type"]) {
            headers["content-type"] = body.trim().startsWith("{")
                ? "application/json;charset=UTF-8"
                : "application/x-www-form-urlencoded;charset=UTF-8";
        }
        return Object.keys(headers).length ? headers : undefined;
    }

    function getCapturedProgressRequests() {
        try {
            const list = JSON.parse(localStorage.getItem(progressCaptureKey) || "[]");
            return Array.isArray(list) ? list : [];
        } catch (err) {
            return [];
        }
    }

    function isReadOnlyCourseEndpoint(item) {
        const url = String(item.url || "").toLowerCase();
        const method = String(item.method || "GET").toUpperCase();
        if (method === "GET") return true;
        if (/(\/list(resource|tree)?\b|listresource|listtree|get-folder-route|\/stats\b|\/test\/stats\b|\/page\b|\/query\b|\/detail\b)/i.test(url)) {
            return true;
        }
        return false;
    }

    function requestLooksMutable(item) {
        const method = String(item.method || "GET").toUpperCase();
        const text = `${item.url || ""}\n${item.body || ""}`.toLowerCase();
        if (!/^(POST|PUT|PATCH)$/i.test(method)) return false;
        if (isReadOnlyCourseEndpoint(item)) return false;
        return /(save|update|submit|record|progress|process|finish|complete|duration|play|watch|study|learn|current|position|heartbeat|point|time)/.test(text);
    }

    function makeCompletionReplay(item, targetIds, duration) {
        const sourceIds = Array.isArray(item.pageIds) ? item.pageIds : getPageIds(item.pageUrl);
        const rawUrl = rebaseCapturedText(item.url, sourceIds, targetIds);
        const rawBody = rebaseCapturedText(item.body, sourceIds, targetIds);
        const method = String(item.method || (rawBody ? "POST" : "GET")).toUpperCase();
        const url = completeRequestUrl(rawUrl, duration);
        const body = method === "GET" ? undefined : completeRequestBody(rawBody, duration);
        const changed = url !== rawUrl || body !== rawBody;
        return { method, url, body, changed };
    }

    function scoreProgressRequest(item) {
        const text = `${item.url || ""}\n${item.body || ""}`.toLowerCase();
        let score = 0;
        if (!requestLooksMutable(item)) return -100;
        if (/progress|process|percent/.test(text)) score += 5;
        if (/finish|complete|completed|ended|status/.test(text)) score += 4;
        if (/duration|current|play|watch|study|learn|time/.test(text)) score += 3;
        if (/video|resource|course|lesson|chapter/.test(text)) score += 2;
        if (/api|gateway|service/.test(text)) score += 1;
        return score;
    }

    function extractCourseStudyIds(url = location.href) {
        const match = String(url || "").match(/studentLearnCourse\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)/);
        if (!match) return null;
        return {
            teachCourseId: match[1],
            teachArrangementId: match[3],
            currentClassId: match[4],
        };
    }

    async function neumoocPost(path, data) {
        const headers = await buildStudyApiHeaders(path);
        const res = await fetch(`/web-api${path}`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify(data),
        });
        const text = await res.text();
        let json;
        try {
            json = JSON.parse(text);
        } catch (err) {
            throw new Error(`${path} 返回非 JSON: ${text.slice(0, 200)}`);
        }
        if (!res.ok || json.code !== 0) {
            throw new Error(`${path} 失败: HTTP ${res.status}, ${json.msg || text.slice(0, 200)}`);
        }
        return json.data;
    }

    function readStorageValue(key) {
        try {
            return localStorage.getItem(key) || sessionStorage.getItem(key) || "";
        } catch (err) {
            return "";
        }
    }

    function findStorageToken() {
        const extractToken = (value) => {
            const raw = String(value || "").trim();
            if (!raw) return "";
            if (/^Bearer\s+\S+/i.test(raw)) return raw;
            if (/^[a-f0-9]{24,}|[A-Za-z0-9._-]{24,}$/.test(raw)) return raw;
            try {
                const json = JSON.parse(raw);
                const stack = [json];
                while (stack.length) {
                    const item = stack.shift();
                    if (!item || typeof item !== "object") continue;
                    for (const [key, child] of Object.entries(item)) {
                        if (/token|authorization|access/i.test(key) && typeof child === "string" && child.length > 12) {
                            return child;
                        }
                        if (child && typeof child === "object") stack.push(child);
                    }
                }
            } catch (err) {}
            const match = raw.match(/(?:Bearer\s+)?([A-Za-z0-9._-]{24,})/);
            return match ? match[0] : "";
        };
        const preferredKeys = [
            "Authorization",
            "authorization",
            "accessToken",
            "access_token",
            "token",
            "Token",
            "satoken",
            "sa-token",
            "Admin-Token",
        ];
        for (const key of preferredKeys) {
            const value = extractToken(readStorageValue(key));
            if (value) return value;
        }

        try {
            const stores = [localStorage, sessionStorage];
            for (const store of stores) {
                for (let i = 0; i < store.length; i += 1) {
                    const key = store.key(i);
                    const raw = store.getItem(key);
                    if (!/token|authorization|auth|user|store|pinia/i.test(key || "") && !/token|authorization/i.test(raw || "")) continue;
                    const value = extractToken(raw);
                    if (value) return value;
                }
            }
        } catch (err) {}
        return "";
    }

    function normalizeBearerToken(value) {
        const token = String(value || "").trim().replace(/^"|"$/g, "");
        if (!token) return "";
        return /^bearer\s+/i.test(token) ? token : `Bearer ${token}`;
    }

    function findCapturedStudyHeaders(path) {
        const target = String(path || "").toLowerCase();
        const captures = getCapturedProgressRequests();
        return captures.find((item) => {
            const url = String(item.url || "").toLowerCase();
            return url.includes("/web-api/teachmanager/") && (!target || url.includes(target));
        })?.headers || captures.find((item) => {
            const url = String(item.url || "").toLowerCase();
            return url.includes("/web-api/teachmanager/");
        })?.headers || {};
    }

    function findTenantId(capturedHeaders) {
        const captured = capturedHeaders["tenant-id"] || capturedHeaders["tenantid"];
        if (captured) return captured;
        const stored = readStorageValue("tenant-id") || readStorageValue("tenantId") || readStorageValue("tenant_id");
        if (stored) return stored.replace(/^"|"$/g, "");
        const match = document.documentElement.innerHTML.match(/tenantId["':\s]+(\d{10,})/i);
        return match ? match[1] : "";
    }

    function findCurrentUserId() {
        const fromCapturedUrl = getCapturedProgressRequests()
            .map((item) => String(item.url || ""))
            .map((url) => {
                try {
                    const parsed = new URL(url, location.href);
                    return parsed.searchParams.get("userId") || parsed.pathname.match(/resourcesLearning\/index\/[^/]+\/[^/]+\/[^/]+\/(\d{12,})/)?.[1] || "";
                } catch (err) {
                    return "";
                }
            })
            .find(Boolean);
        if (fromCapturedUrl) return fromCapturedUrl;

        const inspectValue = (value) => {
            const raw = String(value || "");
            if (!raw) return "";
            try {
                const json = JSON.parse(raw);
                const stack = [json];
                while (stack.length) {
                    const item = stack.shift();
                    if (!item || typeof item !== "object") continue;
                    if (typeof item.id === "string" && /^\d{12,}$/.test(item.id)) return item.id;
                    if (typeof item.userId === "string" && /^\d{12,}$/.test(item.userId)) return item.userId;
                    for (const child of Object.values(item)) {
                        if (child && typeof child === "object") stack.push(child);
                    }
                }
            } catch (err) {}
            return raw.match(/"?(?:id|userId)"?\s*[:=]\s*"?(\d{12,})"?/)?.[1] || "";
        };

        try {
            for (const store of [localStorage, sessionStorage]) {
                for (let i = 0; i < store.length; i += 1) {
                    const key = store.key(i);
                    const raw = store.getItem(key);
                    if (!/user|pinia|store|info|profile/i.test(key || "") && !/"userId"|"id"/.test(raw || "")) continue;
                    const found = inspectValue(raw);
                    if (found) return found;
                }
            }
        } catch (err) {}

        return document.documentElement.innerHTML.match(/userId["':\s]+(\d{12,})/i)?.[1] || "";
    }

    function uuidForIdCode() {
        const webCrypto = globalThis.crypto;
        if (webCrypto?.randomUUID) return webCrypto.randomUUID();
        return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
            (Number(c) ^ (webCrypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)
        );
    }

    async function aesCbcZeroPaddingBase64(text) {
        const webCrypto = globalThis.crypto;
        if (!webCrypto?.subtle) return "";
        const encoder = new TextEncoder();
        const keyBytes = encoder.encode("neuedu_nse_12345");
        const input = encoder.encode(text);
        const blockSize = 16;
        const paddedLength = Math.ceil(input.length / blockSize) * blockSize || blockSize;
        const padded = new Uint8Array(paddedLength);
        padded.set(input);
        const key = await webCrypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
        const encrypted = await webCrypto.subtle.encrypt({ name: "AES-CBC", iv: keyBytes }, key, padded);
        let binary = "";
        new Uint8Array(encrypted).forEach((byte) => {
            binary += String.fromCharCode(byte);
        });
        return btoa(binary);
    }

    async function buildIdCode(path, capturedHeaders) {
        const userId = findCurrentUserId();
        if (!userId) return capturedHeaders["id-code"] || capturedHeaders["Id-Code"] || "";
        try {
            return await aesCbcZeroPaddingBase64(`${userId}_${uuidForIdCode()}_${path}`);
        } catch (err) {
            return capturedHeaders["id-code"] || capturedHeaders["Id-Code"] || "";
        }
    }

    async function buildStudyApiHeaders(path) {
        const capturedHeaders = findCapturedStudyHeaders(path);
        const headers = {
            "content-type": "application/json",
            "accept": "application/json, text/plain, */*",
        };
        const authorization = capturedHeaders.authorization || capturedHeaders.Authorization || findStorageToken();
        const tenantId = findTenantId(capturedHeaders);
        const idCode = await buildIdCode(path, capturedHeaders);

        if (authorization) headers.Authorization = normalizeBearerToken(authorization);
        if (tenantId) headers["tenant-id"] = tenantId;
        if (idCode) headers["Id-Code"] = idCode;
        return headers;
    }

    function isCompletableStudyResource(item) {
        const ext = String(item.resExt || "").toLowerCase();
        const name = String(item.name || "").toLowerCase();
        const resType = Number(item.resType);
        if ([1, 2, 3, 4, 5, 7].includes(resType)) return true;
        return /\.(mp4|m3u8|mp3|wav|ppt|pptx|pdf|doc|docx|md|png|jpe?g)$/i.test(ext || name);
    }

    function isDocumentLikeResource(item, info) {
        const resType = Number(info?.resType ?? item.resType);
        const ext = String(info?.resExt || item.resExt || item.name || "").toLowerCase();
        return [3, 4, 5, 7].includes(resType) || /\.(ppt|pptx|pdf|doc|docx|md|png|jpe?g)$/i.test(ext);
    }

    function isArchiveResource(item) {
        const ext = String(item.resExt || item.name || "").toLowerCase();
        return /\.(zip|rar|7z|tar|gz|bz2|xz)$/i.test(ext);
    }

    function findResourceItemByName(name) {
        const items = document.querySelectorAll('.resItem');
        for (const el of items) {
            const nameSpan = el.querySelector('.file-name__span');
            if (nameSpan && nameSpan.textContent.trim() === name) return el;
        }
        return null;
    }

    function clickVueButton(btn) {
        if (!btn || btn.disabled) return false;
        ['mousedown', 'mouseup', 'click'].forEach(function (t) {
            btn.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true }));
        });
        return true;
    }

    function findDownloadButtonInItem(resItem) {
        if (!resItem) return null;
        const btns = resItem.querySelectorAll('button.el-button');
        for (const btn of btns) {
            if ((btn.textContent || '').trim() === '下载') return btn;
        }
        return null;
    }

    async function handleArchiveResource(ids, item) {
        log('📦 压缩包：' + item.name);
        var resItem = findResourceItemByName(item.name);
        if (resItem) {
            var btn = findDownloadButtonInItem(resItem);
            if (btn) {
                log('🖱️ 触发下载：' + item.name);
                clickVueButton(btn);
                await wait(800);
                log('✅ ' + item.name + '：已触发下载。');
                return;
            }
            log('⚠️ ' + item.name + '：未找到下载按钮（可能已完成）。');
            return;
        }
        log('⚠️ ' + item.name + '：页面中未找到该资源项，请手动点击下载。');
    }

    async function listStudyResourcesByApi(ids, parentId = 0, out = []) {
        const data = await neumoocPost("/teachmanager/teach-course-res-stu/listResource", {
            teachCourseId: ids.teachCourseId,
            currentClassId: ids.currentClassId,
            name: "",
            resType: "",
            studyStatus: "",
            sortType: 1,
            isAssess: "",
            parentId,
        });
        const resList = Array.isArray(data?.resList) ? data.resList : [];
        const folderList = Array.isArray(data?.folderList) ? data.folderList : [];
        out.push(...resList);
        for (const folder of folderList) {
            if (folder?.id != null && String(folder.id) !== String(parentId)) {
                await listStudyResourcesByApi(ids, folder.id, out);
            }
        }
        return out;
    }

    function flattenDirectoryResources(nodes, out = []) {
        if (!Array.isArray(nodes)) return out;
        nodes.forEach((node) => {
            if (!node) return;
            if (node.dirType === "file" || node.resType != null) out.push(node);
            if (Array.isArray(node.children)) flattenDirectoryResources(node.children, out);
        });
        return out;
    }

    async function listDirectoryResourcesByApi(ids) {
        const data = await neumoocPost("/teachmanager/teach-course-directory-stu/listTree", {
            currentClassId: ids.currentClassId,
            teachCourseId: ids.teachCourseId,
            sourceType: "",
            isAssess: "",
            isReview: "",
        });
        return flattenDirectoryResources(data?.treeList || []);
    }

    async function listAllStudyResourcesByApi(ids) {
        const byId = new Map();
        const add = (item) => {
            if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
        };

        try {
            (await listStudyResourcesByApi(ids)).forEach(add);
        } catch (err) {
            log("⚠️ 学习资料列表读取失败，继续读取课程目录: " + (err && err.message ? err.message : err));
        }

        try {
            (await listDirectoryResourcesByApi(ids)).forEach(add);
        } catch (err) {
            log("⚠️ 课程目录读取失败: " + (err && err.message ? err.message : err));
        }

        return Array.from(byId.values());
    }

    async function completeStudyResourceByApi(ids, item) {
        const payload = {
            teachCourseId: ids.teachCourseId,
            currentClassId: ids.currentClassId,
            resId: item.id,
        };
        await neumoocPost("/teachmanager/teach-course-res-stu-record/validateStuResInfo", payload);
        const info = await neumoocPost("/teachmanager/teach-course-res-stu-record/getRecordInfo", payload)
            .catch(() => item);
        const resType = Number(info?.resType ?? item.resType);

        if (resType === 1 || resType === 2) {
            await neumoocPost("/teachmanager/teach-course-res-stu-record/startStudy", payload).catch(() => {});
            const watchProgress = Math.max(Number(info?.playProgress) || 0, 99999);
            await neumoocPost("/teachmanager/teach-course-res-stu-record/studyForAudioOrVideo", {
                ...payload,
                playStatus: 1,
                watchProgress: 0,
            }).catch(() => {});
            await neumoocPost("/teachmanager/teach-course-res-stu-record/studyForAudioOrVideo", {
                ...payload,
                playStatus: 2,
                watchProgress,
            }).catch(() => {});
            await neumoocPost("/teachmanager/teach-course-res-stu-record/studyForAudioOrVideo", {
                ...payload,
                playStatus: 3,
                watchProgress,
            });
            return;
        }

        if (isArchiveResource(item)) {
            await handleArchiveResource(ids, item);
            return;
        }

        if (isDocumentLikeResource(item, info)) {
            await neumoocPost("/teachmanager/teach-course-res-stu-record/startStudy", payload).catch(() => {});
            await neumoocPost("/teachmanager/teach-course-res-stu-record/startStudyForDocPicMd", payload).catch(() => {});
            await wait(700);
            await neumoocPost("/teachmanager/teach-course-res-stu-record/endStudyForDocPicMd", payload);
            await wait(500);
            let after = await neumoocPost("/teachmanager/teach-course-res-stu-record/getRecordInfo", payload).catch(() => null);
            if (Number(after?.studyStatus) !== 2) {
                await neumoocPost("/teachmanager/teach-course-res-stu-record/endStudyForDocPicMd", payload);
                await wait(500);
                after = await neumoocPost("/teachmanager/teach-course-res-stu-record/getRecordInfo", payload).catch(() => after);
            }
            if (Number(after?.studyStatus) !== 2) {
                throw new Error(`文档接口已调用，但状态仍为 ${after?.studyStatus ?? "未知"}`);
            }
        }
    }

    async function directCompleteStudyResourcesByApi() {
        const ids = extractCourseStudyIds();
        if (!ids) return false;

        log("⏳ 正在通过学习资料接口读取资源列表...");
        const resources = (await listAllStudyResourcesByApi(ids))
            .filter((item) => item?.id && isCompletableStudyResource(item));
        const pending = resources.filter((item) => Number(item.studyStatus) !== 2);
        if (!resources.length) {
            log("⚠️ 当前课程没有找到可直传的视频/PPT/文档资源。");
            return true;
        }
        if (!pending.length) {
            log(`✅ 找到 ${resources.length} 个学习资料，状态均已完成。`);
            return true;
        }

        log(`⏳ 找到 ${pending.length}/${resources.length} 个未完成学习资料，开始直传完成...`);
        let okCount = 0;
        for (const item of pending) {
            try {
                await completeStudyResourceByApi(ids, item);
                okCount += 1;
                log(`✅ 已直传：${item.name || item.id}`);
            } catch (err) {
                log(`⚠️ 直传失败：${item.name || item.id} - ${err && err.message ? err.message : err}`);
            }
            await wait(350);
        }
        log(`✅ 学习资料直传完成：成功 ${okCount}/${pending.length} 个。请刷新页面确认完成状态。`);
        return true;
    }

    async function directCompleteCurrentVideo() {
        try {
            if (await directCompleteStudyResourcesByApi()) return;

            const targetIds = getPageIds();
            const video = document.querySelector("#dPlayerVideoMain") || document.querySelector("video");
            const duration = Number.isFinite(video?.duration) && video.duration > 1 ? Math.ceil(video.duration) : 99999;
            const captures = getCapturedProgressRequests()
                .map((item) => ({ ...item, score: scoreProgressRequest(item) }))
                .filter((item) => item.score >= 4)
                .map((item) => ({ ...item, replay: makeCompletionReplay(item, targetIds, duration) }))
                .filter((item) => item.replay.changed)
                .sort((a, b) => b.score - a.score)
                .slice(0, 5);
            if (!captures.length) {
                const total = getCapturedProgressRequests().length;
                log(`⚠️ 没有可直传的完成上报接口。已捕获 ${total} 个请求，但都是列表/查询或没有可改的进度字段。`);
                log("建议：先打开一次该平台任意视频并等待出现播放进度，再回到目标页点直传按钮。");
                return;
            }
            log(`⏳ 正在尝试直传完成状态，候选接口 ${captures.length} 个...`);

            let okCount = 0;
            for (const item of captures) {
                const { method, url, body } = item.replay;

                try {
                    const res = await fetch(url, {
                        method,
                        credentials: "include",
                        headers: buildReplayHeaders(item, body),
                        body,
                    });
                    log(`${res.ok ? "✅" : "⚠️"} ${method} ${new URL(url, location.href).pathname} -> ${res.status}`);
                    if (res.ok) okCount += 1;
                    await wait(250);
                } catch (err) {
                    log("⚠️ 直传接口失败: " + (err && err.message ? err.message : err));
                }
            }

            if (okCount > 0) {
                log("✅ 已尝试直传完成状态，请刷新课程列表确认是否变为已完成。");
            } else {
                log("❌ 没有接口返回成功，可能需要先打开一次该课程视频以捕获精确上报接口。");
            }
        } catch (err) {
            log("❌ 直传完成失败: " + (err && err.toString ? err.toString() : err));
        }
    }

    const waitForMetadata = (video, timeout = 5000) => {
        return new Promise((resolve, reject) => {
            if (!video) return reject("未找到视频元素");
            if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 1) return resolve();
            const onLoaded = () => {
                cleanup();
                resolve();
            };
            const onTimeout = setTimeout(() => {
                cleanup();
                reject("等待视频元数据超时");
            }, timeout);
            const cleanup = () => {
                clearTimeout(onTimeout);
                video.removeEventListener('loadedmetadata', onLoaded);
            };
            video.addEventListener('loadedmetadata', onLoaded, { once: true });
        });
    };

    async function finishCurrentVideo() {
        try {
            // 优先按页面结构查找
            const video = document.querySelector('#dPlayerVideoMain') || document.querySelector('video');
            if (!video) {
                log('❌ 未找到视频元素。');
                return;
            }
            log('⏳ 正在尝试完成当前视频...');
            await waitForMetadata(video).catch(() => {});

            // 若仍无有效时长，尝试触发一次播放以加载元数据（静音以避免打扰）
            if (!(Number.isFinite(video.duration) && video.duration > 1)) {
                try {
                    video.muted = true;
                    await video.play().catch(() => {});
                    await waitForMetadata(video).catch(() => {});
                } catch {}
            }

            if (!(Number.isFinite(video.duration) && video.duration > 1)) {
                log('⚠️ 无法读取视频时长，可能为受限的流媒体。尝试强制触发结束事件。');
            }

            // 尝试将进度跳到末尾附近
            const target = Number.isFinite(video.duration) && video.duration > 1 ? Math.max(0, video.duration - 0.2) : video.currentTime + 1;
            try {
                video.currentTime = target;
            } catch {}

            // 触发一组与进度相关的事件，便于平台上报
            const fire = (type) => {
                try { video.dispatchEvent(new Event(type)); } catch {}
            };
            fire('seeking');
            fire('timeupdate');
            fire('seeked');

            // 部分平台依赖播放状态才会上报，短暂播放后立即结束
            try {
                await video.play().catch(() => {});
                await wait(120);
            } catch {}

            // 主动触发结束
            try {
                video.pause();
            } catch {}
            fire('timeupdate');
            fire('ended');

            // 再补一次 UI 层按钮的兼容（若存在"重新播放"按钮，说明已到末尾）
            const replayBtn = Array.from(document.querySelectorAll('.d-loading span'))
                .find((el) => /重新播放/.test(el.textContent || ''));
            if (replayBtn) {
                log('✅ 已到达视频末尾。');
            } else {
                log('✅ 已触发完成当前视频。');
            }
        } catch (err) {
            log('❌ 完成视频失败：' + (err && err.toString ? err.toString() : err));
        }
    }

    document.getElementById('finish-video-btn').addEventListener('click', finishCurrentVideo);
    document.getElementById('direct-finish-video-btn').addEventListener('click', directCompleteCurrentVideo);

    // --- AI 相关核心功能 ---
    const getAiAnswer = (questionBox) => {
        return new Promise((resolve, reject) => {
            aiConfig.apiKey = GM_getValue("apiKey", "");
            if (!aiConfig.apiKey) {
                log("❌ 错误：请先配置API Key。");
                return reject("API Key not set");
            }
            const questionTitleElement = questionBox.querySelector(
                selectors.questionText
            );
            if (!questionTitleElement) return reject("无法解析题目正文。");
            const questionText = questionTitleElement.innerText.trim();
            const typeText = questionBox
                .querySelector(".question-type .el-tag__content")
                ?.innerText?.trim();
            const selectionType = detectQuestionType(questionBox, typeText);

            /* ---- 填空题 ---- */
            if (selectionType === "blank") {
                const blankInputs = getBlankSlots(questionBox);
                if (!blankInputs.length) return reject("未找到可见填空控件，请等待编辑器加载完成。");
                // 图片题干检测：DeepSeek 纯文本模型无法理解图片
                const hasImage = !!questionTitleElement.querySelector("img");
                if (!questionText && hasImage) {
                    log("🖼️ 题干为图片，DeepSeek 不支持视觉，请手动填写。");
                    return reject("图片题干的填空题暂不支持自动解答，请手动填写。");
                }
                let blankPrompt = `你是一个严谨的答题助手。请根据以下填空题给出正确答案。\n\n题目：${questionText}\n\n`;
                blankPrompt += '共有 ' + blankInputs.length + ' 个空。只返回 JSON 字符串数组，' +
                    '每个空对应一个字符串，例如 ["北京","上海"]。即使只有一个空也返回数组。不要解释。';
                log(`💬 正在为填空题 "${questionText.slice(0, 20)}..." 请求AI...`);
                GM_xmlhttpRequest({
                    method: "POST",
                    url: aiConfig.apiEndpoint,
                    timeout: 120000,
                    ontimeout: () => reject(new Error("AI 请求超时，请重试。")),
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${aiConfig.apiKey}`,
                    },
                    data: JSON.stringify({
                        model: aiConfig.model,
                        messages: [{ role: "user", content: blankPrompt }],
                        temperature: 0,
                    }),
                    onload: (res) => {
                        try {
                            const raw = extractMessageContentFromResponse(res);
                            log(`🤖 AI 返回: ${raw}`);
                            const answers = normalizeBlankAnswers(raw, blankInputs.length);
                            resolve({ type: "blank", answers });
                        } catch (e) {
                            reject("AI响应解析失败: " + e.message);
                        }
                    },
                    onerror: (res) => reject("AI请求失败: " + res.statusText),
                });
                return;
            }
            /* ---- 选择/判断 ---- */
            const options = Array.from(
                questionBox.querySelectorAll(selectors.optionLabel)
            );
            const isMultiple =
                questionBox.querySelector(".el-checkbox-group") !== null ||
                questionBox.querySelector("label.el-checkbox") !== null;
            if (options.length === 0) return reject("无法解析选项。");
            let prompt = `你是一个严谨的答题助手。请根据以下题目和选项，找出最准确的答案。\n\n题目：${questionText}\n\n选项：\n`;
            const optionMap = {};
            options.forEach((opt, i) => {
                const letter = String.fromCharCode(65 + i);
                const text = opt.querySelector(selectors.optionText)?.innerText.trim();
                prompt += `${letter}. ${text}\n`;
                optionMap[letter] = text;
            });
            if (isMultiple) {
                prompt += `\n注意：这是一个多选题，可能有一个或多个正确答案。请给出所有正确答案的字母，仅用逗号分隔（例如: A,B）。请只返回字母和逗号。`;
            } else {
                prompt += `\n注意：这是一个单选题。请只返回唯一正确答案的字母（例如: A）。`;
            }
            log(`💬 正在为题目 "${questionText.slice(0, 15)}..." 请求AI...`);
            GM_xmlhttpRequest({
                method: "POST",
                url: aiConfig.apiEndpoint,
                timeout: 120000,
                ontimeout: () => reject(new Error("AI 请求超时，请重试。")),
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${aiConfig.apiKey}`,
                },
                data: JSON.stringify({
                    model: aiConfig.model,
                    messages: [{ role: "user", content: prompt }],
                    temperature: 0,
                }),
                onload: (res) => {
                    try {
                        const aiAnswerRaw = extractMessageContentFromResponse(res);
                        log(`🤖 AI 返回: ${aiAnswerRaw}`);
                        const letters = aiAnswerRaw
                        .toUpperCase()
                        .replace(/[^A-Z,]/g, "")
                        .split(",")
                        .filter(Boolean);
                        const answersText = letters
                        .map((l) => optionMap[l])
                        .filter(Boolean);
                        resolve({ type: "option", answers: answersText });
                    } catch (e) {
                        reject("AI响应解析失败: " + e.message);
                    }
                },
                onerror: (res) => reject("AI请求失败: " + res.statusText),
            });
        });
    };

    async function selectOptionByText(questionBox, answer) {
        const options = questionBox.querySelectorAll(selectors.optionLabel);
        let found = false;
        const answersToClick = Array.isArray(answer) ? answer : [answer];
        const isMultipleWithDelay = answersToClick.length > 1;
        for (const optionLabel of options) {
            const optionTextElement = optionLabel.querySelector(selectors.optionText);
            if (optionTextElement) {
                const currentOptionText = optionTextElement.innerText.trim();
                if (answersToClick.some((ans) => currentOptionText.includes(ans))) {
                    if (!optionLabel.classList.contains("is-checked")) {
                        optionLabel.click();
                        log(`  - 已选择: ${currentOptionText}`);
                        found = true;
                        if (isMultipleWithDelay) {
                            log("多选题，等待1秒...");
                            await new Promise((resolve) => setTimeout(resolve, 1000));
                        }
                    }
                }
            }
        }
        return found;
    }

    // --- 填空兼容：答案区域、编辑器组件 API、逐题激活 ---
    const isAnswerElementVisible = (el) => !!el?.isConnected &&
        el.getClientRects().length > 0 &&
        el.ownerDocument.defaultView.getComputedStyle(el).visibility !== "hidden";

    const getCurrentQuestionBox = () => {
        const boxes = [...document.querySelectorAll(selectors.questionBox)]
            .filter(isAnswerElementVisible);
        // 有些 .item-box 是外层布局容器，优先选含有可见、直属题干的题目。
        const candidates = boxes.filter(box => {
            const stem = box.querySelector(selectors.questionText);
            return stem && stem.closest(selectors.questionBox) === box &&
                isAnswerElementVisible(stem);
        });
        if (candidates.length === 1) return candidates[0];
        return boxes.length === 1 ? boxes[0] : null;
    };

    const getVisibleBlankFields = (box) =>
        [...box.querySelectorAll(selectors.blankInput + ', ' + selectors.blankEditor)]
            .filter(isAnswerElementVisible)
            .filter(el => !el.parentElement?.closest(selectors.blankEditor));

    const getBlankSlots = (box) => {
        const slots = [...box.querySelectorAll('.choices-html')].filter(slot =>
            slot.querySelector('.wangEditor-extra-style, ' + selectors.blankInput + ', ' + selectors.blankEditor));
        if (slots.length) return slots;
        return getVisibleBlankFields(box);
    };

    const getBlankCount = (box) => getBlankSlots(box).length ||
        Math.max(box.querySelectorAll(selectors.blankInput).length,
            box.querySelectorAll(selectors.blankEditor).length);

    // 仅遍历 Vue 的组件/VNode 树，使用平台明确 expose 的方法；不搜索业务存储或凭据。
    const getPageComponents = () => {
        const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        const root = page.document.querySelector('#app');
        const queue = [root?._vnode, root?.__vue_app__?._container?._vnode];
        const seen = new Set(), components = new Set();
        for (let i = 0; i < queue.length && i < 30000; i++) {
            const vnode = queue[i];
            if (!vnode || typeof vnode !== 'object' || seen.has(vnode)) continue;
            seen.add(vnode);
            if (vnode.component && !vnode.component.isUnmounted) {
                components.add(vnode.component);
                queue.push(vnode.component.subTree);
            }
            if (Array.isArray(vnode.children)) queue.push(...vnode.children);
            if (vnode.suspense) queue.push(vnode.suspense.activeBranch);
        }
        return [...components];
    };

    const getSlotWrapper = (slot, components = getPageComponents()) => {
        const matches = components.filter(component => {
            const el = component.subTree?.el, exposed = component.exposed;
            return exposed && typeof exposed.showEditor === 'function' &&
                typeof exposed.updateEditorFocus === 'function' &&
                el?.nodeType === 1 && (el === slot || slot.contains(el));
        });
        return matches.length === 1 ? matches[0] : null;
    };

    const isChildComponentOf = (component, parent) => {
        for (let current = component?.parent, depth = 0; current && depth < 50; current = current.parent, depth++) {
            if (current === parent) return true;
        }
        return false;
    };

    const findSlotEditor = async (slot, wrapper) => {
        const components = getPageComponents();
        for (const component of components) {
            const exposed = component.exposed;
            if (!exposed || typeof exposed.getEditorRef !== 'function') continue;
            if (wrapper && !isChildComponentOf(component, wrapper)) continue;
            const editor = await exposed.getEditorRef();
            if (!editor || typeof editor.getEditableContainer !== 'function') continue;
            const dom = editor.getEditableContainer();
            // 只接受绑定到当前答案空的实例，绝不按“第一个编辑器”猜测。
            if (dom?.isConnected && (dom === slot || slot.contains(dom))) {
                return { component, exposed, editor, dom };
            }
        }
        return null;
    };

    const escapeBlankHtml = value => String(value).replace(/&/g, '&amp;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const blankTextFromHtml = value => {
        const holder = document.createElement('div');
        holder.innerHTML = String(value ?? '');
        holder.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
        holder.querySelectorAll('p').forEach(el => el.append('\n'));
        return normalizeBlankText(holder.textContent);
    };

    const normalizeBlankAnswers = (raw, count) => {
        let value = raw;
        if (typeof value === "string") {
            const cleaned = value.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, "")
                .replace(/\s*\x60\x60\x60$/, "");
            try { value = JSON.parse(cleaned); } catch (_) { value = cleaned; }
        }
        if (value && typeof value === "object" && !Array.isArray(value)) {
            value = value.answers ?? value.answer;
        }
        if (value === null || value === undefined) return [];
        if (Array.isArray(value)) {
            if (value.some(v => v === null || typeof v === "object")) return [];
            return value.map(v => String(v).trim());
        }
        const text = String(value).trim();
        if (count === 1) return [text];
        // 兼容旧提示词。保留分数、逗号和分号，不盲目拆分答案内容。
        return text.split(/\s*[|｜]\s*|\r?\n+/).map(v => v.trim()).filter(Boolean);
    };

    const normalizeBlankText = (value) => String(value ?? "")
        .replace(/\r\n/g, "\n").replace(/[\u200B\uFEFF]/g, "").trim();

    const describeBlankControls = (box) => {
        if (!box) { log("诊断：无法唯一确定当前可见题目。"); return; }
        const controls = [...box.querySelectorAll('input, textarea, [contenteditable]')];
        log('诊断：组件数=' + getPageComponents().length + '；答案区域=' + getBlankSlots(box).length + '；题型=' + (box.querySelector('.question-type')?.textContent?.trim() || '未知') +
            '；原生/编辑区节点=' + controls.length +
            '；可填写节点=' + getVisibleBlankFields(box).length);
        controls.forEach((el, i) => {
            log('控件 ' + (i + 1) + '：' + el.tagName +
                ' type=' + (el.getAttribute('type') || '(默认)') +
                ' visible=' + isAnswerElementVisible(el) +
                ' readonly=' + !!el.readOnly + ' disabled=' + !!el.disabled +
                ' editable=' + el.getAttribute('contenteditable') +
                ' class=' + el.className +
                ' parent=' + el.parentElement?.className);
        });
    };

    const waitForBlankSlots = async (box, keepGoing = () => true) => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
            if (!keepGoing()) throw new Error('操作已取消。');
            if (!isAnswerElementVisible(box)) throw new Error('当前题目已切换。');
            const slots = getBlankSlots(box);
            if (slots.length) return slots;
            await wait(100);
        }
        describeBlankControls(box);
        throw new Error('没有找到当前题的答案区域。');
    };

    const openBlankSlot = async (slot, box, keepGoing) => {
        if (!keepGoing() || !isAnswerElementVisible(box)) throw new Error('操作取消或题目已切换。');
        const wrapper = getSlotWrapper(slot);
        if (wrapper?.props?.disabled) throw new Error('当前答案组件是禁用状态。');
        if (wrapper) {
            wrapper.exposed.showEditor();
        } else {
            const preview = slot.matches?.('.wangEditor-extra-style') ? slot :
                slot.querySelector('.wangEditor-extra-style:not(.is-disabled)');
            if (preview && isAnswerElementVisible(preview)) preview.click();
        }
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            if (!keepGoing() || !isAnswerElementVisible(box) || !slot.isConnected) {
                throw new Error('操作取消或答案区域已改变。');
            }
            const rich = slot.matches?.(selectors.blankEditor) ? slot : slot.querySelector(selectors.blankEditor);
            if (rich && isAnswerElementVisible(rich)) {
                const activeWrapper = wrapper || getSlotWrapper(slot);
                const result = await findSlotEditor(slot, activeWrapper);
                if (!result) {
                    throw new Error('已激活富文本，但无法取得平台 getEditorRef 接口（组件数=' +
                        getPageComponents().length + '，外层接口=' + !!activeWrapper + '）。请把此日志发来。');
                }
                if (result.editor.isDisabled?.() || result.editor.getConfig?.().readOnly ||
                    result.component.props?.readonly) throw new Error('编辑器是只读状态。');
                return { ...result, wrapper: activeWrapper };
            }
            const native = slot.matches?.(selectors.blankInput) ? slot :
                [...slot.querySelectorAll(selectors.blankInput)].find(isAnswerElementVisible);
            if (native && isAnswerElementVisible(native)) return { native };
            await wait(100);
        }
        throw new Error('答案区域已定位，但编辑器未能激活。');
    };

    const fillBlankInputs = async (questionBox, answers, keepGoing = () => true) => {
        try {
            const slots = await waitForBlankSlots(questionBox, keepGoing);
            const answerList = normalizeBlankAnswers(answers, slots.length);
            if (answerList.length !== slots.length || answerList.some(v => !v.trim())) {
                throw new Error('答案区域有 ' + slots.length + ' 个，但收到 ' + answerList.length + ' 个答案或包含空答案。');
            }
            for (let idx = 0; idx < slots.length; idx++) {
                const currentSlots = getBlankSlots(questionBox);
                if (currentSlots.length !== slots.length) throw new Error('答案空数量已改变。');
                const slot = currentSlots[idx], value = answerList[idx];
                const target = await openBlankSlot(slot, questionBox, keepGoing);
                if (!keepGoing() || !isAnswerElementVisible(questionBox)) throw new Error('操作取消或题目已切换。');
                if (target.editor) {
                    const { editor, exposed, wrapper } = target;
                    if (typeof exposed.setTrueContent !== 'function' || !wrapper) {
                        throw new Error('没有找到平台的 setTrueContent/updateEditorFocus 接口，未改动答案。');
                    }
                    // 通过平台自己的组件方法更新 Slate 及 Vue，完全不发送 paste 事件。
                    const html = value.replace(/\r\n/g, '\n').split('\n')
                        .map(line => '<p>' + escapeBlankHtml(line) + '</p>').join('');
                    exposed.setTrueContent(html);
                    await wait(200);
                    if (!keepGoing() || !slot.isConnected || !isAnswerElementVisible(questionBox)) {
                        throw new Error('写入后题目已改变，未继续同步。');
                    }
                    if (normalizeBlankText(editor.getText()) !== normalizeBlankText(value)) {
                        throw new Error('第 ' + (idx + 1) + ' 空编辑器数据校验失败。');
                    }
                    // editEditor 在这一步同步外层 v-model，并触发平台原有 answerChange。
                    wrapper.exposed.updateEditorFocus();
                    await wait(250);
                    if (blankTextFromHtml(wrapper.props.modelValue) !== normalizeBlankText(value)) {
                        throw new Error('第 ' + (idx + 1) + ' 空编辑器已更新，但外层答案数据未同步。');
                    }
                    log('✅ 第 ' + (idx + 1) + ' 空：编辑器数据和外层答案数据均已校验。');
                } else {
                    const el = target.native, win = el.ownerDocument.defaultView;
                    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
                    el.focus();
                    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
                    el.dispatchEvent(new win.Event('input', { bubbles: true }));
                    el.dispatchEvent(new win.Event('change', { bubbles: true }));
                    el.blur();
                    await wait(250);
                    if (!el.isConnected || normalizeBlankText(el.value) !== normalizeBlankText(value)) {
                        throw new Error('第 ' + (idx + 1) + ' 空普通输入框校验失败。');
                    }
                    log('✅ 第 ' + (idx + 1) + ' 空：普通输入框已校验。');
                }
            }
            log('ℹ️ 页面答案已更新；服务器是否保存，请切题返回确认。');
            return true;
        } catch (error) {
            log('⚠️ 填空失败：' + error.message);
            return false;
        }
    };

    /* #region programming-question
     * 程序设计题适配（CodeMirror 6 + 控制台）。
     *  - 题干为图片时同样跳过（与选择/判断题保持一致的策略）。
     *  - 语言类型从 .info-item 的「语言类型」标签读取，让 AI 按该语言输出，不写死 C++。
     *  - 代码写入隐藏的 el-input（Vue 真实数据源）并派发 input 事件，CodeMirror 由 Vue 重绘。
     *  - 写入后回读校验，不一致则放弃，绝不盲目提交。
     *  - 自动点击「提交运行」，但不自动切换控制台的输入/输出 radio。
     */

    // 程序设计题的题干在 .qusetion-info 里，第二个 .info-item 才是题目正文，
    // 第一个是「语言类型」。不能用 selectors.questionText 直接取第一个 value。
    const getProgrammingPrompt = (box) => {
        const items = [...box.querySelectorAll('.qusetion-info > .info-item')];
        for (const item of items) {
            const label = item.querySelector('.label')?.textContent?.trim() || '';
            if (label === '语言类型') continue;
            const value = item.querySelector('.value');
            // 代码区/控制台的 value 里包着 .info-box，跳过它们。
            if (!value || value.querySelector('.info-box')) continue;
            const text = value.textContent?.trim();
            if (text) return text;
        }
        return box.querySelector(selectors.questionText)?.textContent?.trim() || '';
    };

    const getProgrammingLanguage = (box) => {
        const items = [...box.querySelectorAll('.qusetion-info > .info-item')];
        for (const item of items) {
            const label = item.querySelector('.label')?.textContent?.trim();
            if (label !== '语言类型') continue;
            const tag = item.querySelector('.value .el-tag__content')?.textContent?.trim();
            if (tag) return tag;
        }
        // 兜底：从 CodeMirror 容器里找语言提示，找不到按 C++ 处理。
        return 'C++';
    };

    // 语言标签形如 "C++(GCC 9.2.0)"、"Java"、"Python 3.8"、"C(GCC 9.2.0)"。
    const languageHintForPrompt = (label) => {
        const raw = String(label || '').trim();
        if (!raw) return 'C++';
        if (/^C\+\+/i.test(raw)) return 'C++';
        if (/^C#/i.test(raw)) return 'C#';
        if (/^C\b/i.test(raw)) return 'C';
        if (/^java/i.test(raw)) return 'Java';
        if (/^python/i.test(raw)) return 'Python';
        if (/^go\b/i.test(raw)) return 'Go';
        if (/^rust/i.test(raw)) return 'Rust';
        if (/^javascript|^node/i.test(raw)) return 'JavaScript';
        if (/^php/i.test(raw)) return 'PHP';
        if (/^sql/i.test(raw)) return 'SQL';
        return raw;
    };

    const getCodeEditorParts = (box) => {
        const infoBox = box.querySelector('.info-box');
        const hiddenInput = infoBox?.querySelector(selectors.codeHiddenInput);
        const cmContent = infoBox?.querySelector(selectors.codeMirrorContent);
        const consoleInput = box.querySelector(selectors.consoleInput);
        const submitBtn = box.querySelector(selectors.consoleSubmit);
        return { infoBox, hiddenInput, cmContent, consoleInput, submitBtn };
    };

    // CodeMirror 把换行渲染成 .cm-line，空行是 <br>。这是代码的完整数据源。
    const readCodeMirrorText = (cmContent) => {
        if (!cmContent) return '';
        return [...cmContent.querySelectorAll('.cm-line')]
            .map((line) => line.textContent || '')
            .join('\n');
    };

    // 读取当前代码。CodeMirror 视图优先：隐藏 input 是 type="text"，换行会被压掉，
    // 只能当写入通道，不能当数据源。
    const readCodeEditorValue = (box) => {
        const { hiddenInput, cmContent } = getCodeEditorParts(box);
        const fromView = readCodeMirrorText(cmContent);
        if (fromView) return fromView;
        return String(hiddenInput?.value || '');
    };

    // 归一化只用于校验写入是否生效：去行尾空白、压缩连续空行，避免 CodeMirror 渲染差异误报。
    const normalizeCodeForCompare = (code) => String(code || '')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    // 写入代码。隐藏 input 是 Vue 侧的绑定值，改它并派发 input 事件让 Vue 重绘 CodeMirror；
    // 同时直接写 CodeMirror 的 DOM 作为即时兜底，避免 Vue watch 未触发时视图不更新。
    const writeCodeEditorValue = async (box, code, keepGoing = () => true) => {
        const { hiddenInput, cmContent } = getCodeEditorParts(box);
        if (!hiddenInput && !cmContent) throw new Error('未找到代码区编辑器。');
        const value = String(code || '').replace(/\r\n/g, '\n');
        const doc = (hiddenInput || cmContent).ownerDocument;
        const win = doc.defaultView;

        if (hiddenInput) {
            hiddenInput.focus();
            // 走原生 setter，绕过 Vue 对 value 的拦截并触发响应式更新。
            const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set;
            setter.call(hiddenInput, value);
            hiddenInput.dispatchEvent(new win.Event('input', { bubbles: true }));
            hiddenInput.dispatchEvent(new win.Event('change', { bubbles: true }));
            hiddenInput.blur();
        }

        // 等 Vue 重绘 + CodeMirror 视图刷新；视图未更新时直接改 DOM 兜底一次。
        let deadline = Date.now() + 2000;
        let fallbackApplied = false;
        while (Date.now() < deadline) {
            if (!keepGoing()) throw new Error('操作已取消。');
            if (normalizeCodeForCompare(readCodeEditorValue(box)) === normalizeCodeForCompare(value)) return true;
            if (!fallbackApplied && cmContent && Date.now() > deadline - 1400) {
                // Vue 没有把新值推给 CodeMirror，直接重建行节点。
                fallbackApplied = true;
                cmContent.textContent = '';
                value.split('\n').forEach((line) => {
                    const div = doc.createElement('div');
                    div.className = 'cm-line';
                    if (line) div.textContent = line;
                    else div.appendChild(doc.createElement('br'));
                    cmContent.appendChild(div);
                });
                cmContent.dispatchEvent(new win.Event('input', { bubbles: true }));
            }
            await wait(120);
        }
        const actual = normalizeCodeForCompare(readCodeEditorValue(box));
        const want = normalizeCodeForCompare(value);
        if (actual === want) return true;
        throw new Error('代码写入后校验失败（期望 ' + want.length + ' 字符，实际 ' + actual.length +
            ' 字符' + (fallbackApplied ? '，已尝试直接改视图' : '') + '）。');
    };

    // 从 AI 返回中抽取纯代码：去掉 Markdown 围栏，去掉语言标记行。
    const extractCodeBlock = (raw) => {
        let text = String(raw ?? '').trim();
        const fenced = text.match(/\x60\x60\x60[a-zA-Z0-9+#]*\s*\n?([\s\S]*?)\x60\x60\x60/);
        if (fenced) text = fenced[1];
        else text = text.replace(/^\x60\x60\x60[a-zA-Z0-9+#]*\s*\n?/i, '').replace(/\x60\x60\x60\s*$/i, '');
        return text.replace(/\r\n/g, '\n').trim();
    };

    const buildProgrammingPrompt = (questionText, languageLabel, blankTemplate) => {
        const language = languageHintForPrompt(languageLabel);
        const template = String(blankTemplate || '').trim();
        let prompt = `你是一个严谨的编程答题助手。请根据下面的题目要求，用 ${language} 写出完整可编译可运行的代码。\n\n`;
        prompt += `【题目要求】\n${questionText}\n\n`;
        if (template) {
            // 平台通常会给出一个骨架/初始模板，要求 AI 在其基础上补全，避免风格与判题预期不符。
            prompt += `【平台提供的代码模板（请在模板基础上补全）】\n${template}\n\n`;
        }
        prompt += '【输出要求】\n';
        prompt += '1. 只返回代码本身，不要任何解释、Markdown 围栏或注释说明。\n';
        prompt += '2. 代码必须完整，包含所有必要的头文件、类定义、函数实现和 main 函数。\n';
        prompt += '3. 严格遵循题目给出的类名、成员变量名、函数名和签名，不要擅自改名。\n';
        prompt += '4. 程序的输出格式必须与题目要求完全一致，不要输出多余提示文字。\n';
        return prompt;
    };

    const requestProgrammingCode = (prompt) => new Promise((resolve, reject) => {
        aiConfig.apiKey = GM_getValue("apiKey", "");
        if (!aiConfig.apiKey) {
            log("❌ 错误：请先配置API Key。");
            return reject(new Error("API Key not set"));
        }
        GM_xmlhttpRequest({
            method: "POST",
            url: aiConfig.apiEndpoint,
            timeout: 180000,
            ontimeout: () => reject(new Error("AI 请求超时，请重试。")),
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${aiConfig.apiKey}`,
            },
            data: JSON.stringify({
                model: aiConfig.model,
                messages: [{ role: "user", content: prompt }],
                temperature: 0,
            }),
            onload: (res) => {
                try {
                    const raw = extractMessageContentFromResponse(res);
                    const code = extractCodeBlock(raw);
                    if (!code) return reject(new Error("AI 未返回有效代码。"));
                    resolve(code);
                } catch (error) {
                    reject(new Error("AI响应解析失败: " + error.message));
                }
            },
            onerror: (err) => reject(new Error("AI请求失败: " + err.statusText)),
        });
    });

    const submitProgrammingRun = async (box, keepGoing = () => true) => {
        const { submitBtn } = getCodeEditorParts(box);
        if (!submitBtn) throw new Error('未找到「提交运行」按钮。');
        if (submitBtn.disabled) throw new Error('「提交运行」按钮当前不可用。');
        clickVueButton(submitBtn);
        log('🖱️ 已点击「提交运行」。');
        // 给判题服务端留出返回时间，便于日志里能看到控制台输出。
        await wait(1200);
        if (!keepGoing()) return;
        const outputText = box.querySelector('.console-box .info-cont .errmsg, .console-box .info-cont pre, .console-box .info-cont code')?.textContent?.trim();
        if (outputText) log('📤 控制台回显：' + outputText.slice(0, 200));
    };

    const solveProgrammingQuestion = async (box, keepGoing = () => true) => {
        const questionText = getProgrammingPrompt(box);
        if (!questionText) throw new Error('未能读取程序设计题题干。');
        const imageInStem = !!box.querySelector('.qusetion-info > .info-item .value img');
        if (!questionText.trim() && imageInStem) throw new Error('程序设计题题干为图片，暂不支持自动解答。');
        const languageLabel = getProgrammingLanguage(box);
        const template = readCodeEditorValue(box);
        log(`💻 程序设计题（${languageLabel}），正在请求 AI 生成代码...`);
        const prompt = buildProgrammingPrompt(questionText, languageLabel, template);
        const code = await requestProgrammingCode(prompt);
        if (!keepGoing()) throw new Error('操作已取消。');
        log(`🤖 AI 已返回代码（${code.split('\n').length} 行），正在写入代码区...`);
        await writeCodeEditorValue(box, code, keepGoing);
        log('✅ 代码区已写入并校验通过。');
        await submitProgrammingRun(box, keepGoing);
        return true;
    };
    /* #endregion programming-question */

    const resolveQuestionBox = (meta) => {
        const box = document.querySelectorAll(selectors.questionBox)[meta.boxIndex];
        if (!box) return null;
        // 切题后重新定位，同时用题干和题型验证，避免按重复题号误取。
        // 程序设计题的第一个 .value 是「语言类型」而不是题干，必须用专用取法比对。
        const type = detectQuestionType(box, box.querySelector('.question-type')?.textContent || "");
        if (type !== meta.selectionType) return null;
        const text = type === "code"
            ? getProgrammingPrompt(box)
            : (box.querySelector(selectors.questionText)?.textContent?.trim() || "");
        if (meta.question && meta.question !== '[图片题干]' && text !== meta.question) return null;
        return box;
    };

    const activateQuestion = async (meta, keepGoing) => {
        if (!keepGoing()) throw new Error("操作已取消。");
        let box = resolveQuestionBox(meta);
        if (!box) throw new Error('找不到题号 ' + meta.index);
        if (!isAnswerElementVisible(box)) {
            const cards = [...document.querySelectorAll(selectors.answerCardNumbers)];
            const matches = cards.filter(card => {
                const text = card.textContent.trim();
                return /^\d+[.、。]?$/.test(text) &&
                    String(Number(text.replace(/\D/g, ""))) === String(Number(meta.displayIndex ?? meta.index));
            });
            const boxes = document.querySelectorAll(selectors.questionBox);
            // 各题型都从 1 编号，优先用完整答题卡的全局位置。
            const card = cards.length === boxes.length ? cards[meta.boxIndex] :
                (matches.length === 1 ? matches[0] : null);
            if (!card) throw new Error('找不到题号 ' + meta.index + ' 的答题卡入口。');
            card.click();
        }
        const deadline = Date.now() + 7000;
        while (Date.now() < deadline) {
            if (!keepGoing()) throw new Error("操作已取消。");
            box = resolveQuestionBox(meta);
            if (isAnswerElementVisible(box)) {
                if (meta.selectionType === "blank") await waitForBlankSlots(box, keepGoing);
                return box;
            }
            await wait(100);
        }
        throw new Error('切换到题号 ' + meta.index + ' 超时。');
    };

    const sanitizeLetter = (value = "") =>
        String(value)
            .toUpperCase()
            .replace(/[^A-Z]/g, "");

    const normalizeAnswerLetters = (value) => {
        if (Array.isArray(value)) {
            return value.map(sanitizeLetter).filter(Boolean);
        }
        if (typeof value === "object" && value !== null) {
            if (value.answer !== undefined) {
                return normalizeAnswerLetters(value.answer);
            }
            if (value.option !== undefined) {
                return normalizeAnswerLetters(value.option);
            }
            return [];
        }
        if (value === undefined || value === null) return [];
        return String(value)
            .toUpperCase()
            .split(/[^A-Z]+/)
            .map((part) => part.trim())
            .map(sanitizeLetter)
            .filter(Boolean);
    };

    const getQuestionIndex = (questionBox, fallback) => {
        const numText = questionBox
            ?.querySelector(".item-num .num-box")
            ?.innerText?.trim();
        if (!numText) return fallback;
        const normalized = numText.replace(/[^0-9]/g, "");
        return normalized || fallback;
    };

    const detectQuestionType = (box, typeText = "") => {
        const text = typeText || "";
        if (text.includes("多选")) return "multiple";
        if (text.includes("判断")) return "judge";
        if (text.includes("程序设计") || text.includes("编程") || text.includes("代码")) return "code";
        if (text.includes("填空")) return "blank";
        // 程序设计题没有选项、也没有填空控件，靠 CodeMirror 代码区识别。
        // 必须在 radio/checkbox 判断之前，因为控制台的「输入/输出」是 el-radio-button。
        if (box.querySelector(selectors.codeMirrorEditor)) return "code";
        // 用实际选项标签判断：checkbox → 多选, radio → 单选
        if (box.querySelector("label.el-checkbox")) return "multiple";
        if (box.querySelector("label.el-radio")) return "single";
        // 兜底：检查选项容器
        if (box.querySelector(".el-checkbox-group")) return "multiple";
        if (box.querySelector(selectors.blankInput + ", " + selectors.blankEditor)) return "blank";
        return "single";
    };

    const extractAllQuestions = () => {
        const boxes = Array.from(document.querySelectorAll(selectors.questionBox));
        return boxes
            .map((box, idx) => {
                const index = String(idx + 1);
                const displayIndex = getQuestionIndex(box, index);
                const questionText = box.querySelector(selectors.questionText)?.textContent?.trim();
                const typeText = box
                    .querySelector(".question-type .el-tag__content")
                    ?.innerText?.trim();
                const selectionType = detectQuestionType(box, typeText);
                const options = Array.from(box.querySelectorAll(selectors.optionLabel)).map(
                    (label, optionIdx) => {
                        const letterText = label
                            .querySelector(".choices-label")
                            ?.innerText?.trim();
                        const letter =
                            sanitizeLetter(letterText) || String.fromCharCode(65 + optionIdx);
                        const text =
                            label.querySelector(selectors.optionText)?.innerText.trim() || "";
                        return { letter, text };
                    }
                );
                const hasImage = !!box.querySelector(selectors.questionText + " img, .choices img");
                if (selectionType === "blank") {
                    // 填空题：允许空文本（可能图片题干），但必须有输入框
                    if (getBlankCount(box) === 0 && !typeText?.includes("填空")) return null;
                } else if (selectionType === "code") {
                    // 程序设计题没有选项，必须有代码区才纳入。
                    if (!box.querySelector(selectors.codeMirrorEditor) && !getProgrammingPrompt(box)) return null;
                } else {
                    if (!questionText || options.length === 0) return null;
                }
                const result = {
                    index,
                    boxIndex: idx,
                    displayIndex,
                    type: typeText || "",
                    selectionType,
                    // 程序设计题的题干不在 selectors.questionText 指向的那个 .value 里，需要单独取。
                    question: (selectionType === "code" ? getProgrammingPrompt(box) : questionText) ||
                        (hasImage ? "[图片题干]" : ""),
                    options,
                    isImage: hasImage,
                };
                if (selectionType === "blank") {
                    result.blankCount = getBlankCount(box) || null;
                }
                if (selectionType === "code") {
                    result.language = getProgrammingLanguage(box);
                }
                return result;
            })
            .filter(Boolean);
    };

    const buildBulkPrompt = (questions) => {
        // 过滤图片题干：DeepSeek 不支持视觉，跳过
        const imageQuestions = questions.filter((q) => q.isImage);
        const textQuestions = questions.filter((q) => !q.isImage);
        if (imageQuestions.length > 0) {
            log(`🖼️ 跳过 ${imageQuestions.length} 道图片题干题目（第 ${imageQuestions.map((q) => q.index).join("、")} 题），请手动填写。`);
        }
        if (textQuestions.length === 0) return null;
        const serialized = JSON.stringify(textQuestions, null, 2);
        if (bulkPromptTemplate.includes("{{questions}}")) {
            return bulkPromptTemplate.replace("{{questions}}", serialized);
        }
        return `${bulkPromptTemplate}\n\n题目数据：\n${serialized}`;
    };

    const extractJsonFromResponse = (text) => {
        if (!text) return null;
        let cleaned = text.trim();
        cleaned = cleaned.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
        try {
            return JSON.parse(cleaned);
        } catch (e) {
            // 尝试截取第一个 {...}
            const first = cleaned.indexOf("{");
            const last = cleaned.lastIndexOf("}");
            if (first !== -1 && last !== -1 && last > first) {
                const snippet = cleaned.slice(first, last + 1);
                try {
                    return JSON.parse(snippet);
                } catch (err) {
                    console.warn("无法解析 AI JSON", err);
                }
            }
        }
        return null;
    };

    const requestBulkAnswers = (prompt) => {
        return new Promise((resolve, reject) => {
            aiConfig.apiKey = GM_getValue("apiKey", "");
            if (!aiConfig.apiKey) {
                log("❌ 错误：请先配置API Key。");
                return reject(new Error("API Key not set"));
            }
            GM_xmlhttpRequest({
                method: "POST",
                url: aiConfig.apiEndpoint,
                timeout: 120000,
                ontimeout: () => reject(new Error("AI 请求超时，请重试。")),
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${aiConfig.apiKey}`,
                },
                data: JSON.stringify({
                    model: aiConfig.model,
                    messages: [{ role: "user", content: prompt }],
                    temperature: 0,
                }),
               onload: (res) => {
                   try {
                       const aiAnswerRaw = extractMessageContentFromResponse(res);
                       const parsed = extractJsonFromResponse(aiAnswerRaw);
                       if (!parsed) {
                           return reject(
                               new Error("无法解析 AI 返回的 JSON。\nAI 原始输出：\n" + aiAnswerRaw)
                           );
                       }
                       resolve(parsed);
                   } catch (error) {
                       reject(new Error("AI响应解析失败: " + error.message));
                   }
               },
                onerror: (err) => reject(new Error("AI请求失败: " + err.statusText)),
            });
        });
    };

    async function selectOptionByLetter(questionBox, letters, selectionType = "single") {
        if (!letters || letters.length === 0) return false;
        const options = Array.from(questionBox.querySelectorAll(selectors.optionLabel));
        if (options.length === 0) return false;
        const letterMap = new Map();
        options.forEach((label, idx) => {
            const letterText = label.querySelector(".choices-label")?.innerText?.trim();
            const letter = sanitizeLetter(letterText) || String.fromCharCode(65 + idx);
            letterMap.set(letter, label);
        });
        let selected = false;
        const targetLetters = selectionType === "multiple" ? letters : [letters[0]];
        for (const letter of targetLetters) {
            const optionLabel = letterMap.get(letter);
            if (!optionLabel) continue;
            if (!optionLabel.classList.contains("is-checked")) {
                optionLabel.click();
                await wait(150);
            }
            selected = true;
        }
        return selected;
    }

    const applyBulkAnswers = async (answerMap, questionsMeta) => {
        let filled = 0;
        const keepGoing = () => isBulkJsonAnswering;
        for (const question of questionsMeta) {
            if (!keepGoing()) break;
            if (question.isImage) continue;
            const rawAnswer = answerMap?.[question.index] ??
                answerMap?.[String(parseInt(question.index, 10))];
            if (rawAnswer === undefined || rawAnswer === null) {
                log('⚠️ AI 未返回题号 ' + question.index + ' 的答案。');
                continue;
            }
            try {
                const targetBox = await activateQuestion(question, keepGoing);
                if (!keepGoing()) break;
                let ok;
                if (question.selectionType === "blank") {
                    ok = await fillBlankInputs(targetBox, rawAnswer, keepGoing);
                } else {
                    const letters = normalizeAnswerLetters(rawAnswer);
                    ok = await selectOptionByLetter(targetBox, letters, question.selectionType);
                }
                if (ok) {
                    filled++;
                    log('✅ 题号 ' + question.index + ' 已填写，请检查保存状态。');
                } else {
                    log('⚠️ 题号 ' + question.index + ' 填写失败。');
                }
                await wait(350);
            } catch (error) {
                log('⚠️ 题号 ' + question.index + '：' + error.message);
            }
        }
        return filled;
    };

    document
        .getElementById("ai-single-solve-btn")
        .addEventListener("click", async () => {
            if (bulkTaskPending || isAutoAnswering || singleTaskPending) {
                log("⚠️ 已有答题任务运行，请等待或停止后再操作。");
                return;
            }
            const questionBox = getCurrentQuestionBox();
            if (!questionBox) {
                log("❌ 未找到当前题目。");
                return;
            }
            try {
                singleTaskPending = true;
                const currentType = detectQuestionType(questionBox, questionBox.querySelector(".question-type")?.textContent || "");
                // 程序设计题：生成完整代码 → 写入代码区 → 提交运行，走独立链路。
                if (currentType === "code") {
                    await solveProgrammingQuestion(questionBox);
                    if (getCurrentQuestionBox() !== questionBox) throw new Error("题目已切换，请重新解答当前题。");
                    return;
                }
                log("正在请求AI解答本题...");
                await waitForCurrentBlankIfNeeded(questionBox);
                const result = await getAiAnswer(questionBox);
                if (getCurrentQuestionBox() !== questionBox) throw new Error("题目已切换，请重新解答当前题。");
                if (result && result.answers && result.answers.length > 0) {
                    if (result.type === "blank") {
                        if (!await fillBlankInputs(questionBox, result.answers)) throw new Error("填空未完成。");
                    } else {
                        await selectOptionByText(questionBox, result.answers);
                    }
                } else {
                    log("⚠️ AI未能提供有效答案。");
                }
            } catch (error) {
                log(`❌ AI搜题出错: ${error}`);
            } finally {
                singleTaskPending = false;
            }
        });

    const diagnoseButton = document.createElement('button');
    diagnoseButton.id = 'diagnose-blank-btn';
    diagnoseButton.textContent = '🔎 检查当前填空控件';
    diagnoseButton.addEventListener('mousedown', event => event.preventDefault());
    diagnoseButton.addEventListener('click', () => describeBlankControls(getCurrentQuestionBox()));
    document.getElementById('copy-question-btn')?.parentElement?.appendChild(diagnoseButton);

    const waitForCurrentBlankIfNeeded = async (box) => {
        const type = box.querySelector(".question-type")?.textContent || "";
        if (detectQuestionType(box, type) === "blank") await waitForBlankSlots(box);
    };

    const answerAllBtn = document.getElementById("answer-all-btn");
    const setBulkBtnState = (running) => {
        if (!answerAllBtn) return;
        if (running) {
            answerAllBtn.innerText = "🛑 取消批量答题";
            answerAllBtn.disabled = false;
            answerAllBtn.classList.remove("btn-info");
            answerAllBtn.classList.add("btn-danger");
        } else {
            answerAllBtn.innerText = "🧠 一键提取并答完所有题目";
            answerAllBtn.disabled = false;
            answerAllBtn.classList.remove("btn-danger");
            answerAllBtn.classList.add("btn-info");
        }
    };

    const TYPE_NAMES = { single: "单选题", multiple: "多选题", judge: "判断题", blank: "填空题", code: "程序设计题" };
    const TYPE_ORDER = ["single", "multiple", "judge", "blank", "code"];

    answerAllBtn?.addEventListener("click", async () => {
        if (isBulkJsonAnswering) {
            isBulkJsonAnswering = false;
            answerAllBtn.disabled = true;
            answerAllBtn.innerText = "正在停止…";
            log("🛑 正在取消批量答题，等待当前操作结束。");
            return;
        }
        if (bulkTaskPending || isAutoAnswering || singleTaskPending) {
            log("⚠️ 已有答题任务运行，请等待或停止后再操作。");
            return;
        }
        try {
            bulkTaskPending = true;
            isBulkJsonAnswering = true;
            setBulkBtnState(true);
            const allQuestions = extractAllQuestions();
            if (allQuestions.length === 0) {
                log("❌ 未检测到可解析的题目。");
                return;
            }
            log(`🧠 已提取 ${allQuestions.length} 道题，按题型分组答题中...`);
            // 按题型分组
            const typeGroups = {};
            for (const q of allQuestions) {
                if (!typeGroups[q.selectionType]) typeGroups[q.selectionType] = [];
                typeGroups[q.selectionType].push(q);
            }
            let totalAnswered = 0;
            for (const selType of TYPE_ORDER) {
                const group = typeGroups[selType];
                if (!group || group.length === 0) continue;
                if (!isBulkJsonAnswering) break;
                const typeName = TYPE_NAMES[selType] || selType;

                // 程序设计题输出的是完整代码而非选项字母/填空文本，必须逐题单独生成，
                // 不能塞进批量 JSON 问答里，否则会污染答案映射格式。
                if (selType === "code") {
                    log(`📋 ${typeName}（${group.length} 题），逐题生成代码...`);
                    for (const question of group) {
                        if (!isBulkJsonAnswering) break;
                        try {
                            const box = await activateQuestion(question, () => isBulkJsonAnswering);
                            if (!isBulkJsonAnswering) break;
                            await solveProgrammingQuestion(box, () => isBulkJsonAnswering);
                            totalAnswered++;
                            log(`✅ 题号 ${question.index} 代码已写入并提交运行。`);
                        } catch (error) {
                            log(`⚠️ 题号 ${question.index}：${error.message}`);
                        }
                        await wait(500);
                    }
                    continue;
                }

                log(`📋 ${typeName}（${group.length} 题），正在请求 AI...`);
                const prompt = buildBulkPrompt(group);
                if (!prompt) continue;
                const answerMap = await requestBulkAnswers(prompt);
                if (!isBulkJsonAnswering) { log("🛑 批量答题已取消。"); break; }
                if (!answerMap || Object.keys(answerMap).length === 0) {
                    log(`⚠️ AI 未返回${typeName}的任何答案。`);
                    continue;
                }
                totalAnswered += await applyBulkAnswers(answerMap, group);
            }
            if (!isBulkJsonAnswering) return;
            log(`🎉 批量答题完成（${totalAnswered} 题填写成功），请切题检查保存状态后自行提交。`);
        } catch (error) {
            log(`❌ 一键答题失败：${error && error.message ? error.message : error}`);
        } finally {
            isBulkJsonAnswering = false;
            bulkTaskPending = false;
            setBulkBtnState(false);
        }
    });

    // --- 全自动答题逻辑 ---
    function isLastQuestion() {
        const allNumbers = document.querySelectorAll(selectors.answerCardNumbers);
        if (allNumbers.length === 0) return false;
        const activeNumberEl = document.querySelector(
            selectors.activeAnswerCardNumber
        );
        if (!activeNumberEl) return false;
        const lastNumberEl = allNumbers[allNumbers.length - 1];
        if (activeNumberEl === lastNumberEl) {
            return true;
        }
        return false;
    }

    const fullAutoBtn = document.getElementById("full-auto-btn");
    const stopAutoAnswering = () => {
        autoGeneration++;
        isAutoAnswering = false;
        fullAutoBtn.innerText = "⚡️ 开始全自动 AI 答题";
        fullAutoBtn.classList.remove("btn-danger");
        fullAutoBtn.classList.add("btn-primary");
        log("🔴 全自动答题已停止。");
    };

    const runAutoAnswerStep = async () => {
        const generation = autoGeneration;
        const keepGoing = () => isAutoAnswering && generation === autoGeneration;
        if (!keepGoing()) return;
        const questionBox = getCurrentQuestionBox();
        if (!questionBox) {
            log("🏁 未找到题目，流程结束。");
            stopAutoAnswering();
            return;
        }

        try {
            const currentType = detectQuestionType(questionBox, questionBox.querySelector(".question-type")?.textContent || "");
            // 程序设计题：生成代码 → 写入 → 提交运行；完成后继续走「下一题」流程。
            if (currentType === "code") {
                await solveProgrammingQuestion(questionBox, keepGoing);
                if (!keepGoing()) return;
                if (getCurrentQuestionBox() !== questionBox) throw new Error("题目已切换，自动答题停止。");
            } else {
                await waitForCurrentBlankIfNeeded(questionBox);
                const result = await getAiAnswer(questionBox);
                if (!keepGoing()) return;
                if (getCurrentQuestionBox() !== questionBox) throw new Error("题目已切换，自动答题停止。");
                if (result && result.answers && result.answers.length > 0) {
                    if (result.type === "blank") {
                        if (!await fillBlankInputs(questionBox, result.answers, keepGoing)) throw new Error("填空未完成。");
                    } else {
                        await selectOptionByText(questionBox, result.answers);
                    }
                } else {
                    log("⚠️ AI未能提供答案，跳过本题。");
                }
            }
        } catch (error) {
            if (!keepGoing()) return;
            log(`❌ AI搜题出错: ${error}`);
            stopAutoAnswering();
            return;
        }

        if (!keepGoing()) return;

        if (isLastQuestion()) {
            log("🏁 已到达最后一题（答题卡判断），自动循环停止。");
            stopAutoAnswering();
            return;
        }

        const delay = 2500 + Math.random() * 1000;
        log(`...等待 ${delay / 1000} 秒后进入下一题...`);

        setTimeout(() => {
            if (!keepGoing()) return;
            const clickedNext = clickButton(
                selectors.nextButton,
                "自动点击“下一题”。",
                "⚠️ 未找到或隐藏了“下一题”按钮。"
            );

            if (!clickedNext) {
                log("🏁 已到达最后一题（按钮判断），自动循环停止。");
                stopAutoAnswering();
            } else {
                setTimeout(() => { if (keepGoing()) runAutoAnswerStep(); }, 1500);
            }
        }, delay);
    };

    // 全自动答题：启动 / 停止。按钮与快捷键共用。
    const startAutoAnswering = () => {
        if (isAutoAnswering) {
            stopAutoAnswering();
            return true;
        }
        if (bulkTaskPending || singleTaskPending) {
            log("⚠️ 已有答题任务运行，请等待或停止后再操作。");
            return false;
        }
        isAutoAnswering = true;
        fullAutoBtn.innerText = "🛑 停止全自动答题";
        fullAutoBtn.classList.remove("btn-primary");
        fullAutoBtn.classList.add("btn-danger");
        log("🟢 全自动答题已启动...");
        runAutoAnswerStep();
        return true;
    };
    fullAutoBtn.addEventListener("click", startAutoAnswering);

    // --- 快捷键动作分发 ---
    // 每个动作都走与按钮完全相同的入口，保证行为一致。
    function runHotkeyAction(actionId) {
        const action = ACTION_BY_ID.get(actionId);
        const label = action ? action.name : actionId;
        switch (actionId) {
            case "bulk": {
                if (isBulkJsonAnswering) {
                    log("⌨️ 批量答题正在运行，按终止快捷键或再等等。");
                    return;
                }
                if (bulkTaskPending || isAutoAnswering || singleTaskPending) {
                    log("⚠️ 已有答题任务运行，请等待或停止后再操作。");
                    return;
                }
                log(`⌨️ 快捷键触发「${label}」。`);
                answerAllBtn?.click();
                return;
            }
            case "auto": {
                log(`⌨️ 快捷键触发「${label}」。`);
                startAutoAnswering();
                return;
            }
            case "stop": {
                stopCurrentAnswering();
                return;
            }
            case "single": {
                if (bulkTaskPending || isAutoAnswering || singleTaskPending) {
                    log("⚠️ 已有答题任务运行，请等待或停止后再操作。");
                    return;
                }
                log(`⌨️ 快捷键触发「${label}」。`);
                document.getElementById("ai-single-solve-btn")?.click();
                return;
            }
            default:
                return;
        }
    }

    // 终止：批量答题和全自动答题都要能停下来。
    function stopCurrentAnswering() {
        let stopped = false;
        if (isBulkJsonAnswering) {
            isBulkJsonAnswering = false;
            log("🛑 已通过快捷键终止批量答题。");
            if (answerAllBtn) {
                answerAllBtn.disabled = true;
                answerAllBtn.innerText = "正在停止…";
            }
            stopped = true;
        }
        if (isAutoAnswering) {
            stopAutoAnswering();
            stopped = true;
        }
        if (!stopped) {
            log("⌨️ 当前没有正在运行的答题任务。");
        }
        return stopped;
    }
    }
})();
