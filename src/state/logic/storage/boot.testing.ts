/**
 * Booting the whole app in a test, as a page load would, and waiting on what it does in the background.
 *
 * A test file using this mocks whatever boot reaches that it isn't testing, installs `fake-indexeddb/auto`
 * first, and loads the app's module graph once at collection time - `await loadTopHat()` - since the
 * first load takes about half a minute, which the per-test timeout doesn't allow for.
 */

import { vi } from "vitest";

/**
 * One after another, store first: the modules import each other in a cycle, and loaded side by side, one
 * could be evaluated while another it needs is half done
 */
export const loadTopHat = async () => {
    const store = await import("../..");
    const data = await import("../../data");
    const startup = await import("../startup");
    return [store, data, startup] as const;
};

/**
 * A fresh page load: a new module registry, and so a new store, manager and listeners. Resolves once
 * the modules are loaded, with the tab and a promise of its boot finishing, for tests that act mid-boot.
 */
export const startBootingTopHat = async () => {
    vi.resetModules();

    const [{ TopHatStore, TopHatDispatch }, { DataSlice }, { initialiseAndGetDBConnection }] = await loadTopHat();
    const { getSyncs } = await import("./index");
    const booted = initialiseAndGetDBConnection();
    void booted.then(keepManager);

    const tab = {
        dispatch: TopHatDispatch,
        actions: DataSlice.actions,
        data: () => TopHatStore.getState().data,
        storage: () => TopHatStore.getState().app.storage,
        syncs: getSyncs,
    };
    return { tab, booted: booted.then(() => tab) };
};

export const bootTopHat = async () => (await startBootingTopHat()).booted;

/** The notifications the latest boot shows, from its own module registry, by key */
export const getShownNotifications = async () => {
    const [{ TopHatStore }, { getNotifications }, { getSyncs }] = await Promise.all([
        import("../.."),
        import("../notifications"),
        import("./index"),
    ]);
    const { data } = TopHatStore.getState();
    const saved = data.notification.ids.map((id) => data.notification.entities[id]!);
    const shown = getNotifications(saved, { syncs: getSyncs(), user: data.user.entities[0]! });
    return Object.fromEntries(shown.map(({ key, display }) => [key, display]));
};

/**
 * Every boot leaves its manager open, the way an open tab would. One with a remote target goes on
 * polling it, and so must be closed before the next test's fake remote is set up. Boot puts its
 * manager on the window for debugging, which is where it is found - before the end of boot, so that
 * one whose boot never finished, waiting on a choice, say, is closed too.
 */
export const closeOpenManagers = () => {
    keepManager();
    while (managers.length) managers.pop()!.close();
};
const managers: { close: () => void }[] = [];
const keepManager = () => {
    const manager = (window as { connection?: { manager?: { close: () => void } } }).connection?.manager;
    if (manager && !managers.includes(manager)) managers.push(manager);
};

// Captured before any test fakes it
const realSetTimeout = setTimeout;

/**
 * Showing that a change was not saved, sent to another tab or backed up takes a wait, since there is
 * nothing to wait for. This moves time on one `vi.waitFor` step, so that every timer the change set
 * goes off, then gives a write that did start a little real time to reach IndexedDB.
 */
export const runChangeThrough = async () => {
    await vi.advanceTimersByTimeAsync(50);
    await new Promise((resolve) => realSetTimeout(resolve, 25));
};

/** A manager only takes a value from another tab if it is newer than its own, so tabs that write move the clock */
export const moveClockForward = () => vi.setSystemTime(Date.now() + 1000);
