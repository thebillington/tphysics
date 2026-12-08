/**
 * The saved-programs list in the Open dialog.
 *
 * Presentational only: the page supplies the list and the actions, so this module
 * never reads the vault or GitHub. Each row shows a program's name and when it
 * was last saved, with one action to open it and one to delete it. A manual
 * Check GitHub action sits at the bottom once the GitHub layer is available.
 *
 * Names and dates are written with `textContent`. A failed action is reported
 * in the list rather than thrown into the page.
 */

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

const WHEN = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
});

/**
 * When a program was last saved, in words.
 *
 * @param {number} updatedAt Milliseconds since the epoch, or 0 when unknown.
 * @returns {string}
 */
export function formatWhen(updatedAt) {
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
        return 'Last modified: not recorded';
    }
    try {
        return 'Last modified ' + WHEN.format(new Date(updatedAt));
    } catch {
        return 'Last modified: not recorded';
    }
}

/**
 * Mount the saved-programs list.
 *
 * @param {HTMLElement} element Container supplied by the caller. It is emptied.
 * @param {{
 *   list: () => Promise<Array<{ name: string, updatedAt: number }>>,
 *   getCurrent?: () => string | null,
 *   onOpen?: (name: string) => unknown,
 *   onDelete?: (name: string) => unknown,
 *   onCheck?: (() => Promise<unknown>) | null,
 * }} options
 * @returns {{
 *   refresh: () => Promise<void>,
 *   setCurrent: () => void,
 *   setNotice: (text: string) => void,
 *   setConflicted: (names: string[]) => void,
 *   setBusy: (text: string) => void,
 *   setCheck: (action: (() => Promise<unknown>) | null) => void,
 *   destroy: () => void,
 * }}
 */
export function mountProgramList(element, options = {}) {
    if (!element) {
        throw new TypeError('mountProgramList needs a container element.');
    }

    const list = typeof options.list === 'function' ? options.list : null;
    const getCurrent = typeof options.getCurrent === 'function' ? options.getCurrent : () => null;
    const onOpen = typeof options.onOpen === 'function' ? options.onOpen : null;
    const onDelete = typeof options.onDelete === 'function' ? options.onDelete : null;
    let checkAction = typeof options.onCheck === 'function' ? options.onCheck : null;

    /** @type {Array<{ name: string, updatedAt: number }>} */
    let programs = [];
    let loading = false;
    let error = '';
    let notice = '';
    let busyText = '';
    let token = 0;
    let destroyed = false;
    const busy = new Set();
    const conflicted = new Set();

    const root = el('div', 'programs-list');
    element.replaceChildren(root);

    function run(action, failure) {
        if (!action) {
            return;
        }
        error = '';
        try {
            const result = action();
            if (result && typeof result.then === 'function') {
                result.catch(() => {
                    if (!destroyed) {
                        error = failure;
                        render();
                    }
                });
            }
        } catch {
            error = failure;
            render();
        }
    }

    /**
     * @param {{ name: string, updatedAt: number }} program
     * @returns {HTMLLIElement}
     */
    function renderRow(program) {
        const row = el('li', 'program-item');
        const isCurrent = program.name === getCurrent();
        row.classList.toggle('is-current', isCurrent);
        row.classList.toggle('needs-decision', conflicted.has(program.name));

        const open = el('button', 'program-open');
        open.type = 'button';
        open.title = 'Open ' + program.name;
        if (isCurrent) {
            open.setAttribute('aria-current', 'true');
        }

        const meta = el('span', 'program-when', formatWhen(program.updatedAt));
        if (conflicted.has(program.name)) {
            meta.textContent = 'Changed in two places \u2014 open it and commit to decide';
        }
        open.append(el('span', 'program-name', program.name), meta);
        open.addEventListener('click', () => {
            run(onOpen && (() => onOpen(program.name)), 'That program could not be opened.');
        });

        const remove = el(
            'button',
            'program-delete',
            busy.has(program.name) ? 'Deleting...' : 'Delete',
        );
        remove.type = 'button';
        remove.disabled = busy.has(program.name);
        remove.setAttribute('aria-label', 'Delete ' + program.name);
        remove.title = 'Delete ' + program.name;
        remove.addEventListener('click', async () => {
            if (!onDelete || busy.has(program.name)) {
                return;
            }
            busy.add(program.name);
            error = '';
            render();
            try {
                await onDelete(program.name);
            } catch (failure) {
                if (!destroyed) {
                    error =
                        (failure && typeof failure.message === 'string' && failure.message) ||
                        '\u201c' + program.name + '\u201d could not be deleted. Try again.';
                }
            } finally {
                busy.delete(program.name);
                if (!destroyed) {
                    await refresh();
                }
            }
        });

        row.append(open, remove);
        return row;
    }

    function render() {
        if (destroyed) {
            return;
        }

        root.replaceChildren();

        if (error !== '') {
            const note = el('p', 'programs-error', error);
            note.setAttribute('role', 'alert');
            root.append(note);
        }

        if (notice !== '') {
            const note = el('p', 'programs-notice', notice);
            note.setAttribute('role', 'status');
            note.setAttribute('aria-live', 'polite');
            root.append(note);
        }

        if (loading) {
            const note = el('p', 'programs-empty', busyText || 'Loading programs...');
            note.setAttribute('aria-live', 'polite');
            root.append(note);
            return;
        }

        if (programs.length === 0) {
            const empty = el('div', 'programs-empty');
            empty.append(
                el('p', 'programs-empty-text', 'No programs on this device yet.'),
                el(
                    'p',
                    'programs-empty-hint',
                    'Use Save to keep a program on this device. If you have committed programs, check the GitHub connection.',
                ),
            );
            root.append(empty);
        } else {
            const items = el('ul', 'programs-items');
            items.setAttribute('aria-label', 'Saved programs');
            for (const program of programs) {
                items.append(renderRow(program));
            }
            root.append(items);
        }

        if (checkAction) {
            const footer = el('div', 'programs-footer');
            const check = el('button', 'programs-check', 'Check GitHub');
            check.type = 'button';
            check.addEventListener('click', () => {
                check.disabled = true;
                Promise.resolve(checkAction())
                    .catch(() => {
                        if (!destroyed) {
                            error = 'Could not check GitHub just now. Your programs are safe on this device.';
                            render();
                        }
                    })
                    .finally(() => {
                        if (!destroyed) {
                            check.disabled = false;
                        }
                    });
            });
            footer.append(check);
            root.append(footer);
        }
    }

    async function refresh() {
        if (destroyed) {
            return;
        }

        const current = ++token;
        loading = true;
        render();

        let next = [];
        if (list) {
            try {
                next = await list();
            } catch {
                next = [];
            }
        }

        if (destroyed || current !== token) {
            return;
        }

        programs = Array.isArray(next)
            ? next
                  .filter((program) => program && typeof program.name === 'string')
                  .map((program) => ({
                      name: program.name,
                      updatedAt: Number.isFinite(program.updatedAt) ? program.updatedAt : 0,
                  }))
            : [];
        loading = false;
        render();
    }

    return {
        refresh,
        setCurrent() {
            if (!destroyed && !loading) {
                render();
            }
        },
        setNotice(text) {
            if (!destroyed) {
                notice = typeof text === 'string' ? text : '';
                render();
            }
        },
        setConflicted(names) {
            if (destroyed) {
                return;
            }
            conflicted.clear();
            for (const name of Array.isArray(names) ? names : []) {
                if (typeof name === 'string' && name !== '') {
                    conflicted.add(name);
                }
            }
            render();
        },
        setBusy(text) {
            if (!destroyed) {
                busyText = typeof text === 'string' ? text : '';
                render();
            }
        },
        setCheck(action) {
            if (!destroyed) {
                checkAction = typeof action === 'function' ? action : null;
                render();
            }
        },
        destroy() {
            if (destroyed) {
                return;
            }
            destroyed = true;
            token += 1;
            element.replaceChildren();
        },
    };
}
