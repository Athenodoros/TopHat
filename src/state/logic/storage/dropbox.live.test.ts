/**
 * The parts of the Dropbox tests that depend on how Dropbox itself behaves, against a real account:
 * its sign-in tokens and errors, its revisions and conditional uploads, and reading the old backup.
 * Everything else is TopHat's own logic, which `dropbox.test.ts` covers against the fake.
 *
 * Skipped unless `DROPBOX_TEST_REFRESH_TOKEN` holds a refresh token for TopHat's app key, for an
 * account kept for testing: it writes, and finally deletes, `/data.json.gz` in that account. It reads
 * `/data.zip` but never changes it, and checks so. Run it with
 *
 *     DROPBOX_TEST_REFRESH_TOKEN=... yarn vitest run src/state/logic/storage/dropbox.live.test.ts
 *
 * Signing in through Dropbox's own page can't be automated, so the one request that exchanges a sign-in
 * code is answered here with the test token. Every other request goes to Dropbox.
 *
 * @vitest-environment jsdom
 */

// The in-memory implementation has to be installed before anything opens a database
import "fake-indexeddb/auto";

import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import { transferableAbortController } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { ListDataState } from "../../data";
import { bootTopHat, closeOpenManagers, loadTopHat } from "./boot.testing";
import { openPopupReturningCode, setOnline } from "./dropbox.testing";
import {
    closeTestBroadcastChannels,
    deleteStore,
    installTestBroadcastChannel,
    readFromStore,
    writeToStore,
} from "./fixtures.testing";
import { deleteLegacyDatabase } from "./legacy";
import { Coffee, getSavedData } from "./legacy/fixtures.testing";
import type { StorageState } from "./types";

const TOKEN = process.env.DROPBOX_TEST_REFRESH_TOKEN;
const APP_KEY = "7ru69iyjvo0wz6t";
const FILE = "/data.json.gz";
const LEGACY_FILE = "/data.zip";

vi.mock("../currencies", () => ({ updateSyncedCurrencies: vi.fn(async () => undefined) }));

/**
 * Real requests can't be waited on from here, so showing that nothing more reaches Dropbox - after a
 * test, or after a boot that should upload nothing - takes a wait long enough for one to finish
 */
const letRequestsFinish = () => new Promise((resolve) => setTimeout(resolve, 1000));

/** The tab's Dropbox sync's status, as the library reports it */
const getDropboxStatus = (tab: { syncs: () => readonly { target: { type: string }; status: unknown }[] }) =>
    tab.syncs().find(({ target }) => target.type === "dropbox")?.status;

describe.skipIf(!TOKEN)("A real Dropbox account", () => {
    /**
     * Dropbox itself, for setting up and checking, with the test token
     */
    const realFetch = globalThis.fetch;
    let access = "";

    const refresh = async () => {
        const response = await realFetch(
            `https://api.dropboxapi.com/oauth2/token?grant_type=refresh_token&client_id=${APP_KEY}&refresh_token=${TOKEN}`,
            { method: "POST" }
        );
        const json = await response.json();
        if (!json.access_token) throw new Error("The test token was refused: " + JSON.stringify(json));
        access = json.access_token;
        return json as { access_token: string; expires_in: number };
    };
    const api = async (route: string, body: unknown) =>
        (
            await realFetch("https://api.dropboxapi.com/2/" + route, {
                method: "POST",
                headers: { authorization: "Bearer " + access, "Content-Type": "application/json" },
                body: JSON.stringify(body),
            })
        ).json();
    const getRev = async (path: string): Promise<string | null> =>
        (await api("files/get_metadata", { path })).rev ?? null;
    const remove = (path: string) => api("files/delete_v2", { path });
    const readValue = async (): Promise<ListDataState | null> => {
        const response = await realFetch("https://content.dropboxapi.com/2/files/download", {
            method: "POST",
            headers: { authorization: "Bearer " + access, "Dropbox-API-Arg": JSON.stringify({ path: FILE }) },
        });
        if (response.status === 409) return null;
        return JSON.parse(strFromU8(gunzipSync(new Uint8Array(await response.arrayBuffer()))));
    };
    /** A save made on another device */
    const writeValue = async (value: ListDataState) =>
        realFetch("https://content.dropboxapi.com/2/files/upload", {
            method: "POST",
            headers: {
                authorization: "Bearer " + access,
                "Content-Type": "application/octet-stream",
                "Dropbox-API-Arg": JSON.stringify({ path: FILE, mode: "overwrite" }),
            },
            body: new Uint8Array(gzipSync(strToU8(JSON.stringify(value)))), // A copy, over an ArrayBuffer as fetch needs
        });

    /**
     * The app, which talks to Dropbox itself, except for the exchange of a sign-in code
     */
    const withReference = (reference: string): ListDataState => ({
        ...getSavedData(),
        transaction: [{ ...Coffee, reference }],
    });
    const getReference = (value: ListDataState | null) => value?.transaction[0]?.reference;
    const legacyLink = (refreshToken: string) => ({ refreshToken, name: "Test", email: "test@example.com" });
    const withLegacyLink = (value: ListDataState, refreshToken: string) => ({
        ...value,
        user: [{ ...value.user[0], dropbox: legacyLink(refreshToken) }],
    });

    const link = async () => (await import("./dropbox")).linkDropboxAccount();

    let legacyRev: string | null = null;

    beforeAll(async () => {
        installTestBroadcastChannel();
        setOnline(true);
        await refresh();

        // Signing in: the popup comes straight back with a code, which is exchanged for the test token
        vi.spyOn(window, "open").mockImplementation((() =>
            openPopupReturningCode("live-test-code")) as unknown as typeof window.open);
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input).includes("grant_type=authorization_code")) {
                const { access_token, expires_in } = await refresh();
                return new Response(JSON.stringify({ access_token, refresh_token: TOKEN, expires_in }));
            }
            return realFetch(input, init);
        });

        // Node's `fetch` refuses the signals made by jsdom's own version of this
        vi.stubGlobal("AbortController", transferableAbortController().constructor);

        await loadTopHat();
        await remove(FILE);
        legacyRev = await getRev(LEGACY_FILE);
    }, 120_000);

    afterEach(async () => {
        await letRequestsFinish();
        closeOpenManagers();
        await letRequestsFinish();
        closeTestBroadcastChannels();
        await deleteLegacyDatabase();
        await deleteStore();
        localStorage.clear();

        // Each test starts from an account with nothing synced to it, as the first boot after an upgrade
        // does: a file left by the last would hold data of its own, and the next test's boot would ask the
        // user to choose, and wait for them
        await remove(FILE);
    });

    afterAll(async () => {
        await remove(FILE);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const WAIT = { timeout: 15_000 }; // Real requests take a while

    /**
     * Boots a browser that has data of its own and the link an earlier version made, and waits for the
     * move to settle: the target's first upload, and the save that follows once the old link is
     * removed from the data. A save from another device landing between the two would be overwritten -
     * the window between checking a remote and uploading to it, which only a conditional upload closes.
     */
    const bootMoved = async () => {
        await writeToStore(withLegacyLink(withReference("LIVE-BROWSER"), TOKEN!));
        const tab = await bootTopHat();
        await vi.waitFor(async () => {
            const value = await readValue();
            expect(getReference(value)).toBe("LIVE-BROWSER");
            expect(value?.user[0]).not.toHaveProperty("dropbox");
        }, WAIT);
        await vi.waitFor(() => expect(getDropboxStatus(tab)).toEqual({ type: "IN_STEP" }), WAIT);
        await vi.waitFor(async () => expect((await readFromStore())!.user[0]).not.toHaveProperty("dropbox"), WAIT);
        return tab;
    };

    test("moves an earlier version's link over, uploads the browser's data, and leaves the old backup alone", async () => {
        await writeToStore(withLegacyLink(withReference("LIVE-BROWSER"), TOKEN!));

        const tab = await bootTopHat();
        const { data, dispatch, actions } = tab;

        expect(getDropboxStatus(tab)).toEqual({ type: "IN_STEP" });
        expect(data().user.entities[0]!.dropbox).toBeUndefined();
        await vi.waitFor(async () => expect((await readValue())?.user[0]).not.toHaveProperty("dropbox"), WAIT);
        expect(getReference(await readValue())).toBe("LIVE-BROWSER");

        // And syncs from then on
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "LIVE-EDIT" } }]));
        await vi.waitFor(async () => expect(getReference(await readValue())).toBe("LIVE-EDIT"), WAIT);

        expect(await getRev(LEGACY_FILE)).toBe(legacyRev);
    }, 120_000);

    test("syncs on later boots without moving anything again, and takes a change made on another device", async () => {
        await bootMoved();
        closeOpenManagers();

        const { data, storage } = await bootTopHat();
        expect(storage()).toEqual({ type: "loaded" });

        await writeValue(withReference("LIVE-OTHER-DEVICE"));
        await (window as any).connection.manager.poll(); // The library's timer polls once a minute
        await vi.waitFor(() => expect(data().transaction.entities[1]!.reference).toBe("LIVE-OTHER-DEVICE"), WAIT);
        await vi.waitFor(async () => expect(getReference(await readFromStore())).toBe("LIVE-OTHER-DEVICE"), WAIT);
    }, 120_000);

    test("never saves over a change made on another device: the user chooses", async () => {
        const { dispatch, actions, storage, data } = await bootMoved();

        await writeValue(withReference("LIVE-OTHER-DEVICE"));
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "LIVE-HERE" } }]));

        await vi.waitFor(() => expect(storage()).toMatchObject({ type: "conflict" }), WAIT);
        expect(getReference(await readValue())).toBe("LIVE-OTHER-DEVICE");

        const { chooseStorageCopy } = await import("./index");
        const copies = (storage() as StorageState & { type: "conflict" }).copies;
        await chooseStorageCopy(copies.find(({ source }) => source.type === "browser")!.id);
        expect(data().transaction.entities[1]!.reference).toBe("LIVE-HERE");
        await vi.waitFor(async () => expect(getReference(await readValue())).toBe("LIVE-HERE"), WAIT);
    }, 120_000);

    test("saves twice within a second without the second looking like no change", async () => {
        const tab = await bootMoved();
        const { dispatch, actions } = tab;

        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "LIVE-FIRST" } }]));
        await vi.waitFor(async () => expect(getReference(await readValue())).toBe("LIVE-FIRST"), WAIT);
        dispatch(actions.updateTransactions([{ id: 1, changes: { reference: "LIVE-SECOND" } }]));
        await vi.waitFor(async () => expect(getReference(await readValue())).toBe("LIVE-SECOND"), WAIT);
        await vi.waitFor(() => expect(getDropboxStatus(tab)).toEqual({ type: "IN_STEP" }), WAIT);
    }, 120_000);

    test("links a new browser to an account with only the old backup, by taking the backup", async () => {
        await remove(FILE);
        if (legacyRev === null) return; // The account has no old backup to read

        const { data } = await bootTopHat();
        const outcome = await link();

        expect(outcome).toEqual({ type: "linked", kept: "dropbox", isInStep: true });
        expect(data().user.entities[0]!.tutorial).toBe(false);
        expect(data().user.entities[0]!.dropbox).toBeUndefined(); // The backup holds an old link, which goes
        await vi.waitFor(async () => expect(await readValue()).not.toBeNull(), WAIT);
        expect(await getRev(LEGACY_FILE)).toBe(legacyRev);
    }, 120_000);

    test("removes a link Dropbox no longer accepts, and asks the user to link again", async () => {
        await writeToStore(withLegacyLink(getSavedData(), "not-a-real-refresh-token"));

        const tab = await bootTopHat();
        const { DROPBOX_LINK_EXPIRED_NOTIFICATION_ID } = await import("../notifications/types");

        expect(getDropboxStatus(tab)).toBeUndefined();
        expect(tab.data().user.entities[0]!.dropbox).toBeUndefined();
        expect(tab.data().notification.entities[DROPBOX_LINK_EXPIRED_NOTIFICATION_ID]).toBeDefined();
    }, 120_000);
});
