/**
 * Tests for syncing to Dropbox: linking an account and deciding whose data to keep, moving over the
 * link an earlier version of TopHat made, and what happens when Dropbox or the browser can't be
 * reached. They boot the whole app against an in-memory IndexedDB and a fake of Dropbox's API, since
 * what matters is what ends up in each place.
 *
 * @vitest-environment jsdom
 */

// The in-memory implementation has to be installed before anything opens a database
import "fake-indexeddb/auto";

import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ListDataState } from "../../data";
import { StubUserID } from "../../data/types";
import { getCurrentMonthString, SDate } from "../../shared/values";
import {
    bootTopHat,
    closeOpenManagers,
    getShownNotifications,
    loadTopHat,
    moveClockForward,
    runChangeThrough,
    startBootingTopHat,
} from "./boot.testing";
import {
    ACCOUNT,
    DROPBOX_FILE,
    installFakeDropbox,
    LEGACY_DROPBOX_FILE,
    REFRESH_TOKEN,
    setOnline,
} from "./dropbox.testing";
import {
    closeTestBroadcastChannels,
    deleteStore,
    installTestBroadcastChannel,
    readFromStore,
    readRawFromStore,
    SYNC_CONFIG_KEY,
    writeToStore,
} from "./fixtures.testing";
import { FAKE_TIMERS_BESIDE_INDEXEDDB, settle } from "./timers.testing";
import { deleteLegacyDatabase } from "./legacy";
import { Coffee, getSavedData } from "./legacy/fixtures.testing";
import type { StorageState } from "./types";

// Currencies are synced for real, since every boot does it and it changes the data. None of the data here
// has a currency that asks for rates, so nothing is requested.

installTestBroadcastChannel();
const dropbox = installFakeDropbox();
afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

await loadTopHat();

beforeEach(() => void vi.useFakeTimers(FAKE_TIMERS_BESIDE_INDEXEDDB));
afterEach(async () => {
    // A save whose timer has not gone off never will, and a closed manager starts nothing more. Its
    // requests that were already under way still finish, and must not reach the next test's Dropbox.
    vi.useRealTimers();
    closeOpenManagers();
    await new Promise((resolve) => setTimeout(resolve, 25));
    closeTestBroadcastChannels();
    await deleteLegacyDatabase();
    await deleteStore();
    localStorage.clear();
    dropbox.reset();
});

/** The app's own functions, from the module registry of the boot that just ran */
const getDropbox = () => import("./dropbox");
const getNotifications = () => import("../notifications/types");

/** The same saved data, told apart by the reference of its one transaction */
const withReference = (reference: string): ListDataState => ({
    ...getSavedData(),
    transaction: [{ ...Coffee, reference }],
});

const getReference = (value: ListDataState | null) => value?.transaction[0]?.reference;

/** The tab's Dropbox sync, as the library reports it */
const getDropboxSync = (tab: { syncs: () => readonly { target: { type: string } }[] }) =>
    tab.syncs().find(({ target }) => target.type === "dropbox") as
        | { target: { user: { name: string; email: string } }; status: { type: string; cause?: string } }
        | undefined;

/** The types of the targets in the saved list, in order */
const readSavedTargetTypes = () =>
    (JSON.parse(localStorage.getItem(SYNC_CONFIG_KEY) ?? "[]") as { type: string }[]).map(({ type }) => type);

type Tab = Awaited<ReturnType<typeof bootTopHat>>;

/** Waits for the user to be asked which copy to keep, and gives the ways they can answer */
const waitForChoice = async (tab: Pick<Tab, "storage">) => {
    await vi.waitFor(() => expect(tab.storage()).toMatchObject({ type: "conflict" }));
    const { chooseStorageCopy, declineStorageChoice } = await import("./index");
    const { copies, reason } = tab.storage() as StorageState & { type: "conflict" };
    const keep = (type: "browser" | "remote") =>
        chooseStorageCopy(copies.find(({ source }) => source.type === type)!.id);
    return { reason, keep, decline: declineStorageChoice };
};

/** Boots on saved data, and links the account */
const bootAndLink = async (saved: ListDataState | null = getSavedData()) => {
    if (saved) await writeToStore(saved);
    const tab = await bootTopHat();
    const outcome = await settle((await getDropbox()).linkDropboxAccount());
    return { ...tab, outcome };
};

describe("Linking an account", () => {
    test("uploads the browser's data to an empty account, and syncs every change after", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        const { outcome, dispatch, actions } = tab;

        expect(outcome).toEqual({ type: "linked", kept: "browser", isInStep: true });
        expect(getReference(dropbox.readValue())).toBe("BROWSER");
        expect(readSavedTargetTypes()).toEqual(["indexeddb", "dropbox"]);
        expect(getDropboxSync(tab)).toMatchObject({
            target: { user: { name: ACCOUNT.name.display_name, email: ACCOUNT.email } },
            status: { type: "IN_STEP" },
        });

        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "CHANGED" } }]));
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("CHANGED"));
        expect(getReference(await readFromStore())).toBe("CHANGED");
    });

    // What counts as the user's own data is tested with the rules, in `conflicts.test.ts`
    test("takes the account's data when the browser holds only the tutorial", async () => {
        dropbox.putValue(withReference("DROPBOX"));

        const { outcome, data } = await bootAndLink(null);

        expect(outcome).toEqual({ type: "linked", kept: "dropbox", isInStep: true });
        expect(data().transaction.entities[1]!.reference).toBe("DROPBOX");
        expect(data().user.entities[0]!.tutorial).toBe(false);
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("DROPBOX"));
        expect(getReference(dropbox.readValue())).toBe("DROPBOX");
    });

    test("replaces only the tutorial or demo in the account with the browser's data", async () => {
        dropbox.putValue(getSavedData({ isDemo: true }));

        const { outcome } = await bootAndLink(withReference("BROWSER"));

        expect(outcome).toEqual({ type: "linked", kept: "browser", isInStep: true });
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("BROWSER"));
    });

    describe("when both hold data of the user's own", () => {
        const startLinking = async () => {
            await writeToStore(withReference("BROWSER"));
            const tab = await bootTopHat();
            const before = { browser: await readRawFromStore(), files: new Map(dropbox.files) };
            const linked = (await getDropbox()).linkDropboxAccount();
            const choice = await waitForChoice(tab);

            const expectNothingChanged = async () => {
                await runChangeThrough();
                expect(await readRawFromStore()).toEqual(before.browser);
                expect(dropbox.files).toEqual(before.files);
                expect(readSavedTargetTypes()).toEqual(["indexeddb"]);
            };
            return { tab, linked, choice, expectNothingChanged };
        };

        test.each(["browser", "remote"] as const)(
            "asks, changes nothing until then, and keeps the %s copy",
            async (type) => {
                dropbox.putValue(withReference("DROPBOX"));
                const { tab, linked, choice, expectNothingChanged } = await startLinking();
                expect(choice.reason).toBe("linking-remote");
                await expectNothingChanged();

                await choice.keep(type);

                const [kept, reference] = type === "browser" ? ["browser", "BROWSER"] : ["dropbox", "DROPBOX"];
                expect(await settle(linked)).toEqual({ type: "linked", kept, isInStep: true });
                expect(tab.storage()).toEqual({ type: "loaded" });
                expect(tab.data().transaction.entities[1]!.reference).toBe(reference);
                await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe(reference));
                expect(getReference(dropbox.readValue())).toBe(reference);
                expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" });
            }
        );

        test("keeps the copy the user chose when the page is closed before it is uploaded", async () => {
            dropbox.putValue({ ...withReference("DROPBOX"), user: [{ ...getSavedData().user[0], generation: 4 }] });
            const { choice } = await startLinking();
            const stalled = dropbox.hold("files/upload"); // The migrated copy is sent back
            await choice.keep("remote");
            await vi.waitFor(() => stalled.requested);
            await runChangeThrough();
            closeOpenManagers();

            dropbox.hold("nothing");
            const tab = await bootTopHat();
            await runChangeThrough();
            // Either the link was saved along with the copy, or neither was
            const isLinked = getDropboxSync(tab) !== undefined;
            expect(tab.data().transaction.entities[1]!.reference).toBe(isLinked ? "DROPBOX" : "BROWSER");
            expect(getReference(dropbox.readValue())).toBe("DROPBOX");
        });

        test("changes nothing, and goes back to the app, when the user decides not to link it", async () => {
            dropbox.putValue(withReference("DROPBOX"));
            const { tab, linked, choice, expectNothingChanged } = await startLinking();

            choice.decline();

            expect(await settle(linked)).toEqual({ type: "declined-to-choose" });
            expect(tab.storage()).toEqual({ type: "loaded" });
            await expectNothingChanged();

            // And the browser's copy carries on saving
            tab.dispatch(tab.actions.updateTransactions([{ id: 1, changes: { reference: "CHANGED" } }]));
            await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("CHANGED"));
        });

        test("asks again, rather than replacing it, when the account changes while the user is choosing", async () => {
            dropbox.putValue(withReference("DROPBOX"));
            const { tab, linked, choice } = await startLinking();

            dropbox.putValue(withReference("NEWER"));
            await choice.keep("browser");

            const again = await waitForChoice(tab);
            expect(getReference(dropbox.readValue())).toBe("NEWER");
            await again.keep("remote");
            await settle(linked);
            expect(tab.data().transaction.entities[1]!.reference).toBe("NEWER");
        });

        test.each(["browser", "remote"] as const)(
            "asks about an earlier version's backup, and keeps the %s copy",
            async (type) => {
                await dropbox.putLegacyBackup(withReference("LEGACY"));
                const backup = dropbox.files.get(LEGACY_DROPBOX_FILE);
                const { linked, choice, expectNothingChanged } = await startLinking();
                await expectNothingChanged();

                await choice.keep(type);

                expect(await settle(linked)).toMatchObject({ type: "linked" });
                expect(getReference(dropbox.readValue())).toBe(type === "browser" ? "BROWSER" : "LEGACY");
                expect(dropbox.files.get(LEGACY_DROPBOX_FILE)).toEqual(backup);
            }
        );
    });

    test("can be done again after removing a failing link, as its warning suggests, with changes it missed", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        dropbox.missingScope.add("files/get_metadata");
        tab.dispatch(tab.actions.updateTransactions([{ id: 1, changes: { reference: "MISSED" } }]));
        await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "BEHIND", cause: "FAILED" }));

        const { linkDropboxAccount, unlinkDropbox } = await getDropbox();
        await settle(unlinkDropbox());
        dropbox.missingScope.clear();
        const linked = linkDropboxAccount();
        await (await waitForChoice(tab)).keep("browser");

        expect(await settle(linked)).toEqual({ type: "linked", kept: "browser", isInStep: true });
        expect(getReference(dropbox.readValue())).toBe("MISSED");
    });

    test("takes the backup an earlier version left, when the account has nothing newer, and leaves it there", async () => {
        await dropbox.putLegacyBackup(withReference("LEGACY"));
        const backup = dropbox.files.get(LEGACY_DROPBOX_FILE);

        const { outcome, data } = await bootAndLink(null);

        expect(outcome).toEqual({ type: "linked", kept: "dropbox", isInStep: true });
        expect(data().transaction.entities[1]!.reference).toBe("LEGACY");
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("LEGACY"));
        expect(dropbox.files.get(LEGACY_DROPBOX_FILE)).toEqual(backup);
    });

    test("prefers the file it syncs to over a stale backup from an earlier version", async () => {
        await dropbox.putLegacyBackup(withReference("STALE"));
        dropbox.putValue(withReference("CURRENT"));

        const { outcome, data } = await bootAndLink(null);

        expect(outcome).toEqual({ type: "linked", kept: "dropbox", isInStep: true });
        expect(data().transaction.entities[1]!.reference).toBe("CURRENT");
    });

    test("says so, and links nothing, when the sign-in is cancelled", async () => {
        dropbox.code = null;

        const { outcome } = await bootAndLink();

        expect(outcome).toEqual({ type: "sign-in-cancelled" });
        expect(readSavedTargetTypes()).toEqual(["indexeddb"]);
    });

    test.each([
        [
            "a code it won't exchange",
            () => (dropbox.codeRefused = true),
            "failed",
            /could not sign in to Dropbox\. Dropbox didn't accept the sign-in.*code doesn't exist or has expired/,
        ],
        [
            "a missing permission",
            () => dropbox.missingScope.add("files/get_metadata"),
            "missing-permission",
            /Dropbox refused the account.*missing_scope/,
        ],
    ])("links nothing, and says what Dropbox said, given %s", async (_, setUp, type, message) => {
        setUp();

        const { outcome } = await bootAndLink();

        expect(outcome).toEqual({ type, message: expect.stringMatching(message) });
        expect(readSavedTargetTypes()).toEqual(["indexeddb"]);
    });

    test("links nothing, and says TopHat has to be updated, given data from a newer version", async () => {
        dropbox.putValue(getSavedData({ generation: 99 }));

        const { outcome } = await bootAndLink();

        expect(outcome).toEqual({ type: "outdated" });
        expect(readSavedTargetTypes()).toEqual(["indexeddb"]);
    });

    test("offers what is on screen, against the account's data, from a browser that can't save", async () => {
        dropbox.putValue(withReference("DROPBOX"));
        const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
            throw new DOMException("The operation is insecure.", "SecurityError");
        });

        try {
            const tab = await bootTopHat();
            tab.dispatch(tab.actions.updateUserPartial({ tutorial: false }));
            tab.dispatch(
                tab.actions.saveObject({
                    type: "institution",
                    working: { id: 1, name: "On Screen", colour: "#000000" },
                })
            );

            const linked = (await getDropbox()).linkDropboxAccount();
            await vi.waitFor(() => expect(tab.storage()).toMatchObject({ type: "conflict", reason: "linking-remote" }));
            const { copies } = tab.storage() as StorageState & { type: "conflict" };
            expect(copies.map(({ source }) => source)).toEqual([
                { type: "open" },
                { type: "remote", target: "dropbox" },
            ]);

            const { chooseStorageCopy } = await import("./index");
            await chooseStorageCopy(copies.find(({ source }) => source.type === "open")!.id);
            expect(await settle(linked)).toMatchObject({ type: "linked", kept: "browser" });
            await vi.waitFor(() =>
                expect(dropbox.readValue()!.institution.map(({ name }) => name)).toContain("On Screen")
            );
        } finally {
            open.mockRestore();
        }
    });

    test("says the data hasn't reached the account, when Dropbox refuses the first upload", async () => {
        dropbox.missingScope.add("files/upload");

        const { outcome } = await bootAndLink();

        expect(outcome).toEqual({ type: "linked", kept: "browser", isInStep: false });
    });

    test("removes a link an earlier version made, which a linked account makes redundant", async () => {
        const { outcome, data } = await bootAndLink(
            getSavedData({ dropbox: { refreshToken: "elsewhere", name: "A User", email: "user@example.com" } })
        );

        expect(outcome).toEqual({ type: "linked", kept: "browser", isInStep: true });
        expect(data().user.entities[0]!.dropbox).toBeUndefined();
        await vi.waitFor(() => expect(dropbox.readValue()?.user[0]).not.toHaveProperty("dropbox"));
    });
});

describe("Starting again on a linked browser", () => {
    test.each([
        ["wiping the data", async () => (await import("../startup")).wipeAllData(), 0],
        ["restarting the demo", async () => (await import("../startup")).restartDemo(), expect.any(Number)],
    ])("unlinks the account first, and leaves the data in it alone, when %s", async (_, restart, transactions) => {
        const tab = await bootAndLink(withReference("KEPT"));
        const uploaded = dropbox.files.get(DROPBOX_FILE);

        await settle(restart());
        await runChangeThrough();

        expect(tab.data().transaction.ids.length).toEqual(transactions);
        expect(getReference(await readFromStore())).not.toBe("KEPT");
        expect(getDropboxSync(tab)).toBeUndefined();
        expect(readSavedTargetTypes()).toEqual(["indexeddb"]);
        expect(dropbox.files.get(DROPBOX_FILE)).toEqual(uploaded);
    });
});

describe("Unlinking", () => {
    test("stops syncing, and leaves what is in both places as it was", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        const { dispatch, actions } = tab;

        await (await getDropbox()).unlinkDropbox();
        expect(getDropboxSync(tab)).toBeUndefined();
        expect(readSavedTargetTypes()).toEqual(["indexeddb"]);

        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "CHANGED" } }]));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("CHANGED"));
        expect(getReference(dropbox.readValue())).toBe("BROWSER");
    });
});

describe("Changes made on another device", () => {
    test("are taken on the next poll, when nothing has changed here", async () => {
        const { data } = await bootAndLink(withReference("BROWSER"));

        dropbox.putValue(withReference("OTHER"));
        await vi.advanceTimersByTimeAsync(60 * 1000); // The library polls once a minute

        await vi.waitFor(() => expect(data().transaction.entities[1]!.reference).toBe("OTHER"));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("OTHER"));
    });

    test("are taken as soon as the user comes back to the tab, rather than on the next poll", async () => {
        const { data } = await bootAndLink(withReference("BROWSER"));

        dropbox.putValue(withReference("OTHER"));
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.waitFor(() => expect(data().transaction.entities[1]!.reference).toBe("OTHER"), { timeout: 5000 });
    });

    test("are taken without asking when only currency rates have changed here", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        const { applyUpkeep } = await import("./index");
        const id = tab.data().currency.ids[0] as number;
        const rates = [{ month: getCurrentMonthString(), value: 1.23 }];

        setOnline(false);
        applyUpkeep(() => tab.dispatch(tab.actions.updateCurrencyRates([{ id, rates }])), { worthSaving: true });
        expect(tab.data().currency.entities[id]!.rates).toEqual(rates);
        await runChangeThrough();
        setOnline(true);

        dropbox.putValue(withReference("OTHER"));
        await vi.advanceTimersByTimeAsync(60 * 1000);
        await vi.waitFor(() => expect(tab.data().transaction.entities[1]!.reference).toBe("OTHER"));
        expect(tab.storage()).toEqual({ type: "loaded" });
    });

    test("are never written over by a save here: both copies changed, so the user chooses", async () => {
        const { dispatch, actions, storage, data } = await bootAndLink(withReference("BROWSER"));

        dropbox.putValue(withReference("OTHER"));
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "HERE" } }]));

        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));
        expect(getReference(dropbox.readValue())).toBe("OTHER");

        // Keeping this browser's copy sends it to Dropbox
        const { chooseStorageCopy } = await import("./index");
        const copies = (storage() as StorageState & { type: "conflict" }).copies;
        await chooseStorageCopy(copies.find(({ source }) => source.type === "browser")!.id);
        expect(data().transaction.entities[1]!.reference).toBe("HERE");
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("HERE"));
    });

    test("can be refused in favour of what is on screen, when the browser can't save", async () => {
        const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
            throw new DOMException("The operation is insecure.", "SecurityError");
        });

        try {
            const { storage, dispatch, actions, data } = await bootTopHat();
            await settle((await getDropbox()).linkDropboxAccount());
            await runChangeThrough();

            const there = dropbox.readValue()!;
            dropbox.putValue({ ...there, user: [{ ...there.user[0]!, alphavantage: "OTHER" }] });
            dispatch(actions.updateUserPartial({ alphavantage: "HERE" }));
            await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));

            // No store holds the copy the app loaded, so what is on screen is offered by itself
            const { chooseStorageCopy } = await import("./index");
            const copies = (storage() as StorageState & { type: "conflict" }).copies;
            expect(copies.map(({ source }) => source)).toEqual([
                { type: "remote", target: "dropbox" },
                { type: "open" },
            ]);

            await chooseStorageCopy(copies.find(({ source }) => source.type === "open")!.id);
            expect(data().user.entities[StubUserID]!.alphavantage).toBe("HERE");
            await vi.waitFor(() => expect(dropbox.readValue()!.user[0]!.alphavantage).toBe("HERE"));
        } finally {
            open.mockRestore();
        }
    });
});

describe("A poll that can't read Dropbox, while another tab's save is taken from the browser's store", () => {
    /** Another device saves to Dropbox, and another tab, whose message this one missed, to the browser's store */
    const changeBoth = async () => {
        moveClockForward();
        dropbox.putValue(withReference("DEVICE"));
        moveClockForward();
        await writeToStore(withReference("OTHER-TAB"), undefined, new Date());
    };
    const pollWhile = async (failing: () => () => void) => {
        const restore = failing();
        document.dispatchEvent(new Event("visibilitychange"));
        await runChangeThrough();
        await vi.advanceTimersByTimeAsync(1000);
        await runChangeThrough();
        restore();
        await vi.advanceTimersByTimeAsync(61 * 1000);
        await runChangeThrough();
    };

    test("doesn't write over Dropbox's change when its download fails, and asks about it once read", async () => {
        const { storage } = await bootAndLink(withReference("BROWSER"));
        await runChangeThrough();
        await changeBoth();

        await pollWhile(() => {
            dropbox.missingScope.add("files/download");
            return () => dropbox.missingScope.delete("files/download");
        });

        expect(getReference(dropbox.readValue())).toBe("DEVICE");
        expect(getReference(await readFromStore())).toBe("OTHER-TAB");
        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));
    });

    test("asks about Dropbox's change once it can be reached, rather than taking it over the other tab's", async () => {
        const { storage } = await bootAndLink(withReference("BROWSER"));
        await runChangeThrough();
        await changeBoth();

        await pollWhile(() => {
            setOnline(false);
            return () => setOnline(true);
        });

        expect(getReference(await readFromStore())).toBe("OTHER-TAB");
        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));
        expect(getReference(dropbox.readValue())).toBe("DEVICE");
    });
});

describe("Another tab, while Dropbox is slow", () => {
    test("doesn't mistake its upload, landing late, for another device's change", async () => {
        const first = await bootAndLink(withReference("BROWSER"));
        moveClockForward();
        const second = await bootTopHat();
        await runChangeThrough();

        // The first tab's upload stalls for longer than the library used to recognise its value for
        const stalled = dropbox.hold("files/upload");
        moveClockForward();
        first.dispatch(first.actions.updateTransactions([{ id: 1, changes: { reference: "FIRST" } }]));
        await settle(stalled.requested);
        await vi.waitFor(() => expect(second.data().transaction.entities[1]!.reference).toBe("FIRST"));
        await vi.advanceTimersByTimeAsync(30 * 1000);

        moveClockForward();
        second.dispatch(second.actions.updateTransactions([{ id: 1, changes: { reference: "SECOND" } }]));
        await runChangeThrough();
        stalled.release();

        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("SECOND"));
        await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
        expect(first.storage()).toEqual({ type: "loaded" });
        expect(second.storage()).toEqual({ type: "loaded" });
        expect(getReference(dropbox.readValue())).toBe("SECOND");
        expect(getReference(await readFromStore())).toBe("SECOND");
        expect(first.data().transaction.entities[1]!.reference).toBe("SECOND");
    });
});

describe("A question about which copy to keep, left open", () => {
    const edit = (tab: Tab, reference: string) =>
        tab.dispatch(tab.actions.updateTransactions([{ id: 1, changes: { reference } }]));
    const getShownReference = (tab: Tab) => tab.data().transaction.entities[1]!.reference;

    /** Two tabs that both ask, about a change made here and one made on another device */
    const askInTwoTabs = async () => {
        const first = await bootAndLink(withReference("BROWSER"));
        moveClockForward();
        const second = await bootTopHat();
        const secondStorage = await import("./index");
        await runChangeThrough();

        dropbox.putValue(withReference("OTHER"));
        moveClockForward();
        edit(first, "HERE");
        await vi.waitFor(() => expect(first.storage().type).toBe("conflict"));
        await vi.advanceTimersByTimeAsync(60 * 1000);
        await vi.waitFor(() => expect(second.storage().type).toBe("conflict"));
        return { first, second, secondStorage };
    };
    const keepIn = (tab: Tab, storage: typeof import("./index"), type: "browser" | "remote") => {
        const { copies } = tab.storage() as StorageState & { type: "conflict" };
        return storage.chooseStorageCopy(copies.find(({ source }) => source.type === type)!.id);
    };

    test.each(["browser", "remote"] as const)(
        "closes once the user has kept the %s copy in another tab",
        async (type) => {
            const { first, second, secondStorage } = await askInTwoTabs();
            await keepIn(second, secondStorage, type);
            const kept = type === "browser" ? "HERE" : "OTHER";
            await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe(kept));
            await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe(kept));

            // More than one check if need be, since one may have been under way when the copies came to agree
            await vi.waitFor(async () => {
                await vi.advanceTimersByTimeAsync(10 * 1000);
                expect(first.storage()).toEqual({ type: "loaded" });
            });
            expect(getShownReference(first)).toBe(kept);

            // And both tabs carry on saving
            moveClockForward();
            edit(first, "LATER");
            await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("LATER"));
            await vi.waitFor(() => expect(getShownReference(second)).toBe("LATER"));
            await vi.advanceTimersByTimeAsync(60 * 1000);
            await runChangeThrough();
            expect([first.storage(), second.storage()]).toEqual([{ type: "loaded" }, { type: "loaded" }]);
            expect(getShownReference(first)).toBe("LATER");
        }
    );

    test("stays open while the copies still disagree", async () => {
        const { first, second } = await askInTwoTabs();
        await vi.advanceTimersByTimeAsync(30 * 1000);
        await runChangeThrough();
        expect([first.storage().type, second.storage().type]).toEqual(["conflict", "conflict"]);
    });

    test("takes what Dropbox holds when it is answered, not what it held when it was asked", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        dropbox.putValue(withReference("OTHER"));
        edit(tab, "HERE");
        const choice = await waitForChoice(tab);

        dropbox.putValue(withReference("NEWER"));
        await settle(choice.keep("remote"));

        await vi.waitFor(() => expect(getShownReference(tab)).toBe("NEWER"));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("NEWER"));
        await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" }));
        expect(getReference(dropbox.readValue())).toBe("NEWER");
    });

    test("takes the copy it offered when Dropbox can no longer be reached", async () => {
        const tab = await bootAndLink(withReference("BROWSER"));
        dropbox.putValue(withReference("OTHER"));
        edit(tab, "HERE");
        const choice = await waitForChoice(tab);

        setOnline(false);
        await settle(choice.keep("remote"));

        await vi.waitFor(() => expect(getShownReference(tab)).toBe("OTHER"));
        expect(tab.storage()).toEqual({ type: "loaded" });
    });
});

describe("Saving while Dropbox is slow", () => {
    test("reaches the browser's store without waiting for Dropbox", async () => {
        const { dispatch, actions } = await bootAndLink(withReference("BROWSER"));
        const stalled = dropbox.hold("files/get_metadata");

        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "FIRST" } }]));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("FIRST"));
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "SECOND" } }]));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("SECOND"));
        expect(getReference(dropbox.readValue())).toBe("BROWSER");

        stalled.release();
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("SECOND"));
    });

    test("asks, rather than losing a change made while another device's is downloading", async () => {
        const { dispatch, actions, storage, data } = await bootAndLink(withReference("BROWSER"));
        dropbox.putValue(withReference("OTHER"));
        const download = dropbox.hold("files/download");
        await vi.advanceTimersByTimeAsync(60 * 1000);
        await download.requested;

        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "HERE" } }]));
        await runChangeThrough();
        download.release();

        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));
        expect(data().transaction.entities[1]!.reference).toBe("HERE");
        expect(getReference(dropbox.readValue())).toBe("OTHER");
    });
});

describe("Data in the account that can't be used", () => {
    const damage = () => dropbox.put(DROPBOX_FILE, new Uint8Array([1, 2, 3]));

    test.each(["found on a poll", "found at startup"])("stops syncing, but not saving here, when %s", async (when) => {
        let tab: Awaited<ReturnType<typeof bootTopHat>> = await bootAndLink(withReference("BROWSER"));
        damage();
        const damaged = dropbox.files.get(DROPBOX_FILE);

        if (when === "found at startup") {
            closeOpenManagers();
            tab = await bootTopHat();
        } else await vi.advanceTimersByTimeAsync(60 * 1000);
        await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "UNREADABLE" }));
        const { DROPBOX_UNREADABLE_DEVICE_NOTIFICATION_ID } = await getNotifications();
        expect(await getShownNotifications()).toHaveProperty(DROPBOX_UNREADABLE_DEVICE_NOTIFICATION_ID);

        tab.dispatch(tab.actions.updateTransactions([{ id: 1, changes: { reference: "CHANGED" } }]));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("CHANGED"));
        await runChangeThrough();
        expect(tab.storage()).toEqual({ type: "loaded" });
        expect(dropbox.files.get(DROPBOX_FILE)).toEqual(damaged);

        // Deleting the file, as the notification suggests, starts syncing again
        dropbox.files.delete(DROPBOX_FILE);
        await vi.advanceTimersByTimeAsync(60 * 1000);
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("CHANGED"));
        await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" }));
    });

    test("goes to the recovery screen when the browser holds nothing to carry on from", async () => {
        await bootAndLink(withReference("BROWSER"));
        await deleteStore();
        damage();

        const { storage } = await bootTopHat();
        expect(storage()).toMatchObject({ type: "unreadable" });
    });

    test("asks the user to update when it is from a newer version of TopHat", async () => {
        const { storage } = await bootAndLink(withReference("BROWSER"));

        dropbox.putValue(getSavedData({ generation: 99 }));
        await vi.advanceTimersByTimeAsync(60 * 1000);

        await vi.waitFor(() => expect(storage()).toEqual({ type: "outdated" }));
        expect(getReference(await readFromStore())).toBe("BROWSER");
    });
});

describe("Starting up", () => {
    /** An account with no transactions for months, which is warned about with its age in days */
    const withStaleAccount = (value: ListDataState): ListDataState => ({
        ...value,
        account: value.account.map((account) => ({
            ...account,
            firstTransactionDate: "2026-01-01" as SDate,
            lastTransactionDate: "2026-01-01" as SDate,
            lastUpdate: "2026-01-01" as SDate,
        })),
        user: [{ ...value.user[0]!, accountOutOfDate: [] }],
    });

    test.each([
        ["the next day", 1],
        ["the next month", 31],
    ])("takes another device's changes without asking, %s, whatever boot itself changes", async (_, days) => {
        await bootAndLink(withStaleAccount(withReference("BROWSER")));
        await runChangeThrough();
        const synced = dropbox.readValue()!;
        closeOpenManagers();

        vi.setSystemTime(Date.now() + days * 24 * 60 * 60 * 1000);
        dropbox.putValue({ ...synced, transaction: [{ ...synced.transaction[0]!, reference: "OTHER" }] });
        const slow = dropbox.hold("files/get_metadata");
        const { data, storage } = await bootTopHat();
        await runChangeThrough();
        expect(data().user.entities[0]!.lastSyncTime).not.toBe(synced.user[0]!.lastSyncTime);
        slow.release();

        await vi.waitFor(() => expect(data().transaction.entities[1]!.reference).toBe("OTHER"));
        expect(storage()).toEqual({ type: "loaded" });
        // What boot had worked out is worked out again for the copy that replaced it
        expect(data().account.entities[1]!.transactions.start).toBe(getCurrentMonthString());
    });

    test("asks, when the user has made a change before another device's arrive", async () => {
        await bootAndLink(withReference("BROWSER"));
        closeOpenManagers();

        dropbox.putValue(withReference("OTHER"));
        const slow = dropbox.hold("files/get_metadata");
        const { dispatch, actions, storage } = await bootTopHat();
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "HERE" } }]));
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("HERE"));
        slow.release();

        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }));
        expect(getReference(dropbox.readValue())).toBe("OTHER");
    });

    test("loads from Dropbox when the browser has lost its copy", async () => {
        await bootAndLink(withReference("BROWSER"));
        await deleteStore();

        const { data, storage } = await bootTopHat();

        expect(storage()).toEqual({ type: "loaded" });
        expect(data().transaction.entities[1]!.reference).toBe("BROWSER");
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("BROWSER"));
    });

    test("doesn't start afresh, and writes nothing, when Dropbox can't be reached and the browser holds nothing", async () => {
        await bootAndLink(withReference("BROWSER"));
        await deleteStore();
        const before = dropbox.files.get(DROPBOX_FILE);
        setOnline(false);

        const { storage, dispatch, actions } = await bootTopHat();

        expect(storage()).toEqual({ type: "failed", error: expect.stringMatching(/could not reach Dropbox/) });
        dispatch(actions.updateUserPartial({ alphavantage: "CHANGED" }));
        setOnline(true);
        await runChangeThrough();
        expect(await readRawFromStore()).toBeUndefined();
        expect(dropbox.files.get(DROPBOX_FILE)).toEqual(before);
    });
});

describe("The link an earlier version made", () => {
    const LegacyLink = { refreshToken: REFRESH_TOKEN, name: "A User", email: "user@example.com" };

    test("becomes a linked account once, and is then removed from the user's settings", async () => {
        await writeToStore({ ...withReference("BROWSER"), user: [{ ...getSavedData().user[0], dropbox: LegacyLink }] });

        const tab = await bootTopHat();
        const { data } = tab;

        expect(getDropboxSync(tab)).toMatchObject({ target: { user: { email: ACCOUNT.email } } });
        expect(data().user.entities[0]!.dropbox).toBeUndefined();
        // Not even in the first upload, which is the one that starts syncing
        expect(dropbox.readUploads()[0]!.user[0]).not.toHaveProperty("dropbox");
        expect(getReference(dropbox.readValue())).toBe("BROWSER");
        await vi.waitFor(async () => expect((await readFromStore())!.user[0]).not.toHaveProperty("dropbox"));

        // Not again
        dropbox.requests = [];
        await bootTopHat();
        expect(dropbox.requests).not.toContain("users/get_current_account");
    });

    test("is tried again on a later boot when Dropbox can't be reached, and says nothing is backed up until then", async () => {
        await writeToStore({ ...getSavedData(), user: [{ ...getSavedData().user[0], dropbox: LegacyLink }] });
        setOnline(false);

        const offline = await bootTopHat();
        const { DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID } = await getNotifications();
        expect(offline.data().user.entities[0]!.dropbox).toEqual(LegacyLink);
        expect(await getShownNotifications()).toHaveProperty(DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID);
        expect(getDropboxSync(offline)).toBeUndefined();

        setOnline(true);
        const online = await bootTopHat();
        expect(getDropboxSync(online)).toBeDefined();
        expect(online.data().user.entities[0]!.dropbox).toBeUndefined();
        expect(await getShownNotifications()).not.toHaveProperty(DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID);
    });

    test("is removed, and the user asked to link the account again, when Dropbox no longer accepts it", async () => {
        await dropbox.putLegacyBackup(withReference("LAST BACKUP"));
        await writeToStore({ ...withReference("BROWSER"), user: [{ ...getSavedData().user[0], dropbox: LegacyLink }] });
        dropbox.refreshTokens.clear();

        const tab = await bootTopHat();
        const { DROPBOX_LINK_EXPIRED_NOTIFICATION_ID } = await getNotifications();

        expect(getDropboxSync(tab)).toBeUndefined();
        expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
        // Saved with the data, since every device that still holds the token would find the same
        expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeDefined();
        await vi.waitFor(async () =>
            expect((await readFromStore())!.notification).toEqual([
                { id: DROPBOX_LINK_EXPIRED_NOTIFICATION_ID, contents: "" },
            ])
        );

        // Linking it again puts that right, here and on every device
        dropbox.refreshTokens.add(REFRESH_TOKEN);
        const linked = (await getDropbox()).linkDropboxAccount();
        await (await waitForChoice(tab)).keep("browser");
        expect(await settle(linked)).toEqual({ type: "linked", kept: "browser", isInStep: true });
        expect(getReference(dropbox.readValue())).toBe("BROWSER");
        expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeUndefined();
        await vi.waitFor(() => expect(dropbox.readValue()?.notification).toEqual([]));
    });

    /** An earlier version only ever wrote to the account, so Dropbox may not have given the link it made permission to read */
    test.each([
        ["finding the file TopHat syncs to", "files/get_metadata", () => dropbox.putValue(withReference("DROPBOX"))],
        ["downloading the file TopHat syncs to", "files/download", () => dropbox.putValue(withReference("DROPBOX"))],
        ["downloading the backup", "files/download", () => dropbox.putLegacyBackup(withReference("LAST BACKUP"))],
    ])(
        "is removed, and the user asked to link the account again, when Dropbox won't let it read the account: %s",
        async (_, route, putFile) => {
            await putFile();
            const before = new Map(dropbox.files);
            await writeToStore({
                ...withReference("BROWSER"),
                user: [{ ...getSavedData().user[0], dropbox: LegacyLink }],
            });
            dropbox.missingScope.add(route);

            const tab = await bootTopHat();
            const { DROPBOX_LINK_EXPIRED_NOTIFICATION_ID } = await getNotifications();

            expect(getDropboxSync(tab)).toBeUndefined();
            expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
            expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeDefined();
            await vi.waitFor(async () => expect((await readFromStore())!.user[0]).not.toHaveProperty("dropbox"));
            expect(dropbox.files).toEqual(before);

            // A new sign-in gets the permissions the Dropbox app has now
            dropbox.missingScope.clear();
            const linked = (await getDropbox()).linkDropboxAccount();
            await (await waitForChoice(tab)).keep("browser");
            expect(await settle(linked)).toEqual({ type: "linked", kept: "browser", isInStep: true });
            expect(getReference(dropbox.readValue())).toBe("BROWSER");
            expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeUndefined();
        }
    );

    test.each([
        ["the file TopHat syncs to can't be used", "damaged"],
        ["Dropbox refuses its access tokens for a while", "refusing"],
        ["the connection drops while the account is read", "dropped"],
    ] as const)("is kept, to be tried again on a later boot, when %s", async (_, problem) => {
        if (problem === "damaged") dropbox.put(DROPBOX_FILE, new Uint8Array([1, 2, 3]));
        else dropbox.putValue(withReference("DROPBOX"));
        await writeToStore({
            ...withReference("BROWSER"),
            user: [{ ...getSavedData().user[0], dropbox: LegacyLink }],
        });
        const before = new Map(dropbox.files);
        if (problem === "refusing") dropbox.refusingAccessTokens.add("files/get_metadata");
        const stalled = problem === "dropped" ? dropbox.hold("files/download") : null;

        const { tab, booted } = await startBootingTopHat();
        if (stalled) {
            await vi.waitFor(() => stalled.requested);
            setOnline(false);
            stalled.release();
        }
        await settle(booted);

        const { DROPBOX_LINK_EXPIRED_NOTIFICATION_ID } = await getNotifications();
        expect(tab.data().user.entities[0]!.dropbox).toEqual(LegacyLink);
        expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeUndefined();
        expect(getDropboxSync(tab)).toBeUndefined();
        expect(dropbox.files).toEqual(before);
    });

    test.each(["files/get_metadata", "files/upload"])(
        "isn't lost when the page is closed while it is being moved, waiting on %s",
        async (route) => {
            await dropbox.putLegacyBackup(withReference("BACKUP"));
            await writeToStore({
                ...withReference("BROWSER"),
                user: [{ ...getSavedData().user[0], dropbox: LegacyLink }],
            });
            const stalled = dropbox.hold(route);
            await startBootingTopHat();
            await vi.waitFor(() => stalled.requested);
            await runChangeThrough();
            closeOpenManagers();
            const uploaded = dropbox.files.get(DROPBOX_FILE);
            expect(uploaded).toBeUndefined();

            dropbox.hold("nothing"); // The closed page's request never gets through
            const tab = await bootTopHat();
            await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" }));
            expect(getReference(dropbox.readValue())).toBe("BROWSER");
            expect(tab.storage()).toEqual({ type: "loaded" });
        }
    );

    /** A redirect back from Dropbox that never finished left this, and nothing could link Dropbox again */
    test("treats a redirect that never finished as no link at all", async () => {
        await writeToStore({ ...getSavedData(), user: [{ ...getSavedData().user[0], dropbox: "loading" }] });

        const { data } = await bootTopHat();

        expect(data().user.entities[0]!.dropbox).toBeUndefined();
        expect(dropbox.requests).toEqual([]);
    });

    describe("when the account and the browser both hold their own data", () => {
        // Boot waits on the move, which waits on the user
        const bootToChoice = async () => {
            const { tab, booted } = await startBootingTopHat();
            return { tab, booted, choice: await waitForChoice(tab) };
        };
        beforeEach(async () => {
            dropbox.putValue(withReference("DROPBOX"));
            await writeToStore({
                ...withReference("BROWSER"),
                user: [{ ...getSavedData().user[0], dropbox: LegacyLink }],
            });
        });

        test("leaves the user to choose", async () => {
            const { tab, booted, choice } = await bootToChoice();
            expect(getReference(dropbox.readValue())).toBe("DROPBOX");
            expect(getReference(await readFromStore())).toBe("BROWSER");

            await choice.keep("remote");
            await settle(booted);

            expect(tab.data().transaction.entities[1]!.reference).toBe("DROPBOX");
            expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
            expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" });
            await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("DROPBOX"));
        });

        test("keeps the link, and asks again next time, when the page is closed before the user chooses", async () => {
            await bootToChoice();
            await runChangeThrough();
            expect((await readFromStore())!.user[0].dropbox).toEqual(LegacyLink);
            closeOpenManagers();

            const { tab, booted, choice } = await bootToChoice();
            await choice.keep("browser");
            await settle(booted);

            expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" });
            expect(getReference(dropbox.readValue())).toBe("BROWSER");
        });

        test("keeps the link, and says nothing is backed up, when the user decides not to choose now", async () => {
            const { tab, booted, choice } = await bootToChoice();
            choice.decline();
            await settle(booted);

            const { DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID } = await getNotifications();
            expect(tab.storage()).toEqual({ type: "loaded" });
            expect(tab.data().user.entities[0]!.dropbox).toEqual(LegacyLink);
            expect(await getShownNotifications()).toHaveProperty(DROPBOX_LEGACY_LINK_DEVICE_NOTIFICATION_ID);
            expect(getReference(dropbox.readValue())).toBe("DROPBOX");
        });

        test("doesn't ask on later boots once the user has decided not to, until they ask to link it", async () => {
            const declined = await bootToChoice();
            declined.choice.decline();
            await settle(declined.booted);
            closeOpenManagers();

            const tab = await bootTopHat();
            expect(tab.storage()).toEqual({ type: "loaded" });
            expect(tab.data().user.entities[0]!.dropbox).toEqual(LegacyLink);

            const { moveLegacyDropboxLink } = await import("./legacy/dropbox-link");
            const moved = moveLegacyDropboxLink();
            await (await waitForChoice(tab)).keep("remote");
            expect(await settle(moved)).toEqual({ type: "linked", kept: "dropbox", isInStep: true });
            expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
        });

        test("says the link has expired, when it has by the time the user asks to move it", async () => {
            const declined = await bootToChoice();
            declined.choice.decline();
            await settle(declined.booted);
            closeOpenManagers();

            dropbox.refreshTokens.clear();
            await bootTopHat();
            const { moveLegacyDropboxLink } = await import("./legacy/dropbox-link");
            expect(await settle(moveLegacyDropboxLink())).toMatchObject({
                type: "failed",
                message: expect.stringContaining("no longer accepts the link"),
            });
        });

        test("says the link can't be used, and removes it, when Dropbox won't let it read the account", async () => {
            const declined = await bootToChoice();
            declined.choice.decline();
            await settle(declined.booted);
            closeOpenManagers();

            dropbox.missingScope.add("files/get_metadata");
            const tab = await bootTopHat();
            const { moveLegacyDropboxLink } = await import("./legacy/dropbox-link");
            expect(await settle(moveLegacyDropboxLink())).toEqual({
                type: "missing-permission",
                message: expect.stringMatching(/no longer accepts the link.*missing_scope/),
            });
            const { DROPBOX_LINK_EXPIRED_NOTIFICATION_ID } = await getNotifications();
            expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeDefined();
            expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
            expect(getDropboxSync(tab)).toBeUndefined();
            expect(getReference(dropbox.readValue())).toBe("DROPBOX");
        });

        test.each(["browser", "remote"] as const)(
            "stops asking in a second tab once the user has kept the %s copy in the first",
            async (type) => {
                const first = await bootToChoice();
                moveClockForward();
                const second = await bootToChoice();
                moveClockForward();

                await first.choice.keep(type);
                await settle(first.booted);
                await settle(second.booted);

                const kept = type === "browser" ? "BROWSER" : "DROPBOX";
                expect(second.tab.storage()).toEqual({ type: "loaded" });
                expect(second.tab.data().transaction.entities[1]!.reference).toBe(kept);
                expect(second.tab.data().user.entities[0]!.dropbox).toBeUndefined();
                expect(getDropboxSync(second.tab)).toBeDefined();
                expect(getReference(dropbox.readValue())).toBe(kept);
                expect(localStorage.getItem("tophat-legacy-dropbox-link-declined")).toBeNull();
            }
        );
    });
});

describe("Warnings", () => {
    test("says Dropbox holds the only copy when the browser can't save, and that nothing is saved when Dropbox can't either", async () => {
        // As in some private browsing modes
        const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
            throw new DOMException("The operation is insecure.", "SecurityError");
        });

        try {
            const { storage, dispatch, actions } = await bootTopHat();
            const { IDB_DEVICE_NOTIFICATION_ID, IDB_REMOTE_ONLY_DEVICE_NOTIFICATION_ID } = await getNotifications();
            const warnings = async () =>
                Object.keys(await getShownNotifications()).filter((key) =>
                    [IDB_DEVICE_NOTIFICATION_ID, IDB_REMOTE_ONLY_DEVICE_NOTIFICATION_ID].includes(key)
                );

            expect(storage()).toEqual({ type: "unavailable", error: expect.any(String) });
            expect(await warnings()).toEqual([IDB_DEVICE_NOTIFICATION_ID]);

            // Dropbox can still be linked, and then holds the only copy
            expect(await settle((await getDropbox()).linkDropboxAccount())).toEqual({
                type: "linked",
                kept: "browser",
                isInStep: true,
            });
            await vi.waitFor(async () => expect(await warnings()).toEqual([IDB_REMOTE_ONLY_DEVICE_NOTIFICATION_ID]));

            // Until it can't be reached either
            setOnline(false);
            dispatch(actions.updateUserPartial({ alphavantage: "CHANGED" }));
            await vi.waitFor(async () => expect(await warnings()).toEqual([IDB_DEVICE_NOTIFICATION_ID]));
        } finally {
            open.mockRestore();
        }
    });

    test("stays usable, rather than going to the recovery screen, on a reload of a browser that has never saved", async () => {
        const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
            throw new DOMException("The operation is insecure.", "SecurityError");
        });

        try {
            await bootTopHat();
            const { storage } = await bootTopHat();
            expect(storage()).toEqual({ type: "unavailable", error: expect.any(String) });
        } finally {
            open.mockRestore();
        }
    });

    test("says a linked account is failing when Dropbox refuses a save, and stops once it takes one", async () => {
        const tab = await bootAndLink();
        const { dispatch, actions } = tab;
        const { DROPBOX_FAILING_DEVICE_NOTIFICATION_ID } = await getNotifications();

        dropbox.missingScope.add("files/upload");
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "REFUSED" } }]));
        await vi.waitFor(async () =>
            expect(await getShownNotifications()).toHaveProperty(DROPBOX_FAILING_DEVICE_NOTIFICATION_ID)
        );
        expect(getDropboxSync(tab)?.status).toEqual({ type: "BEHIND", cause: "FAILED" });

        dropbox.missingScope.clear();
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "TAKEN" } }]));
        // A save still pending from before can be the one that works, so the change is waited on itself
        await vi.waitFor(() => expect(getReference(dropbox.readValue())).toBe("TAKEN"));
        await vi.waitFor(() => expect(getDropboxSync(tab)?.status).toEqual({ type: "IN_STEP" }));
        expect(await getShownNotifications()).not.toHaveProperty(DROPBOX_FAILING_DEVICE_NOTIFICATION_ID);
    });
});
