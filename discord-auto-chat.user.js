// ==UserScript==
// @name         Auto Chat Discord
// @namespace    http://tampermonkey.net/
// @version      2.0
// @author       @thancel (https://github.com/thancel)
// @description  Automated Discord Web message scheduler with draggable macOS-style UI, sequential multi-task queue, live countdown, and persistent settings
// @match        https://discord.com/channels/*
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEY = 'discord_autochat_settings_v3';
    const LEGACY_STORAGE_KEY = 'discord_autochat_settings_v2';
    const TASK_TRANSITION_GAP_MS = 1000;
    const VIEWPORT_MARGIN = 8;

    function createTask(overrides = {}, index = 0) {
        const rawMode = overrides.multiMode;
        const rawRepeat = overrides.repeatMode;
        const rawBatchGap = Number(overrides.batchGapSec);
        const rawInterval = Number(overrides.intervalSec);
        const rawRand = Number(overrides.randomDelaySec);
        const rawCount = Number(overrides.repeatCount);
        const rawDur = Number(overrides.repeatDurationMin);

        return {
            id: typeof overrides.id === 'string' && overrides.id
                ? overrides.id
                : `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            name: typeof overrides.name === 'string' && overrides.name.trim()
                ? overrides.name.trim()
                : `Task ${index + 1}`,
            messagesText: typeof overrides.messagesText === 'string' ? overrides.messagesText : '',
            multiMode: ['sequence', 'batch', 'random'].includes(rawMode) ? rawMode : 'sequence',
            batchGapSec: Number.isFinite(rawBatchGap) && rawBatchGap >= 0.5 ? rawBatchGap : 1.5,
            intervalSec: Number.isFinite(rawInterval) && rawInterval >= 1 ? rawInterval : 30,
            randomDelaySec: Number.isFinite(rawRand) && rawRand >= 0 ? rawRand : 2,
            repeatMode: ['endless', 'count', 'duration'].includes(rawRepeat) ? rawRepeat : 'duration',
            repeatCount: Number.isFinite(rawCount) && rawCount >= 1 ? Math.floor(rawCount) : 10,
            repeatDurationMin: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 5
        };
    }

    function normalizeTasks(rawTasks) {
        const list = Array.isArray(rawTasks) && rawTasks.length > 0
            ? rawTasks
            : [createTask({ name: 'Task 1', repeatMode: 'endless' }, 0)];

        const convertedNames = [];
        const normalized = list.map((item, idx) => {
            const task = createTask(item || {}, idx);
            const isLast = idx === list.length - 1;
            if (!isLast && task.repeatMode === 'endless') {
                task.repeatMode = 'duration';
                if (!Number.isFinite(task.repeatDurationMin) || task.repeatDurationMin <= 0) {
                    task.repeatDurationMin = 5;
                }
                convertedNames.push(task.name);
            }
            return task;
        });

        return { tasks: normalized, convertedNames };
    }

    function safeGetValue(key, fallback = null) {
        try {
            if (typeof GM_getValue === 'function') {
                return GM_getValue(key, fallback);
            }
        } catch (err) {
            console.warn('[AutoChat] GM_getValue failed:', err);
        }
        return fallback;
    }

    function safeSetValue(key, value) {
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(key, value);
            }
        } catch (err) {
            console.warn('[AutoChat] GM_setValue failed:', err);
        }
    }

    function loadState() {
        const defaultUi = { viewMode: 'full', x: null, y: null };
        try {
            const rawV3 = safeGetValue(STORAGE_KEY, null);
            if (rawV3) {
                const parsed = typeof rawV3 === 'string' ? JSON.parse(rawV3) : rawV3;
                const { tasks } = normalizeTasks(parsed && parsed.tasks);
                const uiRaw = (parsed && parsed.ui) || {};
                const ui = {
                    viewMode: ['full', 'minimized', 'hidden'].includes(uiRaw.viewMode) ? uiRaw.viewMode : 'full',
                    x: typeof uiRaw.x === 'number' && Number.isFinite(uiRaw.x) ? uiRaw.x : null,
                    y: typeof uiRaw.y === 'number' && Number.isFinite(uiRaw.y) ? uiRaw.y : null
                };
                return { tasks, ui };
            }

            const rawV2 = safeGetValue(LEGACY_STORAGE_KEY, null);
            if (rawV2) {
                const legacy = typeof rawV2 === 'string' ? JSON.parse(rawV2) : rawV2;
                if (legacy && typeof legacy === 'object') {
                    if (!legacy.messagesText && legacy.message) {
                        legacy.messagesText = legacy.message;
                    }
                    const migratedTask = createTask({ ...legacy, name: 'Task 1' }, 0);
                    return { tasks: [migratedTask], ui: defaultUi };
                }
            }
        } catch (err) {
            console.warn('[AutoChat] Failed to load state, using defaults:', err);
        }

        return {
            tasks: [createTask({ name: 'Task 1', repeatMode: 'endless' }, 0)],
            ui: defaultUi
        };
    }

    function saveState() {
        const { tasks } = normalizeTasks(state.tasks);
        state.tasks = tasks;
        safeSetValue(STORAGE_KEY, JSON.stringify(state));
    }

    const state = loadState();
    let selectedTaskId = state.tasks[0].id;

    // === RUNTIME EXECUTION STATE ===
    let isRunning = false;
    let runToken = 0;
    let taskToken = 0;
    let activeTaskIndex = -1;
    let completedTaskIndices = new Set();
    let timerId = null;
    let countdownId = null;
    let endTimerId = null;
    let transitionTimerId = null;
    let nextSendTime = 0;
    let sentCount = 0;
    let seqIndex = 0;
    let endTime = 0;
    let statusOverride = '';
    let lastRunResult = 'idle'; // 'idle' | 'running' | 'completed'

    function getMessageList(task) {
        return String((task && task.messagesText) || '')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function getChatInput() {
        return document.querySelector('div[role="textbox"][data-slate-editor="true"]')
            || document.querySelector('main div[role="textbox"]');
    }

    function placeCursorInside(el) {
        el.focus();
        const selection = document.getSelection();
        if (!selection) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
    }

    function sendSingleMessage(msg, token, tToken) {
        return new Promise((resolve) => {
            if (!isRunning || token !== runToken || tToken !== taskToken) {
                resolve(false);
                return;
            }

            const inputBox = getChatInput();
            if (!inputBox) {
                console.warn('[AutoChat] Chat input element not found. Ensure a channel is open.');
                resolve(false);
                return;
            }

            placeCursorInside(inputBox);

            setTimeout(() => {
                if (!isRunning || token !== runToken || tToken !== taskToken) {
                    resolve(false);
                    return;
                }

                try {
                    const dt = new DataTransfer();
                    dt.setData('text/plain', msg);
                    const pasteEvent = new ClipboardEvent('paste', {
                        clipboardData: dt,
                        bubbles: true,
                        cancelable: true
                    });
                    inputBox.dispatchEvent(pasteEvent);
                } catch {
                    // Fallback handled below
                }

                if (!inputBox.textContent.includes(msg)) {
                    try {
                        document.execCommand('insertText', false, msg);
                    } catch {
                        inputBox.textContent = msg;
                    }
                }

                setTimeout(() => {
                    if (!isRunning || token !== runToken || tToken !== taskToken) {
                        resolve(false);
                        return;
                    }

                    const enterEvent = {
                        key: 'Enter',
                        code: 'Enter',
                        keyCode: 13,
                        which: 13,
                        bubbles: true,
                        cancelable: true,
                        composed: true
                    };
                    inputBox.dispatchEvent(new KeyboardEvent('keydown', enterEvent));
                    inputBox.dispatchEvent(new KeyboardEvent('keypress', enterEvent));
                    inputBox.dispatchEvent(new KeyboardEvent('keyup', enterEvent));
                    console.log(`[AutoChat] [Task ${activeTaskIndex + 1}] Dispatched "${msg}" (cycle ${sentCount}) at ${new Date().toLocaleTimeString()}`);
                    resolve(true);
                }, 500);
            }, 200);
        });
    }

    async function runCycle(task, token, tToken) {
        const list = getMessageList(task);
        if (list.length === 0) {
            console.warn(`[AutoChat] Task "${task.name}" has an empty message queue.`);
            stopRun('idle');
            return false;
        }

        if (task.multiMode === 'batch') {
            const gapMs = Math.max(500, Number(task.batchGapSec) * 1000);
            for (let i = 0; i < list.length; i++) {
                if (!isRunning || token !== runToken || tToken !== taskToken) return false;
                await sendSingleMessage(list[i], token, tToken);
                if (i < list.length - 1 && isRunning && token === runToken && tToken === taskToken) {
                    await sleep(gapMs);
                }
            }
        } else if (task.multiMode === 'random') {
            const msg = list[Math.floor(Math.random() * list.length)];
            await sendSingleMessage(msg, token, tToken);
        } else {
            const msg = list[seqIndex % list.length];
            seqIndex = (seqIndex + 1) % list.length;
            await sendSingleMessage(msg, token, tToken);
        }

        return isRunning && token === runToken && tToken === taskToken;
    }

    function formatMMSS(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const s = String(totalSec % 60).padStart(2, '0');
        return `${m}:${s}`;
    }

    function clearAllTimers() {
        clearTimeout(timerId);
        clearTimeout(endTimerId);
        clearTimeout(transitionTimerId);
        clearInterval(countdownId);
        timerId = null;
        endTimerId = null;
        transitionTimerId = null;
        countdownId = null;
    }

    function stopRun(result = 'idle') {
        isRunning = false;
        runToken++;
        taskToken++;
        clearAllTimers();
        statusOverride = '';
        lastRunResult = result;
        if (result !== 'completed') {
            activeTaskIndex = -1;
            completedTaskIndices.clear();
        } else {
            activeTaskIndex = -1;
        }
        updateRuntimeUI();
        renderTaskList();
        syncEditorLockState();
        if (result === 'completed') {
            showNotice(`All ${state.tasks.length} task${state.tasks.length > 1 ? 's' : ''} completed.`, 'success');
        }
    }

    function finishCurrentTask(token, tToken) {
        if (!isRunning || token !== runToken || tToken !== taskToken) return;

        taskToken++;
        clearAllTimers();
        completedTaskIndices.add(activeTaskIndex);

        const nextIndex = activeTaskIndex + 1;
        if (nextIndex < state.tasks.length) {
            const nextTask = state.tasks[nextIndex];
            statusOverride = `Next: ${nextTask.name}...`;
            updateRuntimeUI();
            renderTaskList();

            transitionTimerId = setTimeout(() => {
                if (!isRunning || token !== runToken) return;
                startTaskAt(nextIndex, token);
            }, TASK_TRANSITION_GAP_MS);
        } else {
            stopRun('completed');
        }
    }

    function scheduleNext(task, token, tToken) {
        if (!isRunning || token !== runToken || tToken !== taskToken) return;

        if (task.repeatMode === 'count' && sentCount >= task.repeatCount) {
            finishCurrentTask(token, tToken);
            return;
        }

        if (task.repeatMode === 'duration' && Date.now() >= endTime) {
            finishCurrentTask(token, tToken);
            return;
        }

        clearTimeout(timerId);
        clearInterval(countdownId);

        const baseMs = Number(task.intervalSec) * 1000;
        const jitterMs = Math.floor(Math.random() * Number(task.randomDelaySec) * 1000);
        const delay = baseMs + jitterMs;

        if (task.repeatMode === 'duration' && Date.now() + delay >= endTime) {
            nextSendTime = endTime;
            statusOverride = '';
            updateRuntimeUI();
            countdownId = setInterval(() => {
                if (!isRunning || token !== runToken || tToken !== taskToken) return;
                updateRuntimeUI();
            }, 500);
            return;
        }

        nextSendTime = Date.now() + delay;
        statusOverride = '';
        updateRuntimeUI();
        countdownId = setInterval(() => {
            if (!isRunning || token !== runToken || tToken !== taskToken) return;
            updateRuntimeUI();
        }, 500);

        timerId = setTimeout(async () => {
            if (!isRunning || token !== runToken || tToken !== taskToken) return;
            clearInterval(countdownId);
            countdownId = null;
            sentCount++;
            statusOverride = `Task ${activeTaskIndex + 1}/${state.tasks.length} • Sending...`;
            updateRuntimeUI();

            const ok = await runCycle(task, token, tToken);
            if (ok) {
                scheduleNext(task, token, tToken);
            }
        }, delay);
    }

    async function startTaskAt(index, token) {
        if (!isRunning || token !== runToken) return;
        const task = state.tasks[index];
        if (!task) {
            stopRun('completed');
            return;
        }

        clearAllTimers();
        taskToken++;
        const tToken = taskToken;

        activeTaskIndex = index;
        sentCount = 1;
        seqIndex = 0;
        endTime = 0;
        nextSendTime = 0;

        if (task.repeatMode === 'duration') {
            const durationMs = Number(task.repeatDurationMin) * 60 * 1000;
            endTime = Date.now() + durationMs;
            endTimerId = setTimeout(() => {
                finishCurrentTask(token, tToken);
            }, durationMs);
        }

        statusOverride = `Task ${index + 1}/${state.tasks.length} • Sending...`;
        updateRuntimeUI();
        renderTaskList();

        const ok = await runCycle(task, token, tToken);
        if (ok) {
            scheduleNext(task, token, tToken);
        }
    }

    function validateTask(task, idx, total) {
        const lines = getMessageList(task);
        if (lines.length === 0) {
            return `${task.name}: enter at least 1 message.`;
        }
        if (task.multiMode === 'batch' && (!Number.isFinite(Number(task.batchGapSec)) || Number(task.batchGapSec) < 0.5)) {
            return `${task.name}: batch delay must be at least 0.5s.`;
        }
        if (!Number.isFinite(Number(task.intervalSec)) || Number(task.intervalSec) < 1) {
            return `${task.name}: interval must be at least 1s.`;
        }
        if (!Number.isFinite(Number(task.randomDelaySec)) || Number(task.randomDelaySec) < 0) {
            return `${task.name}: random jitter cannot be negative.`;
        }
        const isLast = idx === total - 1;
        if (!isLast && task.repeatMode === 'endless') {
            return `${task.name}: only the last task can use Continuous mode.`;
        }
        if (task.repeatMode === 'count' && (!Number.isFinite(Number(task.repeatCount)) || Number(task.repeatCount) < 1)) {
            return `${task.name}: repeat count must be at least 1.`;
        }
        if (task.repeatMode === 'duration' && (!Number.isFinite(Number(task.repeatDurationMin)) || Number(task.repeatDurationMin) <= 0)) {
            return `${task.name}: duration must be greater than 0 min.`;
        }
        return null;
    }

    function startRun() {
        const committed = commitEditorChanges({ showSuccess: false });
        if (!committed) {
            if (state.ui.viewMode !== 'full') setViewMode('full');
            return;
        }

        for (let i = 0; i < state.tasks.length; i++) {
            const err = validateTask(state.tasks[i], i, state.tasks.length);
            if (err) {
                selectedTaskId = state.tasks[i].id;
                if (state.ui.viewMode !== 'full') setViewMode('full');
                renderTaskList();
                syncEditorFromSelectedTask();
                showNotice(err, 'error');
                return;
            }
        }

        hideNotice();
        isRunning = true;
        lastRunResult = 'running';
        completedTaskIndices.clear();
        runToken++;
        const token = runToken;

        syncEditorLockState();
        startTaskAt(0, token);
    }

    function toggleRun() {
        if (isRunning) {
            stopRun('idle');
        } else {
            startRun();
        }
    }

    // === STYLES ===
    const STYLE_ID = 'ac-macos-styles';
    if (!document.getElementById(STYLE_ID)) {
        const styleEl = document.createElement('style');
        styleEl.id = STYLE_ID;
        styleEl.textContent = `
            #ac-root {
                position: fixed;
                z-index: 999999;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
                color: #e2e8f0;
                user-select: none;
                line-height: 1.35;
            }
            #ac-root * {
                box-sizing: border-box;
            }
            #ac-root .ac-window {
                width: 326px;
                background: #0f1624;
                border: 1px solid rgba(148, 163, 184, 0.18);
                border-radius: 12px;
                box-shadow: 0 18px 42px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(15, 23, 42, 0.7) inset;
                overflow: hidden;
                display: flex;
                flex-direction: column;
                transition: width 0.16s ease;
            }
            #ac-root.ac-minimized .ac-window {
                width: 268px;
            }
            #ac-root.ac-hidden .ac-window {
                display: none;
            }
            #ac-root .ac-titlebar {
                height: 36px;
                padding: 0 12px;
                background: #0b111e;
                border-bottom: 1px solid rgba(148, 163, 184, 0.12);
                display: flex;
                align-items: center;
                justify-content: space-between;
                cursor: default;
                touch-action: none;
            }
            #ac-root .ac-titlebar.ac-dragging,
            body.ac-is-dragging,
            body.ac-is-dragging * {
                cursor: grabbing !important;
            }
            #ac-root .ac-lights {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            #ac-root .ac-dot-btn {
                width: 12px;
                height: 12px;
                border-radius: 50%;
                border: none;
                padding: 0;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 9px;
                font-weight: 800;
                line-height: 1;
                color: transparent;
                transition: filter 0.12s ease, color 0.12s ease, transform 0.1s ease;
            }
            #ac-root .ac-lights:hover .ac-dot-btn {
                color: rgba(15, 23, 42, 0.78);
            }
            #ac-root .ac-dot-btn:active {
                transform: scale(0.9);
            }
            #ac-root .ac-dot-red {
                background: #ff5f56;
                box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.25);
            }
            #ac-root .ac-dot-yellow {
                background: #ffbd2e;
                box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.25);
            }
            #ac-root .ac-dot-green {
                background: #27c93f;
                box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.25);
            }
            #ac-root .ac-title-right {
                display: flex;
                align-items: center;
                gap: 7px;
                pointer-events: none;
            }
            #ac-root .ac-title-text {
                font-size: 12px;
                font-weight: 600;
                color: #cbd5e1;
                letter-spacing: 0.2px;
            }
            #ac-root .ac-live-dot {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: #64748b;
                flex-shrink: 0;
            }
            #ac-root .ac-live-dot.running {
                background: #22c55e;
                box-shadow: 0 0 8px rgba(34, 197, 94, 0.85);
                animation: ac-pulse 1.5s infinite;
            }
            #ac-root .ac-live-dot.completed {
                background: #38bdf8;
            }
            @keyframes ac-pulse {
                0%, 100% { opacity: 1; transform: scale(1); }
                50% { opacity: 0.45; transform: scale(0.85); }
            }
            #ac-root .ac-status-bar {
                padding: 10px 12px;
                background: #131c2e;
                border-bottom: 1px solid rgba(148, 163, 184, 0.1);
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            #ac-root.ac-minimized .ac-status-bar {
                border-bottom: none;
            }
            #ac-root .ac-status-info {
                min-width: 0;
                flex: 1;
            }
            #ac-root .ac-status-main {
                font-size: 11.5px;
                font-weight: 600;
                color: #f1f5f9;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #ac-root .ac-status-sub {
                font-size: 10.5px;
                color: #94a3b8;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                margin-top: 1px;
            }
            #ac-root .ac-btn-run {
                padding: 6px 12px;
                border-radius: 7px;
                border: none;
                font-size: 11.5px;
                font-weight: 700;
                color: #fff;
                cursor: pointer;
                background: #16a34a;
                flex-shrink: 0;
                transition: background 0.15s ease, transform 0.1s ease;
            }
            #ac-root .ac-btn-run:hover {
                background: #15803d;
            }
            #ac-root .ac-btn-run.running {
                background: #dc2626;
            }
            #ac-root .ac-btn-run.running:hover {
                background: #b91c1c;
            }
            #ac-root .ac-body {
                padding: 10px 12px 12px;
                max-height: 72vh;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 10px;
            }
            #ac-root.ac-minimized .ac-body {
                display: none;
            }
            #ac-root .ac-body::-webkit-scrollbar,
            #ac-root .ac-task-list::-webkit-scrollbar {
                width: 6px;
            }
            #ac-root .ac-body::-webkit-scrollbar-thumb,
            #ac-root .ac-task-list::-webkit-scrollbar-thumb {
                background: rgba(148, 163, 184, 0.25);
                border-radius: 999px;
            }
            #ac-root .ac-section-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 6px;
            }
            #ac-root .ac-section-label {
                font-size: 10.5px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.6px;
                color: #94a3b8;
            }
            #ac-root .ac-btn-add {
                padding: 3px 8px;
                border-radius: 6px;
                border: 1px solid rgba(99, 102, 241, 0.45);
                background: rgba(99, 102, 241, 0.15);
                color: #a5b4fc;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                transition: background 0.12s ease;
            }
            #ac-root .ac-btn-add:hover:not(:disabled) {
                background: rgba(99, 102, 241, 0.28);
            }
            #ac-root .ac-btn-add:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            #ac-root .ac-task-list {
                display: flex;
                flex-direction: column;
                gap: 5px;
                max-height: 142px;
                overflow-y: auto;
            }
            #ac-root .ac-task-item {
                display: flex;
                align-items: center;
                gap: 7px;
                padding: 6px 8px;
                border-radius: 8px;
                background: #141d2f;
                border: 1px solid rgba(148, 163, 184, 0.12);
                cursor: pointer;
                transition: border-color 0.12s ease, background 0.12s ease;
            }
            #ac-root .ac-task-item:hover {
                border-color: rgba(148, 163, 184, 0.28);
            }
            #ac-root .ac-task-item.selected {
                background: #18233a;
                border-color: #6366f1;
            }
            #ac-root .ac-task-item.active-run {
                border-color: #22c55e;
                background: rgba(22, 163, 74, 0.13);
            }
            #ac-root .ac-task-idx {
                width: 19px;
                height: 19px;
                border-radius: 5px;
                background: #0b111e;
                color: #94a3b8;
                font-size: 10.5px;
                font-weight: 700;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
            }
            #ac-root .ac-task-item.active-run .ac-task-idx {
                background: #16a34a;
                color: #fff;
            }
            #ac-root .ac-task-item.done-run .ac-task-idx {
                background: #0284c7;
                color: #fff;
            }
            #ac-root .ac-task-meta {
                flex: 1;
                min-width: 0;
            }
            #ac-root .ac-task-name {
                font-size: 12px;
                font-weight: 600;
                color: #f1f5f9;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #ac-root .ac-task-pill {
                font-size: 10px;
                font-weight: 600;
                padding: 2px 6px;
                border-radius: 999px;
                background: rgba(148, 163, 184, 0.14);
                color: #cbd5e1;
                flex-shrink: 0;
            }
            #ac-root .ac-task-pill.endless {
                background: rgba(99, 102, 241, 0.2);
                color: #c7d2fe;
            }
            #ac-root .ac-task-actions {
                display: flex;
                align-items: center;
                gap: 2px;
                flex-shrink: 0;
            }
            #ac-root .ac-icon-btn {
                width: 20px;
                height: 20px;
                border-radius: 5px;
                border: none;
                background: transparent;
                color: #94a3b8;
                font-size: 11px;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
            }
            #ac-root .ac-icon-btn:hover:not(:disabled) {
                background: rgba(148, 163, 184, 0.18);
                color: #f8fafc;
            }
            #ac-root .ac-icon-btn.danger:hover:not(:disabled) {
                background: rgba(239, 68, 68, 0.22);
                color: #fca5a5;
            }
            #ac-root .ac-icon-btn:disabled {
                opacity: 0.3;
                cursor: not-allowed;
            }
            #ac-root .ac-divider {
                height: 1px;
                background: rgba(148, 163, 184, 0.12);
            }
            #ac-root .ac-editor {
                display: flex;
                flex-direction: column;
                gap: 7px;
            }
            #ac-root .ac-field label {
                display: block;
                font-size: 11px;
                color: #94a3b8;
                margin-bottom: 3px;
                font-weight: 500;
            }
            #ac-root .ac-input,
            #ac-root .ac-select,
            #ac-root .ac-textarea {
                width: 100%;
                padding: 6px 8px;
                border-radius: 7px;
                border: 1px solid rgba(148, 163, 184, 0.18);
                background: #0a101d;
                color: #f1f5f9;
                font-family: inherit;
                font-size: 12px;
                outline: none;
                user-select: text;
                transition: border-color 0.12s ease;
            }
            #ac-root .ac-input:focus,
            #ac-root .ac-select:focus,
            #ac-root .ac-textarea:focus {
                border-color: #6366f1;
            }
            #ac-root .ac-input:disabled,
            #ac-root .ac-select:disabled,
            #ac-root .ac-textarea:disabled {
                opacity: 0.6;
                cursor: not-allowed;
            }
            #ac-root .ac-textarea {
                resize: vertical;
                min-height: 62px;
            }
            #ac-root .ac-grid-2 {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 8px;
            }
            #ac-root .ac-hint {
                font-size: 10.5px;
                color: #64748b;
                margin-top: 2px;
            }
            #ac-root .ac-notice {
                display: none;
                padding: 6px 8px;
                border-radius: 7px;
                font-size: 11px;
                line-height: 1.35;
            }
            #ac-root .ac-notice.show {
                display: block;
            }
            #ac-root .ac-notice.error {
                background: rgba(239, 68, 68, 0.16);
                border: 1px solid rgba(239, 68, 68, 0.35);
                color: #fca5a5;
            }
            #ac-root .ac-notice.info {
                background: rgba(245, 158, 11, 0.15);
                border: 1px solid rgba(245, 158, 11, 0.35);
                color: #fcd34d;
            }
            #ac-root .ac-notice.success {
                background: rgba(34, 197, 94, 0.15);
                border: 1px solid rgba(34, 197, 94, 0.35);
                color: #86efac;
            }
            #ac-root .ac-btn-save {
                width: 100%;
                padding: 7px;
                border-radius: 7px;
                border: none;
                background: #5865f2;
                color: #fff;
                font-size: 12px;
                font-weight: 700;
                cursor: pointer;
                transition: background 0.15s ease;
            }
            #ac-root .ac-btn-save:hover:not(:disabled) {
                background: #4752c4;
            }
            #ac-root .ac-btn-save:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            #ac-root .ac-launcher {
                display: none;
                align-items: center;
                gap: 8px;
                padding: 8px 12px;
                background: #0b111e;
                border: 1px solid rgba(148, 163, 184, 0.24);
                border-radius: 999px;
                box-shadow: 0 10px 26px rgba(0, 0, 0, 0.5);
                cursor: default;
                touch-action: none;
            }
            #ac-root.ac-hidden .ac-launcher {
                display: inline-flex;
            }
            #ac-root .ac-launcher.ac-dragging {
                cursor: grabbing;
            }
            #ac-root .ac-launcher-dots {
                display: inline-flex;
                gap: 4px;
            }
            #ac-root .ac-launcher-dots span {
                width: 7px;
                height: 7px;
                border-radius: 50%;
            }
            #ac-root .ac-launcher-text {
                font-size: 11.5px;
                font-weight: 600;
                color: #e2e8f0;
                white-space: nowrap;
            }
        `;
        document.head.appendChild(styleEl);
    }

    // === DOM STRUCTURE ===
    const root = document.createElement('div');
    root.id = 'ac-root';
    root.innerHTML = `
        <div class="ac-window">
            <div class="ac-titlebar" id="ac-drag-handle" title="Drag to move">
                <div class="ac-lights">
                    <button type="button" class="ac-dot-btn ac-dot-red" id="ac-btn-hide" title="Hide to mini button">&times;</button>
                    <button type="button" class="ac-dot-btn ac-dot-yellow" id="ac-btn-min" title="Minimize to compact bar">&minus;</button>
                    <button type="button" class="ac-dot-btn ac-dot-green" id="ac-btn-expand" title="Expand full view">+</button>
                </div>
                <div class="ac-title-right">
                    <span class="ac-title-text">Auto Chat</span>
                    <span class="ac-live-dot" id="ac-live-dot"></span>
                </div>
            </div>

            <div class="ac-status-bar">
                <div class="ac-status-info">
                    <div class="ac-status-main" id="ac-status-main">Idle</div>
                    <div class="ac-status-sub" id="ac-status-sub">1 task ready</div>
                </div>
                <button type="button" class="ac-btn-run" id="ac-btn-run">Start</button>
            </div>

            <div class="ac-body">
                <div>
                    <div class="ac-section-head">
                        <span class="ac-section-label" id="ac-task-count-label">Task Queue (1)</span>
                        <button type="button" class="ac-btn-add" id="ac-btn-add">+ Add Task</button>
                    </div>
                    <div class="ac-task-list" id="ac-task-list"></div>
                </div>

                <div class="ac-divider"></div>

                <div class="ac-editor">
                    <div class="ac-section-head" style="margin-bottom:0;">
                        <span class="ac-section-label" id="ac-editor-title">Edit Task 1</span>
                        <span class="ac-hint" id="ac-editor-role" style="margin:0;">Last task (Continuous allowed)</span>
                    </div>

                    <div class="ac-field">
                        <label for="ac-task-name">Task Name</label>
                        <input id="ac-task-name" class="ac-input" type="text" placeholder="Task 1" maxlength="40">
                    </div>

                    <div class="ac-field">
                        <label for="ac-msg">Messages (one per line)</label>
                        <textarea id="ac-msg" class="ac-textarea" rows="3" placeholder="Enter messages, one per line..."></textarea>
                    </div>

                    <div class="ac-grid-2">
                        <div class="ac-field">
                            <label for="ac-multimode">Dispatch Mode</label>
                            <select id="ac-multimode" class="ac-select">
                                <option value="sequence">Sequential</option>
                                <option value="batch">Batch (All)</option>
                                <option value="random">Random</option>
                            </select>
                        </div>
                        <div class="ac-field" id="ac-batchgap-wrap">
                            <label for="ac-batchgap">Batch Gap (s)</label>
                            <input id="ac-batchgap" class="ac-input" type="number" min="0.5" step="0.5">
                        </div>
                    </div>

                    <div class="ac-grid-2">
                        <div class="ac-field">
                            <label for="ac-cd">Interval (s)</label>
                            <input id="ac-cd" class="ac-input" type="number" min="1" step="1">
                        </div>
                        <div class="ac-field">
                            <label for="ac-rand">Random Jitter (s)</label>
                            <input id="ac-rand" class="ac-input" type="number" min="0" step="1">
                        </div>
                    </div>

                    <div class="ac-grid-2">
                        <div class="ac-field">
                            <label for="ac-mode">Repeat Mode</label>
                            <select id="ac-mode" class="ac-select">
                                <option value="count">Fixed Count</option>
                                <option value="duration">Duration (min)</option>
                                <option value="endless" id="ac-opt-endless">Continuous</option>
                            </select>
                        </div>
                        <div class="ac-field" id="ac-count-wrap">
                            <label for="ac-count">Repeat Count</label>
                            <input id="ac-count" class="ac-input" type="number" min="1" step="1">
                        </div>
                        <div class="ac-field" id="ac-dur-wrap">
                            <label for="ac-dur">Duration (min)</label>
                            <input id="ac-dur" class="ac-input" type="number" min="0.1" step="0.5">
                        </div>
                    </div>

                    <div class="ac-notice" id="ac-notice"></div>

                    <button type="button" class="ac-btn-save" id="ac-save">Save Task</button>
                </div>
            </div>
        </div>

        <div class="ac-launcher" id="ac-launcher" title="Click to open Auto Chat (drag to move)">
            <span class="ac-launcher-dots">
                <span style="background:#ff5f56;"></span>
                <span style="background:#ffbd2e;"></span>
                <span style="background:#27c93f;"></span>
            </span>
            <span class="ac-live-dot" id="ac-launcher-dot"></span>
            <span class="ac-launcher-text" id="ac-launcher-text">Auto Chat</span>
        </div>
    `;

    document.body.appendChild(root);

    // === ELEMENT REFS ===
    const dragHandle = root.querySelector('#ac-drag-handle');
    const launcher = root.querySelector('#ac-launcher');
    const btnHide = root.querySelector('#ac-btn-hide');
    const btnMin = root.querySelector('#ac-btn-min');
    const btnExpand = root.querySelector('#ac-btn-expand');
    const liveDot = root.querySelector('#ac-live-dot');
    const launcherDot = root.querySelector('#ac-launcher-dot');
    const launcherText = root.querySelector('#ac-launcher-text');
    const statusMain = root.querySelector('#ac-status-main');
    const statusSub = root.querySelector('#ac-status-sub');
    const runBtn = root.querySelector('#ac-btn-run');
    const taskCountLabel = root.querySelector('#ac-task-count-label');
    const addTaskBtn = root.querySelector('#ac-btn-add');
    const taskListEl = root.querySelector('#ac-task-list');
    const editorTitle = root.querySelector('#ac-editor-title');
    const editorRole = root.querySelector('#ac-editor-role');
    const taskNameInput = root.querySelector('#ac-task-name');
    const msgInput = root.querySelector('#ac-msg');
    const multiModeSelect = root.querySelector('#ac-multimode');
    const batchGapWrap = root.querySelector('#ac-batchgap-wrap');
    const batchGapInput = root.querySelector('#ac-batchgap');
    const cdInput = root.querySelector('#ac-cd');
    const randInput = root.querySelector('#ac-rand');
    const modeSelect = root.querySelector('#ac-mode');
    const endlessOption = root.querySelector('#ac-opt-endless');
    const countWrap = root.querySelector('#ac-count-wrap');
    const countInput = root.querySelector('#ac-count');
    const durWrap = root.querySelector('#ac-dur-wrap');
    const durInput = root.querySelector('#ac-dur');
    const noticeEl = root.querySelector('#ac-notice');
    const saveBtn = root.querySelector('#ac-save');

    const editorControls = [
        taskNameInput, msgInput, multiModeSelect, batchGapInput,
        cdInput, randInput, modeSelect, countInput, durInput, saveBtn
    ];

    // Prevent Discord hotkeys from firing while typing in inputs
    root.querySelectorAll('input, select, textarea').forEach(el => {
        el.addEventListener('keydown', e => e.stopPropagation());
        el.addEventListener('keyup', e => e.stopPropagation());
        el.addEventListener('keypress', e => e.stopPropagation());
    });

    // === NOTICES ===
    let noticeTimer = null;
    function showNotice(text, type = 'info', autoHideMs = 0) {
        clearTimeout(noticeTimer);
        noticeEl.textContent = text;
        noticeEl.className = `ac-notice show ${type}`;
        if (autoHideMs > 0) {
            noticeTimer = setTimeout(hideNotice, autoHideMs);
        }
    }

    function hideNotice() {
        clearTimeout(noticeTimer);
        noticeEl.className = 'ac-notice';
        noticeEl.textContent = '';
    }

    // === POSITIONING & DRAG ===
    function clampPosition(left, top) {
        const rect = root.getBoundingClientRect();
        const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
        const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
        return {
            left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
            top: Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop)
        };
    }

    function applyPosition(left, top, persist = false) {
        const clamped = clampPosition(left, top);
        root.style.left = `${Math.round(clamped.left)}px`;
        root.style.top = `${Math.round(clamped.top)}px`;
        root.style.right = 'auto';
        root.style.bottom = 'auto';
        if (persist) {
            state.ui.x = Math.round(clamped.left);
            state.ui.y = Math.round(clamped.top);
            saveState();
        }
    }

    function ensureInViewport() {
        const rect = root.getBoundingClientRect();
        if (state.ui.x === null || state.ui.y === null) {
            const defaultLeft = window.innerWidth - rect.width - 20;
            const defaultTop = window.innerHeight - rect.height - 80;
            applyPosition(defaultLeft, defaultTop, false);
        } else {
            applyPosition(state.ui.x, state.ui.y, false);
        }
    }

    function attachDragBehavior(handleEl, { onClickWithoutDrag = null } = {}) {
        let dragging = false;
        let moved = false;
        let startX = 0;
        let startY = 0;
        let originLeft = 0;
        let originTop = 0;

        function endDrag(allowClick = true) {
            if (!dragging) return;
            dragging = false;
            handleEl.classList.remove('ac-dragging');
            document.body.classList.remove('ac-is-dragging');
            window.removeEventListener('mousemove', onMouseMove, true);
            window.removeEventListener('mouseup', onMouseUp, true);
            window.removeEventListener('blur', onWindowBlur);

            if (moved) {
                const rect = root.getBoundingClientRect();
                applyPosition(rect.left, rect.top, true);
            } else if (allowClick && typeof onClickWithoutDrag === 'function') {
                onClickWithoutDrag();
            }
        }

        function onWindowBlur() {
            endDrag(false);
        }

        function onMouseMove(e) {
            if (!dragging) return;
            if ((e.buttons & 1) !== 1) {
                endDrag(false);
                return;
            }
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved && Math.hypot(dx, dy) > 4) {
                moved = true;
            }
            if (moved) {
                applyPosition(originLeft + dx, originTop + dy, false);
            }
        }

        function onMouseUp(e) {
            if (e.button === 0 || (e.buttons & 1) !== 1) {
                endDrag(true);
            }
        }

        handleEl.addEventListener('dragstart', (e) => e.preventDefault());

        handleEl.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button')) return;

            dragging = true;
            moved = false;
            startX = e.clientX;
            startY = e.clientY;
            const rect = root.getBoundingClientRect();
            originLeft = rect.left;
            originTop = rect.top;

            handleEl.classList.add('ac-dragging');
            document.body.classList.add('ac-is-dragging');
            window.addEventListener('mousemove', onMouseMove, true);
            window.addEventListener('mouseup', onMouseUp, true);
            window.addEventListener('blur', onWindowBlur);
            e.preventDefault();
        });
    }

    attachDragBehavior(dragHandle);
    attachDragBehavior(launcher, {
        onClickWithoutDrag: () => setViewMode('full')
    });

    window.addEventListener('resize', () => {
        const rect = root.getBoundingClientRect();
        applyPosition(rect.left, rect.top, false);
    });

    // === VIEW MODES (RED / YELLOW / GREEN) ===
    function setViewMode(mode) {
        if (!['full', 'minimized', 'hidden'].includes(mode)) return;
        state.ui.viewMode = mode;
        root.classList.toggle('ac-minimized', mode === 'minimized');
        root.classList.toggle('ac-hidden', mode === 'hidden');
        saveState();
        requestAnimationFrame(() => {
            const rect = root.getBoundingClientRect();
            applyPosition(rect.left, rect.top, false);
        });
    }

    btnHide.addEventListener('click', (e) => {
        e.stopPropagation();
        setViewMode('hidden');
    });

    btnMin.addEventListener('click', (e) => {
        e.stopPropagation();
        setViewMode('minimized');
    });

    btnExpand.addEventListener('click', (e) => {
        e.stopPropagation();
        setViewMode('full');
    });

    // === TASK SELECTION & EDITOR ===
    function getSelectedTaskIndex() {
        const idx = state.tasks.findIndex(t => t.id === selectedTaskId);
        if (idx >= 0) return idx;
        selectedTaskId = state.tasks[0].id;
        return 0;
    }

    function formatTaskBadge(task) {
        if (task.repeatMode === 'count') return `${task.repeatCount}x`;
        if (task.repeatMode === 'duration') return `${task.repeatDurationMin}m`;
        return '∞';
    }

    function updateModeFields() {
        const mode = modeSelect.value;
        countWrap.style.display = mode === 'count' ? 'block' : 'none';
        durWrap.style.display = mode === 'duration' ? 'block' : 'none';
        batchGapWrap.style.display = multiModeSelect.value === 'batch' ? 'block' : 'none';
    }

    function syncEditorFromSelectedTask() {
        const idx = getSelectedTaskIndex();
        const task = state.tasks[idx];
        const isLast = idx === state.tasks.length - 1;

        editorTitle.textContent = `Edit ${task.name}`;
        editorRole.textContent = isLast
            ? 'Last task (Continuous allowed)'
            : `Step ${idx + 1} of ${state.tasks.length} (Fixed/Duration only)`;

        endlessOption.disabled = !isLast;
        endlessOption.textContent = isLast ? 'Continuous' : 'Continuous (Last only)';

        taskNameInput.value = task.name;
        msgInput.value = task.messagesText;
        multiModeSelect.value = task.multiMode;
        batchGapInput.value = task.batchGapSec;
        cdInput.value = task.intervalSec;
        randInput.value = task.randomDelaySec;
        modeSelect.value = (!isLast && task.repeatMode === 'endless') ? 'duration' : task.repeatMode;
        countInput.value = task.repeatCount;
        durInput.value = task.repeatDurationMin;

        updateModeFields();
        syncEditorLockState();
    }

    function syncEditorLockState() {
        editorControls.forEach(el => {
            el.disabled = isRunning;
        });
        addTaskBtn.disabled = isRunning;
        if (isRunning) {
            saveBtn.textContent = 'Stop to Edit Tasks';
        } else {
            saveBtn.textContent = 'Save Task';
        }
    }

    function commitEditorChanges({ showSuccess = true, allowEmptyMessages = false } = {}) {
        const idx = getSelectedTaskIndex();
        const task = state.tasks[idx];
        const isLast = idx === state.tasks.length - 1;

        const name = taskNameInput.value.trim() || `Task ${idx + 1}`;
        const messagesText = msgInput.value;
        const multiMode = multiModeSelect.value;
        const batchGapSec = parseFloat(batchGapInput.value);
        const intervalSec = parseFloat(cdInput.value);
        const randomDelaySec = parseFloat(randInput.value);
        let repeatMode = modeSelect.value;
        const repeatCount = parseInt(countInput.value, 10);
        const repeatDurationMin = parseFloat(durInput.value);

        if (!isLast && repeatMode === 'endless') {
            repeatMode = 'duration';
        }

        const candidate = {
            ...task,
            name,
            messagesText,
            multiMode,
            batchGapSec: Number.isFinite(batchGapSec) ? batchGapSec : task.batchGapSec,
            intervalSec: Number.isFinite(intervalSec) ? intervalSec : task.intervalSec,
            randomDelaySec: Number.isFinite(randomDelaySec) && randomDelaySec >= 0 ? randomDelaySec : 0,
            repeatMode,
            repeatCount: Number.isFinite(repeatCount) ? repeatCount : task.repeatCount,
            repeatDurationMin: Number.isFinite(repeatDurationMin) ? repeatDurationMin : task.repeatDurationMin
        };

        if (!allowEmptyMessages) {
            const err = validateTask(candidate, idx, state.tasks.length);
            if (err) {
                showNotice(err, 'error');
                return false;
            }
        } else {
            // Soft commit when switching tasks so draft text is never lost
            candidate.batchGapSec = Number.isFinite(batchGapSec) && batchGapSec >= 0.5 ? batchGapSec : 1.5;
            candidate.intervalSec = Number.isFinite(intervalSec) && intervalSec >= 1 ? intervalSec : 30;
            candidate.randomDelaySec = Number.isFinite(randomDelaySec) && randomDelaySec >= 0 ? randomDelaySec : 0;
            candidate.repeatCount = Number.isFinite(repeatCount) && repeatCount >= 1 ? repeatCount : 10;
            candidate.repeatDurationMin = Number.isFinite(repeatDurationMin) && repeatDurationMin > 0 ? repeatDurationMin : 5;
        }

        state.tasks[idx] = candidate;
        saveState();
        renderTaskList();
        syncEditorFromSelectedTask();

        if (showSuccess) {
            hideNotice();
            saveBtn.textContent = 'Saved ✓';
            setTimeout(() => {
                if (!isRunning) saveBtn.textContent = 'Save Task';
            }, 1300);
        }
        return true;
    }

    function renderTaskList() {
        taskCountLabel.textContent = `Task Queue (${state.tasks.length})`;
        taskListEl.innerHTML = '';

        state.tasks.forEach((task, idx) => {
            const item = document.createElement('div');
            const isSelected = task.id === selectedTaskId;
            const isActiveRun = isRunning && idx === activeTaskIndex;
            const isDoneRun = completedTaskIndices.has(idx);

            item.className = 'ac-task-item'
                + (isSelected ? ' selected' : '')
                + (isActiveRun ? ' active-run' : '')
                + (isDoneRun ? ' done-run' : '');

            const idxBadge = document.createElement('span');
            idxBadge.className = 'ac-task-idx';
            idxBadge.textContent = isDoneRun ? '✓' : String(idx + 1);

            const meta = document.createElement('div');
            meta.className = 'ac-task-meta';
            const nameEl = document.createElement('div');
            nameEl.className = 'ac-task-name';
            nameEl.textContent = task.name;
            meta.appendChild(nameEl);

            const pill = document.createElement('span');
            pill.className = 'ac-task-pill' + (task.repeatMode === 'endless' ? ' endless' : '');
            pill.textContent = formatTaskBadge(task);

            const actions = document.createElement('div');
            actions.className = 'ac-task-actions';

            const upBtn = document.createElement('button');
            upBtn.type = 'button';
            upBtn.className = 'ac-icon-btn';
            upBtn.textContent = '↑';
            upBtn.title = 'Move up';
            upBtn.disabled = isRunning || idx === 0;
            upBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                moveTask(idx, idx - 1);
            });

            const downBtn = document.createElement('button');
            downBtn.type = 'button';
            downBtn.className = 'ac-icon-btn';
            downBtn.textContent = '↓';
            downBtn.title = 'Move down';
            downBtn.disabled = isRunning || idx === state.tasks.length - 1;
            downBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                moveTask(idx, idx + 1);
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'ac-icon-btn danger';
            delBtn.textContent = '×';
            delBtn.title = 'Delete task';
            delBtn.disabled = isRunning || state.tasks.length <= 1;
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteTask(idx);
            });

            actions.appendChild(upBtn);
            actions.appendChild(downBtn);
            actions.appendChild(delBtn);

            item.appendChild(idxBadge);
            item.appendChild(meta);
            item.appendChild(pill);
            item.appendChild(actions);

            item.addEventListener('click', () => {
                if (task.id === selectedTaskId) return;
                if (!isRunning) {
                    commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });
                }
                selectedTaskId = task.id;
                hideNotice();
                renderTaskList();
                syncEditorFromSelectedTask();
            });

            taskListEl.appendChild(item);
        });
    }

    function addTask() {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const nextNum = state.tasks.length + 1;
        const newTask = createTask({
            name: `Task ${nextNum}`,
            repeatMode: 'duration',
            repeatDurationMin: 5
        }, state.tasks.length);

        state.tasks.push(newTask);
        const { tasks, convertedNames } = normalizeTasks(state.tasks);
        state.tasks = tasks;
        selectedTaskId = newTask.id;
        saveState();

        renderTaskList();
        syncEditorFromSelectedTask();
        updateRuntimeUI();

        if (convertedNames.length > 0) {
            showNotice(`${convertedNames.join(', ')} switched to Duration (only the last task can be Continuous).`, 'info', 4500);
        } else {
            hideNotice();
        }
    }

    function moveTask(fromIdx, toIdx) {
        if (isRunning) return;
        if (toIdx < 0 || toIdx >= state.tasks.length) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const [moved] = state.tasks.splice(fromIdx, 1);
        state.tasks.splice(toIdx, 0, moved);

        const { tasks, convertedNames } = normalizeTasks(state.tasks);
        state.tasks = tasks;
        saveState();

        renderTaskList();
        syncEditorFromSelectedTask();

        if (convertedNames.length > 0) {
            showNotice(`${convertedNames.join(', ')} switched to Duration (only the last task can be Continuous).`, 'info', 4500);
        }
    }

    function deleteTask(idx) {
        if (isRunning || state.tasks.length <= 1) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const removed = state.tasks.splice(idx, 1)[0];
        const { tasks } = normalizeTasks(state.tasks);
        state.tasks = tasks;
        if (removed && removed.id === selectedTaskId) {
            const nextSel = state.tasks[Math.min(idx, state.tasks.length - 1)];
            selectedTaskId = nextSel.id;
        }
        saveState();
        hideNotice();
        renderTaskList();
        syncEditorFromSelectedTask();
        updateRuntimeUI();
    }

    // === RUNTIME STATUS UI ===
    function updateRuntimeUI() {
        runBtn.textContent = isRunning ? 'Stop' : 'Start';
        runBtn.classList.toggle('running', isRunning);

        const dotClass = isRunning ? 'running' : (lastRunResult === 'completed' ? 'completed' : '');
        liveDot.className = `ac-live-dot ${dotClass}`.trim();
        launcherDot.className = `ac-live-dot ${dotClass}`.trim();

        if (!isRunning) {
            const count = state.tasks.length;
            if (lastRunResult === 'completed') {
                statusMain.textContent = 'Completed';
                statusSub.textContent = `Finished ${count} task${count > 1 ? 's' : ''}`;
                launcherText.textContent = 'Auto Chat';
            } else {
                statusMain.textContent = 'Idle';
                statusSub.textContent = `${count} task${count > 1 ? 's' : ''} queued`;
                launcherText.textContent = 'Auto Chat';
            }
            return;
        }

        const task = state.tasks[activeTaskIndex];
        const total = state.tasks.length;

        if (statusOverride) {
            statusMain.textContent = statusOverride;
            statusSub.textContent = task ? task.name : '';
            launcherText.textContent = `T${Math.max(1, activeTaskIndex + 1)}/${total} • ...`;
            return;
        }

        const remaining = Math.max(0, Math.ceil((nextSendTime - Date.now()) / 1000));
        statusMain.textContent = `Task ${activeTaskIndex + 1}/${total} • ${task ? task.name : ''}`;

        if (!task) {
            statusSub.textContent = `Next in ${remaining}s`;
            launcherText.textContent = `T${activeTaskIndex + 1}/${total} • ${remaining}s`;
        } else if (task.repeatMode === 'count') {
            statusSub.textContent = `Next ${remaining}s • ${sentCount}/${task.repeatCount} sent`;
            launcherText.textContent = `T${activeTaskIndex + 1}/${total} • ${remaining}s`;
        } else if (task.repeatMode === 'duration') {
            const remDur = formatMMSS(endTime - Date.now());
            statusSub.textContent = `Next ${remaining}s • ${remDur} left`;
            launcherText.textContent = `T${activeTaskIndex + 1}/${total} • ${remDur}`;
        } else {
            statusSub.textContent = `Next ${remaining}s • Continuous`;
            launcherText.textContent = `T${activeTaskIndex + 1}/${total} • ${remaining}s`;
        }
    }

    // === EVENT WIRING ===
    modeSelect.addEventListener('change', updateModeFields);
    multiModeSelect.addEventListener('change', updateModeFields);
    addTaskBtn.addEventListener('click', addTask);
    saveBtn.addEventListener('click', () => {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: true });
    });
    runBtn.addEventListener('click', toggleRun);

    // === INITIAL RENDER ===
    root.classList.toggle('ac-minimized', state.ui.viewMode === 'minimized');
    root.classList.toggle('ac-hidden', state.ui.viewMode === 'hidden');
    renderTaskList();
    syncEditorFromSelectedTask();
    updateRuntimeUI();
    requestAnimationFrame(ensureInViewport);
})();
