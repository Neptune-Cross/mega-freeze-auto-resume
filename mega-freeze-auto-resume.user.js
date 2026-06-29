// ==UserScript==
// @name         MEGA 下载冻结自动暂停恢复
// @namespace    local.codex.mega
// @version      0.3.0
// @description  检测到 MEGA 下载冻结或无进度时，自动全部暂停，等待后继续；恢复后先给停滞检测 10 秒宽限。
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
        resumeStallGraceMs: 10000,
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
        stallGraceUntil: 0,
        transferRunState: 'unknown',
        pausedSince: 0,
        stalledCycles: 0,
        cycles: 0,
        errors: 0
    };

    const STATUS_WORDS = [/冻结/i, /\bfrozen\b/i];
    const PAUSE_TEXT = [/全部暂停/i, /暂停全部/i, /\bpause all\b/i];
    const RESUME_TEXT = [/全部继续/i, /继续全部/i, /全部恢复/i, /恢复全部/i, /\bresume all\b/i];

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

    function setProgressBaseline(snapshot) {
        const currentBytes = snapshot ? snapshot.downloadedBytes : null;
        STATE.previousDownloadedBytes = typeof currentBytes === 'number' ? currentBytes : null;
        STATE.lastDownloadedBytes = STATE.previousDownloadedBytes;
        STATE.lastProgressAt = Date.now();
    }

    function getStallTrigger(snapshot) {
        STATE.lastDownloadedBytes = snapshot.downloadedBytes;

        if (!snapshot.rows.length || snapshot.downloadedBytes === null) {
            setProgressBaseline(snapshot);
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
        if (Date.now() < STATE.stallGraceUntil) {
            return null;
        }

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

    function getPausedTrigger(snapshot) {
        if (STATE.transferRunState !== 'paused' || !STATE.stallGraceUntil) {
            return null;
        }

        const now = Date.now();
        if (now < STATE.stallGraceUntil) {
            return null;
        }

        return {
            type: 'paused',
            rows: snapshot.rows,
            stalledMs: now - (STATE.stallGraceUntil - CONFIG.resumeStallGraceMs),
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

    function getActionSelectors(kind) {
        const definitions = {
            pause: [
                'button.transfer-state-btn.transfer-pause-icon',
                'button.transfer-pause-icon',
                'button[aria-label*="Pause" i]',
                'button[title*="Pause" i]'
            ],
            resume: [
                'button.transfer-state-btn.transfer-resume-icon',
                'button.transfer-resume-icon',
                'button[aria-label*="Resume" i]',
                'button[title*="Resume" i]'
            ]
        };

        return definitions[kind] || [];
    }

    function getActionTextPatterns(kind) {
        return kind === 'resume' ? RESUME_TEXT : PAUSE_TEXT;
    }

    function isActionButtonElement(kind, element) {
        if (!element) {
            return false;
        }

        if (getActionSelectors(kind).some((selector) => element.matches(selector))) {
            return true;
        }

        return hasAnyText(getElementSearchText(element), getActionTextPatterns(kind));
    }

    function findActionButton(kind) {
        const candidates = new Set();

        getActionSelectors(kind).forEach((selector) => {
            document.querySelectorAll(selector).forEach((element) => candidates.add(element));
        });

        getButtonsInTransferUi().forEach((button) => {
            if (isActionButtonElement(kind, button)) {
                candidates.add(button);
            }
        });

        return Array.from(candidates).find(isUsableElement) || null;
    }

    function getTransferRunState() {
        const pauseButton = findActionButton('pause');
        const resumeButton = findActionButton('resume');

        if (pauseButton && !resumeButton) {
            return 'running';
        }

        if (resumeButton && !pauseButton) {
            return 'paused';
        }

        if (pauseButton) {
            return 'running';
        }

        if (resumeButton) {
            return 'paused';
        }

        return 'unknown';
    }

    function startResumeStallGrace(reason, snapshot) {
        STATE.stallGraceUntil = Date.now() + CONFIG.resumeStallGraceMs;
        setProgressBaseline(snapshot);
        log(reason);
    }

    function observeTransferRunState(snapshot) {
        const currentState = getTransferRunState();
        const previousState = STATE.transferRunState;

        if (currentState === 'unknown') {
            return currentState;
        }

        STATE.transferRunState = currentState;

        if (currentState === 'paused' && previousState !== 'paused') {
            STATE.pausedSince = Date.now();
            if (getStallGraceRemainingMs() <= 0) {
                STATE.stallGraceUntil = 0;
            }
        }

        if (currentState === 'running') {
            STATE.pausedSince = 0;
        }

        if (previousState === 'paused' && currentState === 'running') {
            startResumeStallGrace('检测到从暂停状态恢复', snapshot);
        }

        return currentState;
    }

    function getStallGraceRemainingMs() {
        return Math.max(0, STATE.stallGraceUntil - Date.now());
    }

    function handlePotentialManualResumeClick(event) {
        const button = event.target && event.target.closest
            ? event.target.closest('button, [role="button"]')
            : null;

        if (!button || !isActionButtonElement('resume', button)) {
            return;
        }

        window.setTimeout(() => {
            STATE.transferRunState = getTransferRunState();
            startResumeStallGrace('检测到手动点击全部继续', getProgressSnapshot());
            scheduleScan('manual-resume-click');
        }, 300);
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

        if (trigger.type === 'paused') {
            return `恢复后仍处于暂停状态`;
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
                STATE.transferRunState = 'paused';
                setStatus(`已全部暂停，${CONFIG.resumeDelayMs / 1000} 秒后继续`);
            }
            else if (resumeButtonBeforePause) {
                STATE.transferRunState = 'paused';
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
            STATE.transferRunState = 'running';
            STATE.cycles += 1;
            if (trigger.type === 'stall') {
                STATE.stalledCycles += 1;
            }
            STATE.lastCycleAt = Date.now();
            startResumeStallGrace('脚本已执行全部继续', getProgressSnapshot());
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

        const snapshot = getProgressSnapshot();
        observeTransferRunState(snapshot);

        const frozenRows = findFrozenDownloadRows();
        const frozenTrigger = frozenRows.length ? { type: 'frozen', rows: frozenRows } : null;
        const pausedTrigger = frozenTrigger ? null : getPausedTrigger(snapshot);
        const stallTrigger = frozenTrigger || pausedTrigger ? null : getStallTrigger(snapshot);
        const trigger = frozenTrigger || pausedTrigger || stallTrigger;

        STATE.frozenCount = frozenRows.length;

        if (!trigger) {
            const graceRemainingMs = getStallGraceRemainingMs();
            if (graceRemainingMs > 0 && STATE.transferRunState !== 'unknown') {
                setStatus(`刚恢复，停滞检测 ${Math.ceil(graceRemainingMs / 1000)} 秒后恢复`);
                return;
            }

            if (!STATE.lastMessage || /^检测到|^已下载|^已全部|^执行失败|^刚恢复/.test(STATE.lastMessage)) {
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
        document.addEventListener('click', handlePotentialManualResumeClick, true);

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
