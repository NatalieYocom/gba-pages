"use strict";
/*
 Copyright (C) 2012-2019 Grant Galitz

 Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

 The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
var IodineGUI = {
    Iodine: null,
    Blitter: null,
    coreTimerID: null,
    GUITimerID: null,
    toMap: null,
    toMapIndice: 0,
    suspended: false,
    isPlaying: false,
    startTime: (+(new Date()).getTime()),
    mixerInput: null,
    currentSpeed: [false, 0],
    gamepad: {
        apiID: undefined,
        timerID: undefined,
        keybinds: undefined,
        axes: {
            last: undefined,
            cur: [],
            changed: []
        },
        buttons: {
            last: undefined,
            cur: [],
            changed: []
        }
    },
    defaults: {
        timerRate: 8,
        sound: true,
        volume: 1,
        skipBoot: true,
        toggleSmoothScaling: false,
        toggleDynamicSpeed: false,
        toggleOffthreadGraphics: false,
        toggleOffthreadCPU: false,
        keyZonesGBA: [
            88, // A: X
            90, // B: Z
            16, // Select: Shift
            13, // Start: Enter
            39, // Right
            37, // Left
            38, // Up
            40, // Down
            83, // R: S
            65  // L: A
        ],
        keyZonesControl: [
            55, // Volume Down: 7
            56, // Volume Up: 8
            52, // Speed Up: 4
            51, // Slow Down: 3
            53, // Reset Speed: 5
            54, // Toggle Fullscreen: 6
            80, // Play/Pause: P
            82, // Restart: R
            49, // Quick Save: 1
            50  // Quick Load: 2
        ]
    }
};

window.onload = function () {
    const gameId = decodeURIComponent(window.location.hash.substring(1)).trim();
    if (!gameId) {
        window.location.replace("./index.html");
        return;
    }
    document.title = gameId;

    // 1. Initialize settings, core, timing, video, audio & save callbacks
    if (typeof registerDefaultSettings === "function") {
        try { registerDefaultSettings(); } catch (e) {}
    }
    registerIodineHandler();
    calculateTiming();
    registerBlitterHandler();
    registerAudioHandler();
    if (typeof registerSaveHandlers === "function") {
        try { registerSaveHandlers(); } catch (e) {}
    }

    // Bind GBA keyboard controls (from JoyPadGlueCode.js)
    if (typeof keyDown === "function") {
        document.addEventListener("keydown", keyDown, false);
    }
    if (typeof keyUp === "function") {
        document.addEventListener("keyup", keyUp, false);
    }

    // Unlock audio on first user gesture (required by Chrome/Safari autoplay policies)
    function unlockAudioOnGesture() {
        try {
            IodineGUI.Iodine.enableAudio();
            if (IodineGUI.mixerInput && IodineGUI.mixerInput.mixer && IodineGUI.mixerInput.mixer.audio) {
                var server = IodineGUI.mixerInput.mixer.audio;
                if (server.audioContext && server.audioContext.state === "suspended") {
                    server.audioContext.resume();
                }
            }
        } catch (e) {}
        document.removeEventListener("keydown", unlockAudioOnGesture);
        document.removeEventListener("pointerdown", unlockAudioOnGesture);
    }
    document.addEventListener("keydown", unlockAudioOnGesture);
    document.addEventListener("pointerdown", unlockAudioOnGesture);

    // Apply default volume & boot settings
    IodineGUI.Iodine.enableAudio();
    if (IodineGUI.mixerInput && typeof IodineGUI.mixerInput.setVolume === "function") {
        IodineGUI.mixerInput.setVolume(1);
    }
    if (typeof IodineGUI.Iodine.toggleSkipBootROM === "function") {
        IodineGUI.Iodine.toggleSkipBootROM(IodineGUI.defaults.skipBoot);
    }

    // 2. Auto-load BIOS (if present) and ROM from Binaries/<gameId>.gba
    bootFromHash(gameId);

    // 3. Auto-save every 10 seconds and on tab hide / close
    setInterval(() => triggerAutoSave(gameId), 10000);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") triggerAutoSave(gameId);
    });
    window.addEventListener("pagehide", () => triggerAutoSave(gameId));
    window.addEventListener("beforeunload", () => triggerAutoSave(gameId));
};

async function bootFromHash(gameId) {
    const emu = IodineGUI.Iodine;

    // Bind playStatusCallback so emu.play() never throws when calling this.playStatusCallback(1)
    if (typeof emu.attachPlayStatusHandler === "function") {
        emu.attachPlayStatusHandler(function (isPlaying) {
            IodineGUI.isPlaying = !!isPlaying;
        });
    }

    // Optional external BIOS (falls back to IodineGBAEnhanced's internal HLE BIOS if absent)
    try {
        const biosRes = await fetch("./Binaries/gba_bios.bin");
        if (biosRes.ok) {
            const biosBuf = await biosRes.arrayBuffer();
            emu.attachBIOS(new Uint8Array(biosBuf));
        }
    } catch (e) {}

    // Fetch ROM from Binaries/<gameId>.gba
    try {
        const romRes = await fetch(`./Binaries/${gameId}.gba`);
        if (!romRes.ok) throw new Error(`HTTP ${romRes.status}`);
        const romBuf = await romRes.arrayBuffer();
        emu.attachROM(new Uint8Array(romBuf));

        // Restore any backed-up SRAM save if available
        try {
            const raw = localStorage.getItem(`gba_sram_${gameId}`);
            if (raw && typeof emu.importSave === "function") {
                emu.importSave(new Uint8Array(JSON.parse(raw)));
            }
        } catch (e) {}

        // Start core frame timer and begin emulation
        initTimer();
        emu.play();
        IodineGUI.isPlaying = true;
    } catch (err) {
        console.error(`Failed to load ./Binaries/${gameId}.gba:`, err);
    }
}

function triggerAutoSave(gameId) {
    const emu = IodineGUI.Iodine;
    if (!emu || !IodineGUI.isPlaying) return;
    try {
        if (typeof exportSave === "function") {
            exportSave();
        }
        if (typeof emu.exportSave === "function") {
            const saveData = emu.exportSave();
            if (saveData && saveData.length > 0) {
                localStorage.setItem(`gba_sram_${gameId}`, JSON.stringify(Array.from(saveData)));
            }
        }
    } catch (e) {}
}

function registerIodineHandler() {
    // Run on main thread so GitHub Pages works without SharedArrayBuffer COOP/COEP headers
    IodineGUI.Iodine = new GameBoyAdvanceEmulator();
}

function registerBeforeUnloadHandler(e) {
    IodineGUI.Iodine.pause();
    if (e.preventDefault) {
        e.preventDefault();
    }
    return "IodineGBA needs to process your save data, leaving now may result in not saving current data.";
}

function initTimer() {
    IodineGUI.Iodine.setIntervalRate(+IodineGUI.defaults.timerRate);
    IodineGUI.coreTimerID = setInterval(function () {
        IodineGUI.Iodine.timerCallback(((+(new Date()).getTime()) - (+IodineGUI.startTime)) >>> 0);
    }, IodineGUI.defaults.timerRate | 0);
}

function calculateTiming() {
    IodineGUI.Iodine.setIntervalRate(+IodineGUI.defaults.timerRate);
}

function startTimer() {
    IodineGUI.coreTimerID = setInterval(function () {
        IodineGUI.Iodine.timerCallback(((+(new Date()).getTime()) - (+IodineGUI.startTime)) >>> 0);
    }, IodineGUI.defaults.timerRate | 0);
}

function updateTimer(newRate) {
    newRate = newRate | 0;
    if ((newRate | 0) != (IodineGUI.defaults.timerRate | 0)) {
        IodineGUI.defaults.timerRate = newRate | 0;
        IodineGUI.Iodine.setIntervalRate(+IodineGUI.defaults.timerRate);
        if (IodineGUI.isPlaying) {
            if (IodineGUI.coreTimerID) {
                clearInterval(IodineGUI.coreTimerID);
            }
            initTimer();
        }
    }
}

function registerBlitterHandler() {
    IodineGUI.Blitter = new GfxGlueCode(240, 160);
    IodineGUI.Blitter.attachCanvas(document.getElementById("emulator_target"));
    IodineGUI.Iodine.attachGraphicsFrameHandler(IodineGUI.Blitter);
    IodineGUI.Blitter.attachGfxPostCallback(function () {
        if (IodineGUI.currentSpeed[0]) {
            var speedDOM = document.getElementById("speed");
            if (speedDOM) {
                speedDOM.textContent = "Speed: " + IodineGUI.currentSpeed[1] + "%";
            }
        }
    });
}

function registerAudioHandler() {
    var Mixer = new GlueCodeMixer(document.getElementById("play"));
    IodineGUI.mixerInput = new GlueCodeMixerInput(Mixer);
    IodineGUI.Iodine.attachAudioHandler(IodineGUI.mixerInput);
}
