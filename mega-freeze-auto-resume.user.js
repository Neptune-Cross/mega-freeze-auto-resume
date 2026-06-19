// ==UserScript==
// @name         MEGA 下载冻结自动暂停恢复
// @namespace    local.codex.mega
// @version      0.2.0
// @description  检测到 MEGA 下载冻结或 5 秒无进度时，自动全部暂停，等待 5 秒后全部继续。
// @match        https://mega.nz/*
// @match        https://*.mega.nz/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        scanIntervalMs: 1200,
        stallThresholdMs: 5000,
        resumeDelayMs: 5000,
        postCycleCooldownMs: 8000,
        debug: false
    };

    const STATE = {
        enabled: true,
        cycleRunning: false,
        lastCycleAt: 0,
        lastMessage: '',
        frozenCount: 0,
        lastDownloadedBytes: null,
        previousDownloadedBytes: null,
        lastProgressAt: 0,
        stalledCycles: 0,
        cycles: 0,
        errors: 0
    };

    const STATUS_WORDS = [/冻结/i, /\bfrozen\b/i];

    function log(...args) {
        if (CONFIG.debug) {
            console.log('[MEGA 下载冻结自动恢复]', ...args);
        }
    }

    function sleep(ms) {
        return new Promise((resolve) => window.setTimeout(resolve, ms));
    }

    function normalizeText(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function hasAnyText(text, patterns) {
        return patterns.some((pattern) => pattern.test(text));
    }

    function isHiddenByClass(element) {
        return Boolean(element.closest('.hidden,[hidden],[aria-hidden="true"]'));
    }

    function isUsableElement(element) {
        if (!element || isHiddenByClass(element)) {
            return false;
        }

        if (element.disabled || element.getAttribute('aria-disabled') === 'true') {
            return false;
        }

        const style = window.getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
            return false;
        }

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function getElementSearchText(element) {
        return normalizeText([
            element.textContent,
            element.getAttribute('aria-label'),
            element.getAttribute('title'),
            element.getAttribute('data-simpletip'),
            element.dataset && element.dataset.simpletip
        ].filter(Boolean).join(' '));
    }

    function getTransferRoots() {
        const roots = new Set();
        document.querySelectorAll('.transfer-root, .transfer-progress.tpw, .float-widget.transfer-progress')
            .forEach((root) => roots.add(root));
        roots.add(document.body);
        return Array.from(roots).filter(Boolean);
    }

    function getDownloadRows() {
        return Array.from(document.querySelectorAll('.transfer-task-row.download'));
    }

    function findFrozenDownloadRows() {
        const rows = getDownloadRows();

        return rows.filter((row) => {
            const statusNode = row.querySelector('.transfer-task-status');
            const statusText = normalizeText(statusNode ? statusNode.textContent : row.textContent);
            return hasAnyText(statusText, STATUS_WORDS);
        });
    }

    function parseSizeToBytes(sizeText) {
        const text = normalizeText(sizeText)
            .replace(/\u00a0/g, ' ')
            .replace(/,/g, '');
        const match = text.match(/([\d.]+)\s*([kmgtp]?i?b|bytes?|字节)?/i);
        if (!match) {
            return null;
        }

        const value = Number.parseFloat(match[1]);
        if (!Number.isFinite(value)) {
            return null;
        }

        const unit = String(match[2] || 'B').toUpperCase();
        const multipliers = {
            B: 1,
            BYTE: 1,
            BYTES: 1,
            '字节': 1,
            KB: 1024,
            KIB: 1024,
            MB: 1024 ** 2,
            MIB: 1024 ** 2,
            GB: 1024 ** 3,
            GIB: 1024 ** 3,
            TB: 1024 ** 4,
            TIB: 1024 ** 4,
            PB: 1024 ** 5,
            PIB: 1024 ** 5
        };

        return value * (multipliers[unit] || 1);
    }

    function getDownloadedBytes(row) {
        const sizeNode = row.querySelector('.transfer-size');
        if (!sizeNode) {
            return null;
        }

        const downloadedText = normalizeText(sizeNode.textContent).split('/')[0];
        return parseSizeToBytes(downloadedText);
    }

    function getProgressSnapshot() {
        const rows = getDownloadRows();
        const downloadedValues = rows
            .map(getDownloadedBytes)
            .filter((bytes) => typeof bytes === 'number' && Number.isFinite(bytes));

        if (!rows.length || !downloadedValues.length) {
            return {
                rows,
                downloadedBytes: null
            };
        }

        return {
            rows,
            downloadedBytes: downloadedValues.reduce((sum, bytes) => sum + bytes, 0)
        };
    }

    function getStallTrigger() {
        const snapshot = getProgressSnapshot();
        STATE.lastDownloadedBytes = snapshot.downloadedBytes;

        if (!snapshot.rows.length || snapshot.downloadedBytes === null) {
            STATE.lastProgressAt = Date.now();
            return null;
        }

        const previousBytes = STATE.previousDownloadedBytes;
        if (previousBytes === undefined || previousBytes === null) {
            STATE.previousDownloadedBytes = snapshot.downloadedBytes;
            STATE.lastProgressAt = Date.now();
            return null;
        }

        if (snapshot.downloadedBytes > previousBytes) {
            STATE.previousDownloadedBytes = snapshot.downloadedBytes;
            STATE.lastProgressAt = Date.now();
            return null;
        }

        if (snapshot.downloadedBytes < previousBytes) {
            STATE.previousDownloadedBytes = snapshot.downloadedBytes;
            STATE.lastProgressAt = Date.now();
            return null;
        }

        const stalledMs = Date.now() - STATE.lastProgressAt;
        if (stalledMs < CONFIG.stallThresholdMs) {
            return null;
        }

        if (!findActionButton('pause')) {
            return null;
        }

        return {
            type: 'stall',
            rows: snapshot.rows,
            stalledMs,
            downloadedBytes: snapshot.downloadedBytes
        };
    }

    function getButtonsInTransferUi() {
        const buttons = new Set();

        getTransferRoots().forEach((root) => {
            root.querySelectorAll('button, [role="button"]').forEach((button) => buttons.add(button));
        });

        return Array.from(buttons);
    }

    function findActionButton(kind) {
        const pauseText = [/全部暂停/i, /暂停全部/i, /\bpause all\b/i];
        const resumeText = [/全部继续/i, /继续全部/i, /全部恢复/i, /恢复全部/i, /\bresume all\b/i];

        const definitions = {
            pause: {
                selectors: [
                    'button.transfer-state-btn.transfer-pause-icon',
                    'button.transfer-pause-icon',
                    'button[aria-label*="Pause" i]',
                    'button[title*="Pause" i]'
                ],
                textPatterns: pauseText
            },
            resume: {
                selectors: [
                    'button.transfer-state-btn.transfer-resume-icon',
                    'button.transfer-resume-icon',
                    'button[aria-label*="Resume" i]',
                    'button[title*="Resume" i]'
                ],
                textPatterns: resumeText
            }
        };

        const definition = definitions[kind];
        const candidates = new Set();

        definition.selectors.forEach((selector) => {
            document.querySelectorAll(selector).forEach((element) => candidates.add(element));
        });

        getButtonsInTransferUi().forEach((button) => {
            if (hasAnyText(getElementSearchText(button), definition.textPatterns)) {
                candidates.add(button);
            }
        });

        return Array.from(candidates).find(isUsableElement) || null;
    }

    async function waitForActionButton(kind, timeoutMs) {
        const startedAt = Date.now();

        while (Date.now() - startedAt <= timeoutMs) {
            const button = findActionButton(kind);
            if (button) {
                return button;
            }
            await sleep(250);
        }

        return null;
    }

    function clickElement(element) {
        element.scrollIntoView({ block: 'center', inline: 'center' });

        const rect = element.getBoundingClientRect();
        const eventOptions = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
            button: 0
        };

        try {
            element.dispatchEvent(new PointerEvent('pointerdown', { ...eventOptions, pointerType: 'mouse' }));
            element.dispatchEvent(new PointerEvent('pointerup', { ...eventOptions, pointerType: 'mouse' }));
        }
        catch (error) {
            log('PointerEvent 不可用，退回 MouseEvent', error);
        }

        element.dispatchEvent(new MouseEvent('mousedown', eventOptions));
        element.dispatchEvent(new MouseEvent('mouseup', eventOptions));
        element.click();
    }

    function ensureBadge() {
        let badge = document.getElementById('mega-freeze-auto-resume-badge');
        if (badge) {
            return badge;
        }

        badge = document.createElement('button');
        badge.id = 'mega-freeze-auto-resume-badge';
        badge.type = 'button';
        badge.title = '点击启用/暂停 MEGA 下载冻结和停滞自动恢复';
        badge.style.cssText = [
            'position:fixed',
            'right:16px',
            'bottom:16px',
            'z-index:2147483647',
            'padding:7px 10px',
            'border:1px solid rgba(255,255,255,.22)',
            'border-radius:6px',
            'background:rgba(22,25,28,.92)',
            'color:#fff',
            'font:12px/1.4 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
            'box-shadow:0 6px 20px rgba(0,0,0,.35)',
            'cursor:pointer',
            'max-width:320px',
            'white-space:normal',
            'text-align:left'
        ].join(';');

        badge.addEventListener('click', () => {
            STATE.enabled = !STATE.enabled;
            setStatus(STATE.enabled ? '已启用，等待冻结或停滞' : '已暂停监控');
        });

        document.body.appendChild(badge);
        return badge;
    }

    function setStatus(message) {
        STATE.lastMessage = message;
        const badge = ensureBadge();
        badge.textContent = `MEGA 下载监控：${message}`;
        log(message);
    }

    function describeTrigger(trigger) {
        if (trigger.type === 'frozen') {
            return `检测到 ${trigger.rows.length} 个冻结任务`;
        }

        return `已下载数据 ${Math.round(trigger.stalledMs / 1000)} 秒没有增长`;
    }

    async function runPauseResumeCycle(trigger) {
        STATE.cycleRunning = true;
        STATE.lastCycleAt = Date.now();
        STATE.frozenCount = trigger.type === 'frozen' ? trigger.rows.length : STATE.frozenCount;

        try {
            setStatus(`${describeTrigger(trigger)}，准备全部暂停`);

            const pauseButton = await waitForActionButton('pause', 3000);
            const resumeButtonBeforePause = pauseButton ? null : await waitForActionButton('resume', 500);

            if (pauseButton) {
                clickElement(pauseButton);
                setStatus(`已全部暂停，${CONFIG.resumeDelayMs / 1000} 秒后继续`);
            }
            else if (resumeButtonBeforePause) {
                setStatus(`当前已是暂停状态，${CONFIG.resumeDelayMs / 1000} 秒后继续`);
            }
            else {
                throw new Error('没有找到“全部暂停/全部继续”按钮，请确认 MEGA 传输面板处于打开状态。');
            }

            await sleep(CONFIG.resumeDelayMs);

            const resumeButton = await waitForActionButton('resume', 4000);
            if (!resumeButton) {
                throw new Error('暂停后没有找到“全部继续”按钮。');
            }

            clickElement(resumeButton);
            STATE.cycles += 1;
            if (trigger.type === 'stall') {
                STATE.stalledCycles += 1;
            }
            STATE.lastCycleAt = Date.now();
            STATE.previousDownloadedBytes = null;
            STATE.lastProgressAt = Date.now();
            setStatus(`已全部继续，本页已处理 ${STATE.cycles} 次`);
        }
        catch (error) {
            STATE.errors += 1;
            console.error('[MEGA 下载冻结自动恢复]', error);
            setStatus(`执行失败：${error.message}`);
        }
        finally {
            await sleep(CONFIG.postCycleCooldownMs);
            STATE.cycleRunning = false;
        }
    }

    function scan(reason) {
        if (!STATE.enabled || STATE.cycleRunning || !document.body) {
            return;
        }

        const frozenRows = findFrozenDownloadRows();
        const frozenTrigger = frozenRows.length ? { type: 'frozen', rows: frozenRows } : null;
        const stallTrigger = frozenTrigger ? null : getStallTrigger();
        const trigger = frozenTrigger || stallTrigger;

        STATE.frozenCount = frozenRows.length;

        if (!trigger) {
            if (!STATE.lastMessage || /^检测到|^已下载|^已全部|^执行失败/.test(STATE.lastMessage)) {
                setStatus('等待冻结或停滞');
            }
            return;
        }

        if (Date.now() - STATE.lastCycleAt < CONFIG.postCycleCooldownMs) {
            return;
        }

        log('触发原因:', reason);
        runPauseResumeCycle(trigger);
    }

    let scheduledScan = 0;

    function scheduleScan(reason) {
        if (scheduledScan) {
            return;
        }

        scheduledScan = window.setTimeout(() => {
            scheduledScan = 0;
            scan(reason);
        }, 200);
    }

    function start() {
        if (!document.body) {
            window.setTimeout(start, 250);
            return;
        }

        setStatus('等待冻结或停滞');
        window.setInterval(() => scan('interval'), CONFIG.scanIntervalMs);

        const observer = new MutationObserver(() => scheduleScan('mutation'));
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'aria-hidden']
        });

        window.__megaFreezeAutoResume = {
            config: CONFIG,
            state: STATE,
            scan: () => scan('manual'),
            pause: () => {
                STATE.enabled = false;
                setStatus('已暂停监控');
            },
            resume: () => {
                STATE.enabled = true;
                setStatus('已启用，等待冻结或停滞');
                scan('manual-resume');
            }
        };
    }

    start();
})();
