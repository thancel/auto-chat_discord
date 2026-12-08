// ==UserScript==
// @name         Auto Chat Discord
// @namespace    http://tampermonkey.net/
// @version      2.1
// @author       @thancel (https://github.com/thancel)
// @description  Automated Discord Web message scheduler with draggable macOS-style UI, sequential multi-task queue, Loop/Pause/Skip, Channel Lock, and persistent settings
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
            enabled: overrides.enabled !== false,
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

    function getLastEligibleEndlessIndex(tasks, loopQueue) {
        if (loopQueue) return -1;
        for (let i = tasks.length - 1; i >= 0; i--) {
            if (tasks[i] && tasks[i].enabled !== false) return i;
        }
        return tasks.length - 1;
    }

    function normalizeTasks(rawTasks, loopQueue = false) {
        const list = Array.isArray(rawTasks) && rawTasks.length > 0
            ? rawTasks.map((item, idx) => createTask(item || {}, idx))
            : [createTask({ name: 'Task 1', repeatMode: loopQueue ? 'duration' : 'endless' }, 0)];

        const lastEligibleIndex = getLastEligibleEndlessIndex(list, loopQueue);
        const convertedNames = [];

        const normalized = list.map((task, idx) => {
            if (idx !== lastEligibleIndex && task.repeatMode === 'endless') {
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
        const defaultOptions = { loopQueue: false, channelLock: true };

        try {
            const rawV3 = safeGetValue(STORAGE_KEY, null);
            if (rawV3) {
                const parsed = typeof rawV3 === 'string' ? JSON.parse(rawV3) : rawV3;
                const optRaw = (parsed && parsed.options) || {};
                const options = {
                    loopQueue: Boolean(optRaw.loopQueue),
                    channelLock: optRaw.channelLock !== false
                };
                const { tasks } = normalizeTasks(parsed && parsed.tasks, options.loopQueue);
                const uiRaw = (parsed && parsed.ui) || {};
                const ui = {
                    viewMode: ['full', 'minimized', 'hidden'].includes(uiRaw.viewMode) ? uiRaw.viewMode : 'full',
                    x: typeof uiRaw.x === 'number' && Number.isFinite(uiRaw.x) ? uiRaw.x : null,
                    y: typeof uiRaw.y === 'number' && Number.isFinite(uiRaw.y) ? uiRaw.y : null
                };
                return { tasks, ui, options };
            }

            const rawV2 = safeGetValue(LEGACY_STORAGE_KEY, null);
            if (rawV2) {
                const legacy = typeof rawV2 === 'string' ? JSON.parse(rawV2) : rawV2;
                if (legacy && typeof legacy === 'object') {
                    if (!legacy.messagesText && legacy.message) {
                        legacy.messagesText = legacy.message;
                    }
                    const migratedTask = createTask({ ...legacy, name: 'Task 1', enabled: true }, 0);
                    return { tasks: [migratedTask], ui: defaultUi, options: defaultOptions };
                }
            }
        } catch (err) {
            console.warn('[AutoChat] Failed to load state, using defaults:', err);
        }

        return {
            tasks: [createTask({ name: 'Task 1', repeatMode: 'endless', enabled: true }, 0)],
            ui: defaultUi,
            options: defaultOptions
        };
    }

    function saveState() {
        const { tasks } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        safeSetValue(STORAGE_KEY, JSON.stringify(state));
    }

    const state = loadState();
    let selectedTaskId = state.tasks[0].id;

    // === RUNTIME EXECUTION STATE ===
    let isRunning = false;
    let isPaused = false;
    let runToken = 0;
    let taskToken = 0;
    let activeTaskIndex = -1;
    let loopCycle = 1;
    let completedTaskIndices = new Set();

    let timerId = null;
    let countdownId = null;
    let endTimerId = null;
    let transitionTimerId = null;
    let channelWatchId = null;

    let nextSendTime = 0;
    let sentCount = 0;
    let seqIndex = 0;
    let endTime = 0;
    let waitingForNextSend = false;
    let waitingForDurationEnd = false;
    let inTransition = false;
    let pendingTransitionNextIndex = -1;
    let pendingTransitionWillLoop = false;

    let pausedRemainingDelayMs = 0;
    let pausedRemainingDurMs = 0;
    let pausedInTransition = false;
    let pausedWasWaitingForEnd = false;
    let lockedChannelPath = '';
    let lockedChannelLabel = '';

    let statusOverride = '';
    let lastRunResult = 'idle'; // 'idle' | 'running' | 'completed'

    function getEnabledTaskIndices() {
        const indices = [];
        for (let i = 0; i < state.tasks.length; i++) {
            if (state.tasks[i].enabled !== false) indices.push(i);
        }
        return indices;
    }

    function findNextEnabledIndex(afterIndex) {
        for (let i = afterIndex + 1; i < state.tasks.length; i++) {
            if (state.tasks[i].enabled !== false) return i;
        }
        return -1;
    }

    function canSkipTask() {
        if (!isRunning || isPaused || activeTaskIndex < 0) return false;
        if (findNextEnabledIndex(activeTaskIndex) !== -1) return true;
        return state.options.loopQueue && getEnabledTaskIndices().length > 0;
    }

    function getCurrentChannelLabel() {
        const h1 = document.querySelector('main h1, header h1, [class*="title"] h1');
        if (h1 && h1.textContent && h1.textContent.trim()) {
            const txt = h1.textContent.trim();
            return txt.startsWith('#') ? txt : `#${txt}`;
        }
        const parts = location.pathname.split('/').filter(Boolean);
        const tail = parts[parts.length - 1] || 'channel';
        return `#${tail}`;
    }

    function checkChannelLock() {
        if (!isRunning || isPaused) return true;
        if (!state.options.channelLock) return true;
        if (!lockedChannelPath || location.pathname === lockedChannelPath) return true;

        pauseRun('channel_switched');
        return false;
    }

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
            if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) {
                resolve(false);
                return;
            }
            if (!checkChannelLock()) {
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
                if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) {
                    resolve(false);
                    return;
                }
                if (!checkChannelLock()) {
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
                    if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) {
                        resolve(false);
                        return;
                    }
                    if (!checkChannelLock()) {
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
                if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return false;
                const sent = await sendSingleMessage(list[i], token, tToken);
                if (!sent) return false;
                if (i < list.length - 1 && isRunning && !isPaused && token === runToken && tToken === taskToken) {
                    await sleep(gapMs);
                }
            }
        } else if (task.multiMode === 'random') {
            const msg = list[Math.floor(Math.random() * list.length)];
            const sent = await sendSingleMessage(msg, token, tToken);
            if (!sent) return false;
        } else {
            const msg = list[seqIndex % list.length];
            seqIndex = (seqIndex + 1) % list.length;
            const sent = await sendSingleMessage(msg, token, tToken);
            if (!sent) return false;
        }

        return isRunning && !isPaused && token === runToken && tToken === taskToken;
    }

    function formatMMSS(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const s = String(totalSec % 60).padStart(2, '0');
        return `${m}:${s}`;
    }

    function clearRunTimers() {
        clearTimeout(timerId);
        clearTimeout(endTimerId);
        clearTimeout(transitionTimerId);
        clearInterval(countdownId);
        timerId = null;
        endTimerId = null;
        transitionTimerId = null;
        countdownId = null;
    }

    function stopChannelWatch() {
        clearInterval(channelWatchId);
        channelWatchId = null;
    }

    function startChannelWatch() {
        stopChannelWatch();
        channelWatchId = setInterval(checkChannelLock, 500);
    }

    function stopRun(result = 'idle') {
        isRunning = false;
        isPaused = false;
        runToken++;
        taskToken++;
        clearRunTimers();
        stopChannelWatch();

        waitingForNextSend = false;
        waitingForDurationEnd = false;
        inTransition = false;
        pausedInTransition = false;
        pausedWasWaitingForEnd = false;
        pausedRemainingDelayMs = 0;
        pausedRemainingDurMs = 0;
        pendingTransitionNextIndex = -1;
        pendingTransitionWillLoop = false;
        lockedChannelPath = '';
        lockedChannelLabel = '';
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
            const enabledCount = getEnabledTaskIndices().length;
            showNotice(`All ${enabledCount} enabled task${enabledCount > 1 ? 's' : ''} completed.`, 'success');
        }
    }

    function pauseRun(reason = 'manual') {
        if (!isRunning || isPaused) return;
        isPaused = true;
        taskToken++;
        clearRunTimers();

        const task = state.tasks[activeTaskIndex];
        pausedInTransition = inTransition;
        pausedWasWaitingForEnd = waitingForDurationEnd;
        pausedRemainingDelayMs = waitingForNextSend ? Math.max(0, nextSendTime - Date.now()) : 0;
        pausedRemainingDurMs = (task && task.repeatMode === 'duration' && endTime > 0)
            ? Math.max(0, endTime - Date.now())
            : 0;

        waitingForNextSend = false;
        waitingForDurationEnd = false;
        inTransition = false;
        statusOverride = '';

        updateRuntimeUI();
        renderTaskList();
        syncEditorLockState();

        if (reason === 'channel_switched') {
            if (state.ui.viewMode === 'hidden') {
                // Keep launcher visible with amber indicator; show notice in full view
            }
            showNotice(`Channel changed! Paused (locked to ${lockedChannelLabel}). Return there and click Resume, or turn off Channel Lock.`, 'error');
        } else {
            showNotice('Paused. Click Resume to continue from current progress.', 'info');
        }
    }

    function resumeRun() {
        if (!isRunning || !isPaused) return;

        if (state.options.channelLock && lockedChannelPath && location.pathname !== lockedChannelPath) {
            showNotice(`Still on a different channel. Return to ${lockedChannelLabel} to resume, or turn off Channel Lock.`, 'error');
            return;
        }

        if (!state.options.channelLock) {
            lockedChannelPath = location.pathname;
            lockedChannelLabel = getCurrentChannelLabel();
        }

        hideNotice();
        isPaused = false;
        const token = runToken;
        taskToken++;
        const tToken = taskToken;

        updateRuntimeUI();
        renderTaskList();
        syncEditorLockState();

        if (pausedInTransition && pendingTransitionNextIndex >= 0) {
            const nextIndex = pendingTransitionNextIndex;
            const willLoop = pendingTransitionWillLoop;
            const nextTask = state.tasks[nextIndex];
            pausedInTransition = false;
            inTransition = true;
            statusOverride = willLoop
                ? `Loop #${loopCycle}: ${nextTask ? nextTask.name : 'Task'}...`
                : `Next: ${nextTask ? nextTask.name : 'Task'}...`;
            updateRuntimeUI();

            transitionTimerId = setTimeout(() => {
                if (!isRunning || isPaused || token !== runToken) return;
                inTransition = false;
                pendingTransitionNextIndex = -1;
                pendingTransitionWillLoop = false;
                startTaskAt(nextIndex, token);
            }, 500);
            return;
        }

        const task = state.tasks[activeTaskIndex];
        if (!task) {
            stopRun('completed');
            return;
        }

        if (task.repeatMode === 'duration') {
            if (pausedRemainingDurMs <= 0) {
                finishCurrentTask(token, tToken);
                return;
            }
            endTime = Date.now() + pausedRemainingDurMs;
            endTimerId = setTimeout(() => {
                finishCurrentTask(token, tToken);
            }, pausedRemainingDurMs);
        }

        if (pausedWasWaitingForEnd && task.repeatMode === 'duration') {
            pausedWasWaitingForEnd = false;
            waitingForNextSend = true;
            waitingForDurationEnd = true;
            nextSendTime = endTime;
            updateRuntimeUI();
            countdownId = setInterval(() => {
                if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;
                updateRuntimeUI();
            }, 500);
            return;
        }

        const resumeDelay = Math.max(500, pausedRemainingDelayMs);
        scheduleNext(task, token, tToken, resumeDelay);
    }

    function skipCurrentTask() {
        if (!canSkipTask()) return;
        finishCurrentTask(runToken, taskToken, { skipped: true });
    }

    function finishCurrentTask(token, tToken, { skipped = false } = {}) {
        if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;

        taskToken++;
        clearRunTimers();
        waitingForNextSend = false;
        waitingForDurationEnd = false;

        if (!skipped && activeTaskIndex >= 0) {
            completedTaskIndices.add(activeTaskIndex);
        }

        const nextIndex = findNextEnabledIndex(activeTaskIndex);
        if (nextIndex !== -1) {
            const nextTask = state.tasks[nextIndex];
            inTransition = true;
            pendingTransitionNextIndex = nextIndex;
            pendingTransitionWillLoop = false;
            statusOverride = skipped
                ? `Skipped → ${nextTask.name}...`
                : `Next: ${nextTask.name}...`;
            updateRuntimeUI();
            renderTaskList();

            transitionTimerId = setTimeout(() => {
                if (!isRunning || isPaused || token !== runToken) return;
                inTransition = false;
                pendingTransitionNextIndex = -1;
                startTaskAt(nextIndex, token);
            }, TASK_TRANSITION_GAP_MS);
            return;
        }

        const enabledIndices = getEnabledTaskIndices();
        if (state.options.loopQueue && enabledIndices.length > 0) {
            loopCycle++;
            completedTaskIndices.clear();
            const firstIdx = enabledIndices[0];
            const firstTask = state.tasks[firstIdx];
            inTransition = true;
            pendingTransitionNextIndex = firstIdx;
            pendingTransitionWillLoop = true;
            statusOverride = `Loop #${loopCycle}: ${firstTask.name}...`;
            updateRuntimeUI();
            renderTaskList();

            transitionTimerId = setTimeout(() => {
                if (!isRunning || isPaused || token !== runToken) return;
                inTransition = false;
                pendingTransitionNextIndex = -1;
                pendingTransitionWillLoop = false;
                startTaskAt(firstIdx, token);
            }, TASK_TRANSITION_GAP_MS);
            return;
        }

        stopRun('completed');
    }

    function scheduleNext(task, token, tToken, overrideDelayMs = null) {
        if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;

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
        timerId = null;
        countdownId = null;

        let delay;
        if (typeof overrideDelayMs === 'number' && Number.isFinite(overrideDelayMs)) {
            delay = Math.max(500, overrideDelayMs);
        } else {
            const baseMs = Number(task.intervalSec) * 1000;
            const jitterMs = Math.floor(Math.random() * Number(task.randomDelaySec) * 1000);
            delay = baseMs + jitterMs;
        }

        if (task.repeatMode === 'duration' && Date.now() + delay >= endTime) {
            nextSendTime = endTime;
            waitingForNextSend = true;
            waitingForDurationEnd = true;
            statusOverride = '';
            updateRuntimeUI();
            countdownId = setInterval(() => {
                if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;
                updateRuntimeUI();
            }, 500);
            return;
        }

        nextSendTime = Date.now() + delay;
        waitingForNextSend = true;
        waitingForDurationEnd = false;
        statusOverride = '';
        updateRuntimeUI();
        countdownId = setInterval(() => {
            if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;
            updateRuntimeUI();
        }, 500);

        timerId = setTimeout(async () => {
            if (!isRunning || isPaused || token !== runToken || tToken !== taskToken) return;
            clearInterval(countdownId);
            countdownId = null;
            timerId = null;
            waitingForNextSend = false;

            if (!checkChannelLock()) return;

            sentCount++;
            const enabledIndices = getEnabledTaskIndices();
            const pos = Math.max(1, enabledIndices.indexOf(activeTaskIndex) + 1);
            statusOverride = state.options.loopQueue
                ? `Loop #${loopCycle} • ${pos}/${enabledIndices.length} • Sending...`
                : `Task ${pos}/${enabledIndices.length} • Sending...`;
            updateRuntimeUI();

            const ok = await runCycle(task, token, tToken);
            if (ok) {
                scheduleNext(task, token, tToken);
            }
        }, delay);
    }

    async function startTaskAt(index, token) {
        if (!isRunning || isPaused || token !== runToken) return;
        const task = state.tasks[index];
        if (!task || task.enabled === false) {
            const nextIdx = findNextEnabledIndex(index);
            if (nextIdx !== -1) {
                startTaskAt(nextIdx, token);
            } else {
                stopRun('completed');
            }
            return;
        }

        if (!checkChannelLock()) return;

        clearRunTimers();
        taskToken++;
        const tToken = taskToken;

        activeTaskIndex = index;
        sentCount = 1;
        seqIndex = 0;
        endTime = 0;
        nextSendTime = 0;
        waitingForNextSend = false;
        waitingForDurationEnd = false;
        inTransition = false;

        if (task.repeatMode === 'duration') {
            const durationMs = Number(task.repeatDurationMin) * 60 * 1000;
            endTime = Date.now() + durationMs;
            endTimerId = setTimeout(() => {
                finishCurrentTask(token, tToken);
            }, durationMs);
        }

        const enabledIndices = getEnabledTaskIndices();
        const pos = Math.max(1, enabledIndices.indexOf(index) + 1);
        statusOverride = state.options.loopQueue
            ? `Loop #${loopCycle} • ${pos}/${enabledIndices.length} • Sending...`
            : `Task ${pos}/${enabledIndices.length} • Sending...`;
        updateRuntimeUI();
        renderTaskList();

        const ok = await runCycle(task, token, tToken);
        if (ok) {
            scheduleNext(task, token, tToken);
        }
    }

    function validateTask(task, idx) {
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
        const lastEligible = getLastEligibleEndlessIndex(state.tasks, state.options.loopQueue);
        if (idx !== lastEligible && task.repeatMode === 'endless') {
            return state.options.loopQueue
                ? `${task.name}: Continuous mode is disabled while Loop Queue is ON.`
                : `${task.name}: only the last enabled task can use Continuous mode.`;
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
        const selectedIdx = getSelectedTaskIndex();
        const selectedTask = state.tasks[selectedIdx];
        const committed = commitEditorChanges({
            showSuccess: false,
            allowEmptyMessages: selectedTask && selectedTask.enabled === false
        });
        if (!committed) {
            if (state.ui.viewMode !== 'full') setViewMode('full');
            return;
        }

        const enabledIndices = getEnabledTaskIndices();
        if (enabledIndices.length === 0) {
            if (state.ui.viewMode !== 'full') setViewMode('full');
            showNotice('No enabled tasks. Enable at least 1 task in the queue first.', 'error');
            return;
        }

        for (const i of enabledIndices) {
            const err = validateTask(state.tasks[i], i);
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
        isPaused = false;
        loopCycle = 1;
        lastRunResult = 'running';
        completedTaskIndices.clear();
        lockedChannelPath = location.pathname;
        lockedChannelLabel = getCurrentChannelLabel();

        runToken++;
        const token = runToken;

        startChannelWatch();
        syncEditorLockState();
        startTaskAt(enabledIndices[0], token);
    }

    function toggleRun() {
        if (isRunning) {
            stopRun('idle');
        } else {
            startRun();
        }
    }

    function togglePause() {
        if (!isRunning) return;
        if (isPaused) {
            resumeRun();
        } else {
            pauseRun('manual');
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
                width: 348px;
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
                width: 300px;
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
            #ac-root .ac-live-dot.paused {
                background: #f59e0b;
                box-shadow: 0 0 8px rgba(245, 158, 11, 0.75);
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
            #ac-root .ac-run-controls {
                display: flex;
                align-items: center;
                gap: 5px;
                flex-shrink: 0;
            }
            #ac-root .ac-btn-ctrl {
                padding: 6px 10px;
                border-radius: 7px;
                border: none;
                font-size: 11px;
                font-weight: 700;
                color: #fff;
                cursor: pointer;
                flex-shrink: 0;
                transition: background 0.15s ease, opacity 0.15s ease;
            }
            #ac-root .ac-btn-ctrl:disabled {
                opacity: 0.4;
                cursor: not-allowed;
            }
            #ac-root .ac-btn-run {
                background: #16a34a;
                padding: 6px 12px;
            }
            #ac-root .ac-btn-run:hover {
                background: #15803d;
            }
            #ac-root .ac-btn-run.running {
                background: #dc2626;
                padding: 6px 10px;
            }
            #ac-root .ac-btn-run.running:hover {
                background: #b91c1c;
            }
            #ac-root .ac-btn-pause {
                background: #d97706;
            }
            #ac-root .ac-btn-pause:hover {
                background: #b45309;
            }
            #ac-root .ac-btn-pause.paused {
                background: #16a34a;
            }
            #ac-root .ac-btn-pause.paused:hover {
                background: #15803d;
            }
            #ac-root .ac-btn-skip {
                background: #334155;
                color: #e2e8f0;
            }
            #ac-root .ac-btn-skip:hover:not(:disabled) {
                background: #475569;
            }
            #ac-root .ac-body {
                padding: 10px 12px 12px;
                max-height: 74vh;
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
            #ac-root .ac-options-bar {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 6px;
            }
            #ac-root .ac-toggle-pill {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                padding: 5px 8px;
                border-radius: 7px;
                border: 1px solid rgba(148, 163, 184, 0.16);
                background: #131c2e;
                color: #94a3b8;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
            }
            #ac-root .ac-toggle-pill:hover:not(:disabled) {
                border-color: rgba(148, 163, 184, 0.32);
            }
            #ac-root .ac-toggle-pill.active {
                background: rgba(99, 102, 241, 0.16);
                border-color: rgba(99, 102, 241, 0.5);
                color: #c7d2fe;
            }
            #ac-root .ac-toggle-pill.lock-active {
                background: rgba(16, 185, 129, 0.14);
                border-color: rgba(16, 185, 129, 0.45);
                color: #6ee7b7;
            }
            #ac-root .ac-toggle-pill:disabled {
                opacity: 0.48;
                cursor: not-allowed;
            }
            #ac-root .ac-pill-state {
                font-size: 9.5px;
                font-weight: 700;
                padding: 1px 5px;
                border-radius: 999px;
                background: rgba(15, 23, 42, 0.55);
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
                max-height: 150px;
                overflow-y: auto;
            }
            #ac-root .ac-task-item {
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 6px 7px;
                border-radius: 8px;
                background: #141d2f;
                border: 1px solid rgba(148, 163, 184, 0.12);
                cursor: pointer;
                transition: border-color 0.12s ease, background 0.12s ease, opacity 0.12s ease;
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
            #ac-root .ac-task-item.paused-run {
                border-color: #f59e0b;
                background: rgba(245, 158, 11, 0.13);
            }
            #ac-root .ac-task-item.disabled-task {
                opacity: 0.5;
            }
            #ac-root .ac-task-item.disabled-task .ac-task-name {
                text-decoration: line-through;
                color: #94a3b8;
            }
            #ac-root .ac-task-check {
                width: 14px;
                height: 14px;
                margin: 0;
                accent-color: #6366f1;
                cursor: pointer;
                flex-shrink: 0;
            }
            #ac-root .ac-task-check:disabled {
                cursor: not-allowed;
            }
            #ac-root .ac-task-idx {
                width: 18px;
                height: 18px;
                border-radius: 5px;
                background: #0b111e;
                color: #94a3b8;
                font-size: 10px;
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
            #ac-root .ac-task-item.paused-run .ac-task-idx {
                background: #d97706;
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
                gap: 1px;
                flex-shrink: 0;
            }
            #ac-root .ac-icon-btn {
                width: 19px;
                height: 19px;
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
            <div class="ac-titlebar" id="ac-drag-handle" title="Hold left-click to drag">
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
                <div class="ac-run-controls">
                    <button type="button" class="ac-btn-ctrl ac-btn-pause" id="ac-btn-pause" style="display:none;" title="Pause / Resume">Pause</button>
                    <button type="button" class="ac-btn-ctrl ac-btn-skip" id="ac-btn-skip" style="display:none;" title="Skip to next task">Skip</button>
                    <button type="button" class="ac-btn-ctrl ac-btn-run" id="ac-btn-run">Start</button>
                </div>
            </div>

            <div class="ac-body">
                <div class="ac-options-bar">
                    <button type="button" class="ac-toggle-pill" id="ac-opt-loop" title="Repeat all enabled tasks from start after the last task finishes">
                        <span>↻ Loop Queue</span>
                        <span class="ac-pill-state" id="ac-opt-loop-state">OFF</span>
                    </button>
                    <button type="button" class="ac-toggle-pill" id="ac-opt-lock" title="Auto-pause if you switch to a different Discord channel">
                        <span>🔒 Channel Lock</span>
                        <span class="ac-pill-state" id="ac-opt-lock-state">ON</span>
                    </button>
                </div>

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

        <div class="ac-launcher" id="ac-launcher" title="Click to open Auto Chat (hold left-click to drag)">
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
    const pauseBtn = root.querySelector('#ac-btn-pause');
    const skipBtn = root.querySelector('#ac-btn-skip');
    const optLoopBtn = root.querySelector('#ac-opt-loop');
    const optLoopState = root.querySelector('#ac-opt-loop-state');
    const optLockBtn = root.querySelector('#ac-opt-lock');
    const optLockState = root.querySelector('#ac-opt-lock-state');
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

    // === POSITIONING & DRAG (LEFT MOUSE HOLD) ===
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

    // === QUICK OPTIONS ===
    function syncOptionsUI() {
        optLoopBtn.classList.toggle('active', state.options.loopQueue);
        optLoopState.textContent = state.options.loopQueue ? 'ON' : 'OFF';
        optLoopBtn.disabled = isRunning;

        optLockBtn.classList.toggle('lock-active', state.options.channelLock);
        optLockState.textContent = state.options.channelLock ? 'ON' : 'OFF';
        // Allow toggling Channel Lock while paused so user can consciously unlock if needed
        optLockBtn.disabled = isRunning && !isPaused;
    }

    optLoopBtn.addEventListener('click', () => {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });
        state.options.loopQueue = !state.options.loopQueue;

        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        saveState();

        syncOptionsUI();
        renderTaskList();
        syncEditorFromSelectedTask();
        updateRuntimeUI();

        if (convertedNames.length > 0) {
            showNotice(`${convertedNames.join(', ')} switched to Duration (Loop Queue requires finite tasks).`, 'info', 4500);
        } else {
            hideNotice();
        }
    });

    optLockBtn.addEventListener('click', () => {
        if (isRunning && !isPaused) return;
        state.options.channelLock = !state.options.channelLock;
        saveState();
        syncOptionsUI();
        if (isPaused) {
            if (state.options.channelLock) {
                showNotice(`Channel Lock enabled (${lockedChannelLabel || getCurrentChannelLabel()}).`, 'info', 3000);
            } else {
                showNotice('Channel Lock disabled. Resume will send in the currently open channel.', 'info', 3500);
            }
        }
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
        const lastEligible = getLastEligibleEndlessIndex(state.tasks, state.options.loopQueue);
        const allowEndless = !state.options.loopQueue && idx === lastEligible;

        editorTitle.textContent = `Edit ${task.name}`;
        if (state.options.loopQueue) {
            editorRole.textContent = 'Loop ON (Fixed/Duration only)';
        } else if (task.enabled === false) {
            editorRole.textContent = 'Disabled (skipped in queue)';
        } else if (allowEndless) {
            editorRole.textContent = 'Last enabled (Continuous allowed)';
        } else {
            editorRole.textContent = `Step ${idx + 1} of ${state.tasks.length} (Fixed/Duration only)`;
        }

        endlessOption.disabled = !allowEndless;
        endlessOption.textContent = allowEndless
            ? 'Continuous'
            : (state.options.loopQueue ? 'Continuous (Loop OFF only)' : 'Continuous (Last only)');

        taskNameInput.value = task.name;
        msgInput.value = task.messagesText;
        multiModeSelect.value = task.multiMode;
        batchGapInput.value = task.batchGapSec;
        cdInput.value = task.intervalSec;
        randInput.value = task.randomDelaySec;
        modeSelect.value = (!allowEndless && task.repeatMode === 'endless') ? 'duration' : task.repeatMode;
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
        syncOptionsUI();
        if (isRunning) {
            saveBtn.textContent = 'Stop to Edit Tasks';
        } else {
            saveBtn.textContent = 'Save Task';
        }
    }

    function commitEditorChanges({ showSuccess = true, allowEmptyMessages = false } = {}) {
        const idx = getSelectedTaskIndex();
        const task = state.tasks[idx];
        const lastEligible = getLastEligibleEndlessIndex(state.tasks, state.options.loopQueue);
        const allowEndless = !state.options.loopQueue && idx === lastEligible;

        const name = taskNameInput.value.trim() || `Task ${idx + 1}`;
        const messagesText = msgInput.value;
        const multiMode = multiModeSelect.value;
        const batchGapSec = parseFloat(batchGapInput.value);
        const intervalSec = parseFloat(cdInput.value);
        const randomDelaySec = parseFloat(randInput.value);
        let repeatMode = modeSelect.value;
        const repeatCount = parseInt(countInput.value, 10);
        const repeatDurationMin = parseFloat(durInput.value);

        if (!allowEndless && repeatMode === 'endless') {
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
            const err = validateTask(candidate, idx);
            if (err) {
                showNotice(err, 'error');
                return false;
            }
        } else {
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
        const enabledCount = getEnabledTaskIndices().length;
        taskCountLabel.textContent = `Task Queue (${enabledCount}/${state.tasks.length} active)`;
        taskListEl.innerHTML = '';

        state.tasks.forEach((task, idx) => {
            const item = document.createElement('div');
            const isSelected = task.id === selectedTaskId;
            const isActiveRun = isRunning && !isPaused && idx === activeTaskIndex;
            const isPausedRun = isRunning && isPaused && idx === activeTaskIndex;
            const isDoneRun = completedTaskIndices.has(idx);
            const isDisabledTask = task.enabled === false;

            item.className = 'ac-task-item'
                + (isSelected ? ' selected' : '')
                + (isActiveRun ? ' active-run' : '')
                + (isPausedRun ? ' paused-run' : '')
                + (isDoneRun ? ' done-run' : '')
                + (isDisabledTask ? ' disabled-task' : '');

            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'ac-task-check';
            check.checked = !isDisabledTask;
            check.disabled = isRunning;
            check.title = isDisabledTask ? 'Enable task' : 'Disable task';
            check.addEventListener('click', (e) => e.stopPropagation());
            check.addEventListener('change', (e) => {
                e.stopPropagation();
                toggleTaskEnabled(idx, check.checked);
            });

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

            const dupBtn = document.createElement('button');
            dupBtn.type = 'button';
            dupBtn.className = 'ac-icon-btn';
            dupBtn.textContent = '⧉';
            dupBtn.title = 'Duplicate task';
            dupBtn.disabled = isRunning;
            dupBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                duplicateTask(idx);
            });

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

            actions.appendChild(dupBtn);
            actions.appendChild(upBtn);
            actions.appendChild(downBtn);
            actions.appendChild(delBtn);

            item.appendChild(check);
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

    function applyNormalizedTaskMutation(convertedNames) {
        saveState();
        renderTaskList();
        syncEditorFromSelectedTask();
        updateRuntimeUI();

        if (convertedNames.length > 0) {
            const reason = state.options.loopQueue
                ? 'Loop Queue requires finite tasks'
                : 'only the last enabled task can be Continuous';
            showNotice(`${convertedNames.join(', ')} switched to Duration (${reason}).`, 'info', 4500);
        } else {
            hideNotice();
        }
    }

    function addTask() {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const nextNum = state.tasks.length + 1;
        const newTask = createTask({
            name: `Task ${nextNum}`,
            enabled: true,
            repeatMode: 'duration',
            repeatDurationMin: 5
        }, state.tasks.length);

        state.tasks.push(newTask);
        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        selectedTaskId = newTask.id;
        applyNormalizedTaskMutation(convertedNames);
    }

    function duplicateTask(idx) {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const source = state.tasks[idx];
        if (!source) return;

        const baseName = source.name.replace(/\s*\(Copy\)$/i, '').trim() || `Task ${idx + 1}`;
        const copyName = `${baseName} (Copy)`.slice(0, 40);
        const cloned = createTask({
            ...source,
            id: undefined,
            name: copyName
        }, idx + 1);

        state.tasks.splice(idx + 1, 0, cloned);
        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        selectedTaskId = cloned.id;
        applyNormalizedTaskMutation(convertedNames);
    }

    function toggleTaskEnabled(idx, enabled) {
        if (isRunning) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });
        if (!state.tasks[idx]) return;

        state.tasks[idx].enabled = Boolean(enabled);
        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        applyNormalizedTaskMutation(convertedNames);
    }

    function moveTask(fromIdx, toIdx) {
        if (isRunning) return;
        if (toIdx < 0 || toIdx >= state.tasks.length) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const [moved] = state.tasks.splice(fromIdx, 1);
        state.tasks.splice(toIdx, 0, moved);

        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        applyNormalizedTaskMutation(convertedNames);
    }

    function deleteTask(idx) {
        if (isRunning || state.tasks.length <= 1) return;
        commitEditorChanges({ showSuccess: false, allowEmptyMessages: true });

        const removed = state.tasks.splice(idx, 1)[0];
        const { tasks, convertedNames } = normalizeTasks(state.tasks, state.options.loopQueue);
        state.tasks = tasks;
        if (removed && removed.id === selectedTaskId) {
            const nextSel = state.tasks[Math.min(idx, state.tasks.length - 1)];
            selectedTaskId = nextSel.id;
        }
        applyNormalizedTaskMutation(convertedNames);
    }

    // === RUNTIME STATUS UI ===
    function updateRuntimeUI() {
        runBtn.textContent = isRunning ? 'Stop' : 'Start';
        runBtn.classList.toggle('running', isRunning);

        pauseBtn.style.display = isRunning ? 'inline-block' : 'none';
        pauseBtn.textContent = isPaused ? 'Resume' : 'Pause';
        pauseBtn.classList.toggle('paused', isPaused);

        skipBtn.style.display = (isRunning && !isPaused) ? 'inline-block' : 'none';
        skipBtn.disabled = !canSkipTask();

        const dotClass = isRunning
            ? (isPaused ? 'paused' : 'running')
            : (lastRunResult === 'completed' ? 'completed' : '');
        liveDot.className = `ac-live-dot ${dotClass}`.trim();
        launcherDot.className = `ac-live-dot ${dotClass}`.trim();

        const enabledIndices = getEnabledTaskIndices();
        const enabledTotal = enabledIndices.length;

        if (!isRunning) {
            if (lastRunResult === 'completed') {
                statusMain.textContent = 'Completed';
                statusSub.textContent = `Finished ${enabledTotal} task${enabledTotal > 1 ? 's' : ''}`;
                launcherText.textContent = 'Auto Chat';
            } else {
                statusMain.textContent = 'Idle';
                statusSub.textContent = `${enabledTotal} active task${enabledTotal !== 1 ? 's' : ''}`
                    + (state.options.loopQueue ? ' • Loop' : '');
                launcherText.textContent = 'Auto Chat';
            }
            return;
        }

        const task = state.tasks[activeTaskIndex];
        const pos = Math.max(1, enabledIndices.indexOf(activeTaskIndex) + 1);
        const prefix = state.options.loopQueue
            ? `Loop #${loopCycle} • ${pos}/${enabledTotal}`
            : `Task ${pos}/${enabledTotal}`;

        if (isPaused) {
            statusMain.textContent = `Paused • ${task ? task.name : ''}`;
            const frozenSec = Math.ceil(pausedRemainingDelayMs / 1000);
            if (!task) {
                statusSub.textContent = 'Paused';
            } else if (task.repeatMode === 'count') {
                statusSub.textContent = `${sentCount}/${task.repeatCount} sent • Next ${frozenSec}s`;
            } else if (task.repeatMode === 'duration') {
                statusSub.textContent = `${sentCount} sent • ${formatMMSS(pausedRemainingDurMs)} left`;
            } else {
                statusSub.textContent = `${sentCount} sent • Continuous`;
            }
            launcherText.textContent = `Paused • T${pos}/${enabledTotal}`;
            return;
        }

        if (statusOverride) {
            statusMain.textContent = statusOverride;
            statusSub.textContent = task ? task.name : '';
            launcherText.textContent = `T${pos}/${enabledTotal} • ...`;
            return;
        }

        const remaining = Math.max(0, Math.ceil((nextSendTime - Date.now()) / 1000));
        statusMain.textContent = `${prefix} • ${task ? task.name : ''}`;

        if (!task) {
            statusSub.textContent = `Next in ${remaining}s`;
            launcherText.textContent = `T${pos}/${enabledTotal} • ${remaining}s`;
        } else if (task.repeatMode === 'count') {
            statusSub.textContent = `Next ${remaining}s • ${sentCount}/${task.repeatCount} sent`;
            launcherText.textContent = `T${pos}/${enabledTotal} • ${remaining}s`;
        } else if (task.repeatMode === 'duration') {
            const remDur = formatMMSS(endTime - Date.now());
            statusSub.textContent = `Next ${remaining}s • ${sentCount} sent • ${remDur} left`;
            launcherText.textContent = `T${pos}/${enabledTotal} • ${remDur}`;
        } else {
            statusSub.textContent = `Next ${remaining}s • ${sentCount} sent • Continuous`;
            launcherText.textContent = `T${pos}/${enabledTotal} • ${remaining}s`;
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
    pauseBtn.addEventListener('click', togglePause);
    skipBtn.addEventListener('click', skipCurrentTask);

    // === INITIAL RENDER ===
    root.classList.toggle('ac-minimized', state.ui.viewMode === 'minimized');
    root.classList.toggle('ac-hidden', state.ui.viewMode === 'hidden');
    syncOptionsUI();
    renderTaskList();
    syncEditorFromSelectedTask();
    updateRuntimeUI();
    requestAnimationFrame(ensureInViewport);
})();
