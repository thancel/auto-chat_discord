// ==UserScript==
// @name         Auto Chat Discord
// @namespace    http://tampermonkey.net/
// @version      1.8
// @author       @thancel (https://github.com/thancel)
// @description  Automated Discord Web message scheduler with multi-message queue, live countdown, and persistent settings
// @match        https://discord.com/channels/*
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEY = 'discord_autochat_settings_v2';

    const defaultSettings = {
        messagesText: '',
        multiMode: 'sequence', // 'sequence' | 'batch' | 'random'
        batchGapSec: 1.5,
        intervalSec: 30,
        randomDelaySec: 2,
        repeatMode: 'endless', // 'endless' | 'count' | 'duration'
        repeatCount: 10,
        repeatDurationMin: 5
    };

    function loadSettings() {
        try {
            const raw = GM_getValue(STORAGE_KEY, null);
            if (!raw) return { ...defaultSettings };
            const saved = JSON.parse(raw);
            if (!saved.messagesText && saved.message) {
                saved.messagesText = saved.message;
            }
            return { ...defaultSettings, ...saved };
        } catch {
            return { ...defaultSettings };
        }
    }

    function saveSettings(newSettings) {
        try {
            GM_setValue(STORAGE_KEY, JSON.stringify(newSettings));
        } catch (err) {
            console.warn('[AutoChat] Failed to persist settings:', err);
        }
    }

    let settings = loadSettings();
    let isRunning = false;
    let runToken = 0;
    let timerId = null;
    let countdownId = null;
    let endTimerId = null;
    let nextSendTime = 0;
    let sentCount = 0;
    let seqIndex = 0;
    let endTime = 0;

    function getMessageList() {
        return String(settings.messagesText || '')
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
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
    }

    function sendSingleMessage(msg) {
        return new Promise((resolve) => {
            const inputBox = getChatInput();
            if (!inputBox) {
                console.warn('[AutoChat] Chat input element not found. Ensure a channel is open.');
                resolve(false);
                return;
            }

            placeCursorInside(inputBox);

            setTimeout(() => {
                const dt = new DataTransfer();
                dt.setData('text/plain', msg);
                const pasteEvent = new ClipboardEvent('paste', {
                    clipboardData: dt,
                    bubbles: true,
                    cancelable: true
                });
                inputBox.dispatchEvent(pasteEvent);

                if (!inputBox.textContent.includes(msg)) {
                    document.execCommand('insertText', false, msg);
                }

                setTimeout(() => {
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
                    console.log(`[AutoChat] Dispatched "${msg}" (cycle ${sentCount}) at ${new Date().toLocaleTimeString()}`);
                    resolve(true);
                }, 500);
            }, 200);
        });
    }

    async function runCycle(token) {
        const list = getMessageList();
        if (list.length === 0) {
            console.warn('[AutoChat] Message queue is empty.');
            stopRun();
            return false;
        }

        if (settings.multiMode === 'batch') {
            const gapMs = Math.max(500, Number(settings.batchGapSec) * 1000);
            for (let i = 0; i < list.length; i++) {
                if (!isRunning || token !== runToken) return false;
                await sendSingleMessage(list[i]);
                if (i < list.length - 1 && isRunning && token === runToken) {
                    await sleep(gapMs);
                }
            }
        } else if (settings.multiMode === 'random') {
            const msg = list[Math.floor(Math.random() * list.length)];
            await sendSingleMessage(msg);
        } else {
            const msg = list[seqIndex % list.length];
            seqIndex = (seqIndex + 1) % list.length;
            await sendSingleMessage(msg);
        }

        return isRunning && token === runToken;
    }

    function formatMMSS(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const s = String(totalSec % 60).padStart(2, '0');
        return `${m}:${s}`;
    }

    function updateCountdown() {
        if (!isRunning) return;
        const remaining = Math.max(0, Math.ceil((nextSendTime - Date.now()) / 1000));

        if (settings.repeatMode === 'count') {
            updateStartButton(`Stop (${remaining}s | ${sentCount}/${settings.repeatCount})`);
        } else if (settings.repeatMode === 'duration') {
            const remDur = formatMMSS(endTime - Date.now());
            updateStartButton(`Stop (${remaining}s | ${remDur})`);
        } else {
            updateStartButton(`Stop (${remaining}s)`);
        }
    }

    function stopRun() {
        isRunning = false;
        runToken++;
        clearTimeout(timerId);
        clearTimeout(endTimerId);
        clearInterval(countdownId);
        timerId = null;
        endTimerId = null;
        countdownId = null;
        updateStartButton('Start Auto Chat');
    }

    function scheduleNext() {
        if (!isRunning) return;

        if (settings.repeatMode === 'count' && sentCount >= settings.repeatCount) {
            stopRun();
            return;
        }

        if (settings.repeatMode === 'duration' && Date.now() >= endTime) {
            stopRun();
            return;
        }

        clearTimeout(timerId);
        clearInterval(countdownId);

        const baseMs = Number(settings.intervalSec) * 1000;
        const jitterMs = Math.floor(Math.random() * Number(settings.randomDelaySec) * 1000);
        const delay = baseMs + jitterMs;

        if (settings.repeatMode === 'duration' && Date.now() + delay > endTime) {
            nextSendTime = endTime;
            updateCountdown();
            countdownId = setInterval(updateCountdown, 500);
            return;
        }

        nextSendTime = Date.now() + delay;
        updateCountdown();
        countdownId = setInterval(updateCountdown, 500);

        const token = runToken;
        timerId = setTimeout(async () => {
            if (!isRunning || token !== runToken) return;
            clearInterval(countdownId);
            sentCount++;
            updateStartButton('Sending...');
            const ok = await runCycle(token);
            if (ok) {
                scheduleNext();
            }
        }, delay);
    }

    async function startRun() {
        if (getMessageList().length === 0) {
            alert('Configure at least 1 message in Settings first.');
            return;
        }

        isRunning = true;
        runToken++;
        const token = runToken;
        sentCount = 1;
        seqIndex = 0;

        if (settings.repeatMode === 'duration') {
            const durationMs = Number(settings.repeatDurationMin) * 60 * 1000;
            endTime = Date.now() + durationMs;
            clearTimeout(endTimerId);
            endTimerId = setTimeout(() => {
                if (isRunning && token === runToken) stopRun();
            }, durationMs);
        }

        updateStartButton('Mengirim...');
        const ok = await runCycle(token);
        if (ok) {
            scheduleNext();
        }
    }

    function toggleRun() {
        if (isRunning) {
            stopRun();
        } else {
            startRun();
        }
    }

    // === UI CONTAINER ===
    const container = document.createElement('div');
    Object.assign(container.style, {
        position: 'fixed',
        bottom: '80px',
        right: '20px',
        zIndex: '99999',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: '8px',
        fontFamily: 'sans-serif'
    });

    // === PANEL SETTINGS ===
    const panel = document.createElement('div');
    Object.assign(panel.style, {
        display: 'none',
        backgroundColor: '#2b2d31',
        color: '#f2f3f5',
        padding: '12px',
        borderRadius: '10px',
        boxShadow: '0 4px 16px rgba(0,0,0,0.45)',
        border: '1px solid #3f4147',
        width: '260px',
        maxHeight: '80vh',
        overflowY: 'auto',
        fontSize: '12px'
    });

    const inputStyle = 'width:100%; box-sizing:border-box; padding:6px 8px; margin-bottom:8px; border-radius:6px; border:1px solid #1e1f22; background:#1e1f22; color:#fff; outline:none; font-family:inherit; font-size:12px;';

    panel.innerHTML = `
        <div style="font-weight:bold; margin-bottom:10px; font-size:13px;">⚙️ Auto Chat Settings</div>

        <label style="display:block; margin-bottom:4px; color:#b5bac1;">Messages (one per line)</label>
        <textarea id="ac-msg" rows="3" placeholder="Enter messages, one per line..." style="${inputStyle} resize:vertical;"></textarea>

        <label style="display:block; margin-bottom:4px; color:#b5bac1;">Dispatch Mode</label>
        <select id="ac-multimode" style="${inputStyle}">
            <option value="sequence">Sequential (1 message / interval)</option>
            <option value="batch">Batch (all per cycle)</option>
            <option value="random">Random (1 message / interval)</option>
        </select>

        <div id="ac-batchgap-wrap" style="display:none;">
            <label style="display:block; margin-bottom:4px; color:#b5bac1;">Inter-message Delay (sec)</label>
            <input id="ac-batchgap" type="number" min="0.5" step="0.5" style="${inputStyle}">
        </div>

        <label style="display:block; margin-bottom:4px; color:#b5bac1;">Interval / Cooldown (sec)</label>
        <input id="ac-cd" type="number" min="1" step="1" style="${inputStyle}">

        <label style="display:block; margin-bottom:4px; color:#b5bac1;">Random Jitter (sec)</label>
        <input id="ac-rand" type="number" min="0" step="1" style="${inputStyle}">

        <label style="display:block; margin-bottom:4px; color:#b5bac1;">Repeat Mode</label>
        <select id="ac-mode" style="${inputStyle}">
            <option value="endless">Continuous</option>
            <option value="count">Fixed Count</option>
            <option value="duration">Duration (min)</option>
        </select>

        <div id="ac-count-wrap" style="display:none;">
            <label style="display:block; margin-bottom:4px; color:#b5bac1;">Repeat Count</label>
            <input id="ac-count" type="number" min="1" step="1" style="${inputStyle}">
        </div>

        <div id="ac-dur-wrap" style="display:none;">
            <label style="display:block; margin-bottom:4px; color:#b5bac1;">Duration (min)</label>
            <input id="ac-dur" type="number" min="0.5" step="0.5" style="${inputStyle}">
        </div>

        <button id="ac-save" type="button" style="width:100%; padding:7px; margin-top:2px; background:#5865f2; color:#fff; border:none; border-radius:6px; font-weight:bold; cursor:pointer;">Save</button>
    `;

    panel.querySelectorAll('input, select, textarea').forEach(el => {
        el.addEventListener('keydown', e => e.stopPropagation());
        el.addEventListener('keyup', e => e.stopPropagation());
    });

    const msgInput = panel.querySelector('#ac-msg');
    const multiModeSelect = panel.querySelector('#ac-multimode');
    const batchGapWrap = panel.querySelector('#ac-batchgap-wrap');
    const batchGapInput = panel.querySelector('#ac-batchgap');
    const cdInput = panel.querySelector('#ac-cd');
    const randInput = panel.querySelector('#ac-rand');
    const modeSelect = panel.querySelector('#ac-mode');
    const countWrap = panel.querySelector('#ac-count-wrap');
    const countInput = panel.querySelector('#ac-count');
    const durWrap = panel.querySelector('#ac-dur-wrap');
    const durInput = panel.querySelector('#ac-dur');
    const saveBtn = panel.querySelector('#ac-save');

    function updateModeFields() {
        const mode = modeSelect.value;
        countWrap.style.display = mode === 'count' ? 'block' : 'none';
        durWrap.style.display = mode === 'duration' ? 'block' : 'none';
        batchGapWrap.style.display = multiModeSelect.value === 'batch' ? 'block' : 'none';
    }

    modeSelect.addEventListener('change', updateModeFields);
    multiModeSelect.addEventListener('change', updateModeFields);

    function syncInputs() {
        msgInput.value = settings.messagesText;
        multiModeSelect.value = settings.multiMode;
        batchGapInput.value = settings.batchGapSec;
        cdInput.value = settings.intervalSec;
        randInput.value = settings.randomDelaySec;
        modeSelect.value = settings.repeatMode;
        countInput.value = settings.repeatCount;
        durInput.value = settings.repeatDurationMin;
        updateModeFields();
    }

    saveBtn.addEventListener('click', () => {
        const newMessagesText = msgInput.value;
        const parsedLines = newMessagesText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const newMultiMode = multiModeSelect.value;
        const newBatchGap = parseFloat(batchGapInput.value);
        const newCd = parseFloat(cdInput.value);
        const newRand = parseFloat(randInput.value);
        const newMode = modeSelect.value;
        const newCount = parseInt(countInput.value, 10);
        const newDur = parseFloat(durInput.value);

        if (parsedLines.length === 0) return alert('Please enter at least 1 message.');
        if (newMultiMode === 'batch' && (isNaN(newBatchGap) || newBatchGap < 0.5)) {
            return alert('Inter-message delay must be at least 0.5 seconds.');
        }
        if (isNaN(newCd) || newCd < 1) return alert('Interval must be at least 1 second.');
        if (newMode === 'count' && (isNaN(newCount) || newCount < 1)) return alert('Repeat count must be at least 1.');
        if (newMode === 'duration' && (isNaN(newDur) || newDur <= 0)) return alert('Duration must be greater than 0 minutes.');

        settings = {
            messagesText: newMessagesText,
            multiMode: newMultiMode,
            batchGapSec: isNaN(newBatchGap) || newBatchGap < 0.5 ? 1.5 : newBatchGap,
            intervalSec: newCd,
            randomDelaySec: isNaN(newRand) || newRand < 0 ? 0 : newRand,
            repeatMode: newMode,
            repeatCount: isNaN(newCount) || newCount < 1 ? 10 : newCount,
            repeatDurationMin: isNaN(newDur) || newDur <= 0 ? 5 : newDur
        };
        saveSettings(settings);

        if (isRunning) {
            clearTimeout(timerId);
            clearTimeout(endTimerId);
            if (settings.repeatMode === 'duration') {
                const durationMs = Number(settings.repeatDurationMin) * 60 * 1000;
                endTime = Date.now() + durationMs;
                endTimerId = setTimeout(() => {
                    if (isRunning) stopRun();
                }, durationMs);
            }
            scheduleNext();
        }

        panel.style.display = 'none';
    });

    // === BARIS TOMBOL (START + SETTINGS) ===
    const btnRow = document.createElement('div');
    Object.assign(btnRow.style, {
        display: 'flex',
        gap: '6px',
        alignItems: 'center'
    });

    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    function updateStartButton(text) {
        startBtn.textContent = text;
        startBtn.style.backgroundColor = isRunning ? '#d9534f' : '#28a745';
    }

    Object.assign(startBtn.style, {
        padding: '8px 14px',
        color: '#fff',
        border: 'none',
        borderRadius: '8px',
        fontWeight: 'bold',
        cursor: 'pointer',
        boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
        fontSize: '13px',
        minWidth: '135px'
    });
    updateStartButton('Start Auto Chat');
    startBtn.addEventListener('click', toggleRun);

    const gearBtn = document.createElement('button');
    gearBtn.type = 'button';
    gearBtn.textContent = '⚙️';
    gearBtn.title = 'Settings';
    Object.assign(gearBtn.style, {
        padding: '8px 10px',
        backgroundColor: '#313338',
        color: '#fff',
        border: '1px solid #4e5058',
        borderRadius: '8px',
        cursor: 'pointer',
        boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
        fontSize: '13px'
    });

    gearBtn.addEventListener('click', () => {
        const isHidden = panel.style.display === 'none';
        if (isHidden) {
            syncInputs();
            panel.style.display = 'block';
        } else {
            panel.style.display = 'none';
        }
    });

    btnRow.appendChild(startBtn);
    btnRow.appendChild(gearBtn);
    container.appendChild(panel);
    container.appendChild(btnRow);
    document.body.appendChild(container);
})();
