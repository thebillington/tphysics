/**
 * The tphysics browser editor.
 *
 * This file deliberately has no static imports. Local Save/Load and the GitHub
 * layer are loaded as guarded dynamic imports later, so a broken sync module can
 * never stop CodeMirror, the Pyodide worker or Run from starting.
 */
        const editor = CodeMirror.fromTextArea(document.getElementById('code-editor'), {
            mode: 'python',
            theme: 'dracula',
            lineNumbers: true,
            indentUnit: 4,
            tabSize: 4,
            indentWithTabs: false,
            extraKeys: {
                'Ctrl-/': 'toggleComment',
                'Cmd-/': 'toggleComment',
            },
            viewportMargin: Infinity,
        });

        // og/capture.py evaluates `editor.setValue(...)` in page scope.
        window.editor = editor;

        editor.on('focus', () => {
            if (tickRunning) stopCode();
        });

        const runBtn = document.getElementById('run-btn');
        const stopBtn = document.getElementById('stop-btn');
        const statusEl = document.getElementById('status');
        const consoleEl = document.getElementById('console');
        const canvas = document.getElementById('game-canvas');
        const fileIndicator = document.getElementById('file-indicator');
        const saveBtn = document.getElementById('save-btn');
        const loadBtn = document.getElementById('load-btn');
        const downloadBtn = document.getElementById('download-btn');
        const copyBtn = document.getElementById('copy-btn');
        const resizeHandle = document.getElementById('resize-handle');
        const canvasPanel = document.querySelector('.canvas-panel');

        let worker = null;
        let workerReady = false;
        let offscreenCanvas = null;
        let tickRunning = false;
        let currentFileName = null;
        let lastSavedCode = editor.getValue();
        let dirty = false;
        const GAME_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ']);

        let isResizing = false;
        const originalAspect = canvas.width / canvas.height;

        resizeHandle.addEventListener('mousedown', (e) => {
            isResizing = true;
            resizeHandle.classList.add('active');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });
        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;
            const mainRect = document.querySelector('main').getBoundingClientRect();
            const newWidth = mainRect.right - e.clientX;
            const clampedWidth = Math.max(400, Math.min(1000, newWidth));
            canvasPanel.style.width = clampedWidth + 'px';
        });
        document.addEventListener('mouseup', () => {
            if (isResizing) {
                isResizing = false;
                resizeHandle.classList.remove('active');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
        });

        const hResizeHandle = document.getElementById('h-resize-handle');
        const consoleWrapper = document.querySelector('.console-wrapper');
        const canvasWrapper = document.querySelector('.canvas-wrapper');
        let isHResizing = false;

        hResizeHandle.addEventListener('mousedown', (e) => {
            isHResizing = true;
            hResizeHandle.classList.add('active');
            document.body.style.cursor = 'row-resize';
            document.body.style.userSelect = 'none';
        });
        document.addEventListener('mousemove', (e) => {
            if (!isHResizing) return;
            const canvasRect = canvasWrapper.getBoundingClientRect();
            const newConsoleHeight = window.innerHeight - e.clientY - 56 - 10;
            const minConsoleHeight = 80;
            const maxConsoleHeight = canvasRect.height - 100;
            consoleWrapper.style.height = Math.max(minConsoleHeight, Math.min(maxConsoleHeight, newConsoleHeight)) + 'px';
        });
        // The canvas is drag-resizable, so the editor pane can shrink on a wide
        // screen. Collapse the toolbar from the pane's own width, not the viewport.
        const editorPanel = document.querySelector('.editor-panel');
        if (editorPanel && typeof ResizeObserver === 'function') {
            new ResizeObserver((entries) => {
                const width = entries[0] ? entries[0].contentRect.width : 1000;
                document.body.classList.toggle('toolbar-compact', width < 520);
            }).observe(editorPanel);
        }

        document.addEventListener('mouseup', () => {
            if (isHResizing) {
                isHResizing = false;
                hResizeHandle.classList.remove('active');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
        });

        let uncommitted = false;
        let indicatorNote = 'not in GitHub yet';

        function updateFileIndicator() {
            const name = currentFileName || 'untitled';
            fileIndicator.textContent = dirty ? '\u2022 ' + name : name;
            fileIndicator.title = currentFileName
                ? name + ' \u2014 saved on this device \u00b7 ' + indicatorNote
                : 'Not saved yet';
        }

        function markDirty() {
            const code = editor.getValue();
            dirty = code !== lastSavedCode;
            updateFileIndicator();
        }

        editor.on('change', markDirty);

        /**
         * Actions are supplied by the local layer and upgraded by the GitHub
         * layer. editor.js never imports either: it only calls the live map.
         */
        const actions = {
            save: null,
            confirmLeave: null,
            openLoad: null,
            commit: null,
            discard: null,
            deleteProgram: null,
            checkGitHub: null,
        };

        function anyDialogOpen() {
            return Boolean(
                document.querySelector(
                    '.commit-overlay:not(.hidden), .conflict-overlay:not(.hidden), ' +
                        '.sync-overlay:not(.hidden), .dialog-overlay, ' +
                        '#load-overlay:not(.hidden), #readme-overlay:not(.hidden)',
                ),
            );
        }

        function runAction(name, ...args) {
            const action = actions[name];
            if (typeof action === 'function') {
                return action(...args);
            }
            if (name === 'checkGitHub') {
                showStatus('GitHub is not connected yet', '');
                return undefined;
            }
            showStatus('That action is not available yet', '');
            return undefined;
        }

        const host = {
            getCode: () => editor.getValue(),
            setCode: (code) => {
                editor.setValue(code);
            },
            getName: () => currentFileName,
            setName: (name) => {
                currentFileName = typeof name === 'string' && name !== '' ? name : null;
                updateFileIndicator();
                if (typeof host.onStateChange === 'function') {
                    host.onStateChange();
                }
            },
            isDirty: () => dirty,
            getLastSaved: () => lastSavedCode,
            markSaved: (code) => {
                lastSavedCode = code;
                dirty = false;
                updateFileIndicator();
                if (typeof host.onStateChange === 'function') {
                    host.onStateChange();
                }
            },
            showStatus,
            clearConsole,
            stopIfRunning: () => {
                if (tickRunning) stopCode();
            },
            anyDialogOpen,
            onStateChange: null,
            syncUnavailable: () => {
                saveBtn.disabled = true;
                loadBtn.disabled = true;
                saveBtn.title = 'Saving is unavailable because the storage layer did not load';
                loadBtn.title = 'Opening a saved program is unavailable';
                showStatus('Saving is unavailable. Download still works.', 'error');
            },
            setUncommitted: (value) => {
                uncommitted = Boolean(value);
            },
            setIndicatorNote: (note) => {
                indicatorNote =
                    typeof note === 'string' && note !== '' ? note : 'not in GitHub yet';
                updateFileIndicator();
            },
            registerActions: (partial) => {
                if (!partial || typeof partial !== 'object') {
                    return;
                }
                for (const key of Object.keys(actions)) {
                    if (typeof partial[key] === 'function') {
                        actions[key] = partial[key];
                    }
                }
            },
            runAction,
        };

        saveBtn.addEventListener('click', () => {
            void runAction('save');
        });
        loadBtn.addEventListener('click', () => {
            void runAction('openLoad');
        });

        downloadBtn.addEventListener('click', () => {
            const code = editor.getValue();
            const name = (currentFileName || 'untitled') + '.py';
            const blob = new Blob([code], { type: 'text/x-python' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.click();
            URL.revokeObjectURL(url);
        });

        copyBtn.addEventListener('click', () => {
            navigator.clipboard.writeText(editor.getValue()).then(() => {
                showStatus('Copied to clipboard', 'ready');
            });
        });

        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                e.preventDefault();
                if (anyDialogOpen()) {
                    return;
                }
                void runAction('save');
            }
        });

        // A tab close is not the moment to explain a commit dialog. Ask the
        // browser for its generic warning while anything is at risk.
        window.addEventListener('beforeunload', (event) => {
            if (!dirty && !uncommitted) {
                return;
            }
            event.preventDefault();
            event.returnValue = '';
        });

        function log(msg) {
            consoleEl.textContent += msg + '\n';
            consoleEl.scrollTop = consoleEl.scrollHeight;
        }

        function clearConsole() {
            consoleEl.textContent = '';
        }

        function showStatus(text, type) {
            statusEl.textContent = text;
            statusEl.className = 'status' + (type ? ' status-' + type : '');
        }

        const MODULE_FILES = {
            '/modules/tphysics.py': 'tphysics.py',
            '/modules/turtle.py': 'modules/turtle.py',
            '/modules/tkinter/__init__.py': 'modules/tkinter/__init__.py',
            '/modules/tkinter/font.py': 'modules/tkinter/font.py',
        };

        const EXAMPLES = {
            'Basics': [
                { name: 'Drawing Shapes', path: 'examples/basics/drawing_shapes.py' },
                { name: 'Movement', path: 'examples/basics/movement.py' },
                { name: 'Key Presses', path: 'examples/basics/key_presses.py' },
                { name: 'Key Presses (Functions)', path: 'examples/basics/keys_presses_functions.py' },
                { name: 'Collisions', path: 'examples/basics/collisions.py' },
                { name: 'Detecting Clicks', path: 'examples/basics/detecting_clicks.py' },
                { name: 'Writing Text', path: 'examples/basics/writing_text.py' },
                { name: 'Text Alignment', path: 'examples/basics/text_align.py' },
                { name: 'Buttons', path: 'examples/basics/buttons_simple.py' },
                { name: 'Pause Button', path: 'examples/basics/buttons.py' },
                { name: 'Scenes', path: 'examples/basics/scenes.py' },
            ],
            'Games': [
                { name: 'Simple Chase', path: 'examples/games/chase_game_simple.py' },
                { name: 'Chase Game', path: 'examples/games/chase_game.py' },
                { name: 'Flappy Bird', path: 'examples/games/flappy_bird.py' },
                { name: 'Pong', path: 'examples/games/pong.py' },
                { name: 'Platformer', path: 'examples/games/platformer.py' },
                { name: 'Apple Catch', path: 'examples/games/apple_catch.py' },
                { name: 'Aim Trainer', path: 'examples/games/aim_trainer.py' },
                { name: 'Snowglobe', path: 'examples/lesson_plans/snowglobe.py' },
            ],
        };

        const exampleSelect = document.getElementById('example-select');
        for (const [group, items] of Object.entries(EXAMPLES)) {
            const optgroup = document.createElement('optgroup');
            optgroup.label = group;
            for (const g of items) {
                const opt = document.createElement('option');
                opt.value = g.path;
                opt.textContent = g.name;
                optgroup.appendChild(opt);
            }
            exampleSelect.appendChild(optgroup);
        }

        async function loadExample(path) {
            try {
                const resp = await fetch(path + '?t=' + Date.now());
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                const text = await resp.text();
                editor.setValue(text);
                lastSavedCode = text;
                dirty = false;
                updateFileIndicator();
                showStatus('Loaded: ' + path.split('/').pop().replace('.py', ''), 'ready');
            } catch (err) {
                log('Error loading example: ' + err.message);
            }
        }

        exampleSelect.addEventListener('change', async () => {
            if (!exampleSelect.value) {
                return;
            }
            const proceed = actions.confirmLeave
                ? await actions.confirmLeave()
                : !dirty || confirm('You have unsaved changes. Discard them?');
            if (!proceed) {
                exampleSelect.value = '';
                return;
            }
            if (tickRunning) stopCode();
            clearConsole();
            await loadExample(exampleSelect.value);
            currentFileName = null;
            lastSavedCode = editor.getValue();
            dirty = false;
            updateFileIndicator();
            if (typeof host.onStateChange === 'function') {
                host.onStateChange();
            }
            exampleSelect.value = '';
        });

        async function fetchModuleSources() {
            const sources = {};
            const bust = '?t=' + Date.now();
            for (const [dest, src] of Object.entries(MODULE_FILES)) {
                const resp = await fetch(src + bust);
                if (!resp.ok) throw new Error(`Failed to load ${src}: ${resp.status}`);
                sources[dest] = await resp.text();
            }
            return sources;
        }

        async function initWorker() {
            worker = new Worker('worker.js?t=' + Date.now());

            function sendTick() {
                if (!tickRunning) return;
                worker.postMessage({ type: 'tick' });
            }

            worker.onmessage = function (e) {
                const { type, text, message, traceback } = e.data;

                switch (type) {
                    case 'status':
                        showStatus(text);
                        break;

                    case 'ready':
                        workerReady = true;
                        worker.postMessage({
                            type: 'init_canvas',
                            width: canvas.width,
                            height: canvas.height,
                        });
                        showStatus('Ready', 'ready');
                        runBtn.disabled = false;
                        break;

                    case 'frame':
                        const imageData = e.data.imageData;
                        const frameCtx = canvas.getContext('2d');
                        frameCtx.putImageData(imageData, 0, 0);
                        if (tickRunning) {
                            requestAnimationFrame(sendTick);
                        }
                        break;

                    case 'tick_start':
                        showStatus('Running', 'running');
                        runBtn.disabled = true;
                        stopBtn.disabled = false;
                        tickRunning = true;
                        requestAnimationFrame(sendTick);
                        break;

                    case 'running':
                        showStatus('Running', 'running');
                        runBtn.disabled = true;
                        stopBtn.disabled = false;
                        break;

                    case 'done':
                        showStatus('Finished', 'ready');
                        runBtn.disabled = false;
                        stopBtn.disabled = true;
                        tickRunning = false;
                        canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
                        break;

                    case 'error':
                        log('Error: ' + message);
                        if (traceback) log(traceback);
                        showStatus('Error', 'error');
                        runBtn.disabled = false;
                        stopBtn.disabled = true;
                        tickRunning = false;
                        canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
                        break;

                    case 'stdout':
                        log(text);
                        break;
                }
            };

            worker.onerror = function (err) {
                log('Worker error: ' + err.message);
                showStatus('Worker error', 'error');
            };

            showStatus('Loading modules...');
            const moduleSources = await fetchModuleSources();
            worker.postMessage({ type: 'init', moduleSources });
        }

        function runCode() {
            if (!workerReady) return;
            const code = editor.getValue();
            clearConsole();
            worker.postMessage({ type: 'run', code });
            canvas.focus();
        }

        function stopCode() {
            tickRunning = false;
            worker.postMessage({ type: 'stop' });
            showStatus('Stopping...', 'error');
        }

        runBtn.addEventListener('click', runCode);
        stopBtn.addEventListener('click', stopCode);

        const instrBtn = document.getElementById('instructions-btn');
        const readmeOverlay = document.getElementById('readme-overlay');
        const closeReadme = document.getElementById('close-readme');
        const readmeBody = document.getElementById('readme-body');

        instrBtn.addEventListener('click', async () => {
            if (!readmeBody.dataset.loaded) {
                try {
                    const resp = await fetch('INSTRUCTIONS.md?t=' + Date.now());
                    const md = await resp.text();
                    readmeBody.innerHTML = marked.parse(md);
                    readmeBody.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(h => {
                        const id = h.textContent.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
                        h.id = id;
                    });
                    readmeBody.addEventListener('click', (e) => {
                        const link = e.target.closest('a');
                        if (!link) return;
                        const href = link.getAttribute('href');
                        if (href && href.startsWith('#')) {
                            e.preventDefault();
                            const target = document.getElementById(href.slice(1));
                            if (target) {
                                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }
                        } else if (href) {
                            link.target = '_blank';
                            link.rel = 'noopener noreferrer';
                        }
                    });
                    readmeBody.dataset.loaded = '1';
                } catch (err) {
                    readmeBody.textContent = 'Failed to load README: ' + err.message;
                }
            }
            readmeOverlay.classList.remove('hidden');
        });

        closeReadme.addEventListener('click', () => {
            readmeOverlay.classList.add('hidden');
        });

        readmeOverlay.addEventListener('click', (e) => {
            if (e.target === readmeOverlay || e.target.classList.contains('overlay-backdrop')) {
                readmeOverlay.classList.add('hidden');
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !readmeOverlay.classList.contains('hidden')) {
                readmeOverlay.classList.add('hidden');
            }
        });

        document.addEventListener('keydown', (e) => {
            if (anyDialogOpen()) {
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                runCode();
                return;
            }
            if (workerReady && tickRunning && GAME_KEYS.has(e.key)) {
                e.preventDefault();
                worker.postMessage({ type: 'keydown', key: e.key });
            }
        });

        document.addEventListener('keyup', (e) => {
            // A key released while a dialog is open must still reach the game,
            // or a held arrow would keep moving after the dialog closes.
            if (workerReady && tickRunning && GAME_KEYS.has(e.key)) {
                e.preventDefault();
                worker.postMessage({ type: 'keyup', key: e.key });
            }
        });

        canvas.addEventListener('click', (e) => {
            const rect = canvas.getBoundingClientRect();
            const scaleX = canvas.width / rect.width;
            const scaleY = canvas.height / rect.height;
            const x = (e.clientX - rect.left) * scaleX;
            const y = (e.clientY - rect.top) * scaleY;
            worker.postMessage({ type: 'click', x, y, button: e.button });
        });

        /**
         * The last resort when even local persistence fails.
         *
         * Old saves are still plain `localStorage` strings; list them with Open
         * and Download so a broken vault can never make existing work invisible.
         */
        function showLegacyFallback() {
            const prefix = 'tphysics_file_';
            const overlay = document.getElementById('load-overlay');
            const body = document.getElementById('load-body');
            if (!overlay || !body) {
                return;
            }

            let names = [];
            try {
                for (let index = 0; index < localStorage.length; index += 1) {
                    const key = localStorage.key(index);
                    if (typeof key === 'string' && key.startsWith(prefix)) {
                        names.push(key.slice(prefix.length));
                    }
                }
            } catch {
                names = [];
            }
            names.sort();

            body.replaceChildren();
            const heading = document.createElement('p');
            heading.className = 'programs-empty-text';
            heading.textContent = 'Old saves in this browser';
            body.append(heading);

            const note = document.createElement('p');
            note.className = 'programs-empty-hint';
            note.textContent =
                'Saving is unavailable, but these old saves can still be opened or downloaded.';
            body.append(note);

            for (const name of names) {
                const row = document.createElement('div');
                row.className = 'legacy-row';

                const open = document.createElement('button');
                open.type = 'button';
                open.className = 'legacy-open';
                open.textContent = name;
                open.addEventListener('click', () => {
                    let code = null;
                    try {
                        code = localStorage.getItem(prefix + name);
                    } catch {
                        code = null;
                    }
                    if (typeof code !== 'string') {
                        return;
                    }
                    editor.setValue(code);
                    currentFileName = name;
                    lastSavedCode = code;
                    dirty = false;
                    updateFileIndicator();
                    overlay.classList.add('hidden');
                    showStatus('Opened an old save. Download or copy it before clearing site data.', 'ready');
                });

                const download = document.createElement('button');
                download.type = 'button';
                download.className = 'legacy-download';
                download.textContent = 'Download';
                download.addEventListener('click', () => {
                    let code = null;
                    try {
                        code = localStorage.getItem(prefix + name);
                    } catch {
                        code = null;
                    }
                    if (typeof code !== 'string') {
                        return;
                    }
                    const blob = new Blob([code], { type: 'text/x-python' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = name + '.py';
                    link.click();
                    URL.revokeObjectURL(url);
                });

                row.append(open, download);
                body.append(row);
            }

            const close = document.getElementById('close-load');
            const hide = () => overlay.classList.add('hidden');
            if (close && close.dataset.fallbackBound !== '1') {
                close.dataset.fallbackBound = '1';
                close.addEventListener('click', hide);
            }
            if (overlay.dataset.fallbackBound !== '1') {
                overlay.dataset.fallbackBound = '1';
                overlay.addEventListener('click', (event) => {
                    if (
                        event.target === overlay ||
                        (event.target instanceof Element &&
                            event.target.classList.contains('overlay-backdrop'))
                    ) {
                        hide();
                    }
                });
                document.addEventListener('keydown', (event) => {
                    if (event.key === 'Escape' && !overlay.classList.contains('hidden')) {
                        hide();
                    }
                });
            }

            actions.openLoad = () => {
                overlay.classList.remove('hidden');
            };
            const loadBtn = document.getElementById('load-btn');
            if (loadBtn) {
                loadBtn.disabled = false;
                loadBtn.title = 'Open an old save';
            }
        }

        initWorker();

        /*
         * Local persistence loads first and on its own, so Save/Load work even
         * if every GitHub module fails. The GitHub layer then adds commit,
         * discard, connect and pull on top. Both imports are guarded.
         */
        let local = null;
        try {
            const { mountLocal } = await import('./js/boot-local.js');
            local = await mountLocal(host);
        } catch (error) {
            console.warn('[tphysics] local storage unavailable', error);
            host.syncUnavailable();
            showLegacyFallback();
        }

        if (local) {
            try {
                const { mountSync } = await import('./js/sync-boot.js');
                await mountSync(host, local);
            } catch (error) {
                console.warn('[tphysics] GitHub sync unavailable', error);
            }
        }
