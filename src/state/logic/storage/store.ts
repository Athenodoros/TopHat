/**
 * The store TopHat saves into: a personal-storage-wrapper manager holding the whole of the data as
 * one value, the lists that `setFromStorage` takes, compressed into a single IndexedDB row.
 *
 * This is the only module that knows about the library's manager. Boot, in `index.ts`, decides what
 * the value should be and what counts as usable, and keeps the store and Redux in step.
 *
 * The browser's store is always one target, and a Dropbox account can be another (`dropbox.ts` links
 * it). TopHat's own rules settle copies that disagree: see `conflicts.ts`. The library's would let one
 * copy silently write over another.
 */

import {
    DefaultTarget,
    ErrorResult,
    IndexedDBTarget,
    NewSync,
    PersonalStorageManager,
    readValueFromTarget,
    Sync,
    TimestampedValue,
} from "personal-storage-wrapper";
import type { ListDataState } from "../../data";
import { Disagreement, getChoices, isSameData, resolveCopies, TargetCopy, TargetHistory } from "./conflicts";
import { REMOTE_NAMES, StorageCopySource } from "./types";

/** The manager's id, which names its broadcast channel and its list of targets, and the key of the row the data is saved under */
export const STORE_ID = "tophat";

/** What there was of a value that couldn't be used: what it decoded to, or its bytes where it didn't decode */
export type UnusableContents = { type: "value"; value: unknown } | { type: "raw"; raw: ArrayBuffer | null };

/** The browser's store couldn't be read when it was opened, and may hold data. Nothing has been written to it. */
export class StoreReadError extends Error {
    constructor(message: string, readonly contents: UnusableContents) {
        super(message);
    }
}

/**
 * A remote target couldn't be read when the store was opened, and the browser's store holds nothing to
 * start from instead. Nothing has been written anywhere: starting from the tutorial would replace the remote.
 */
export class RemoteReadError extends Error {}

/** How often every target is checked for changes made elsewhere: another device's, for a remote */
const POLL_SECONDS = 60;

/** A copy offered to the user when the targets disagree */
export type StoreCopy = {
    source: Exclude<StorageCopySource, { type: "legacy" }>;
    /** When it was saved where it is kept, by that target's own clock */
    timestamp: Date | null;
    value: ListDataState;
} & (
    | /** The value the app holds, which choosing it keeps as the app holds it then */ { isLive: true }
    | {
          isLive: false;
          /** What its target holds now, since something else may have written there - or `value`, if that can't be read */
          readAgain: () => Promise<ListDataState>;
      }
);

export interface StoreCallbacks {
    /** Only called when the store is empty. Anything it throws is thrown by `openStore`, with nothing written. */
    getInitialValue: () => Promise<ListDataState>;
    /** What to start from when the browser's store can't be opened, and nothing says it holds data */
    getUnavailableValue: () => ListDataState;
    /** Why a value can't be used, or null if it can: every value read, or sent by another tab, is checked */
    validate: (value: unknown) => string | null;
    isFromNewerVersion: (value: unknown) => boolean;
    /** A value that arrived from elsewhere once the store was open */
    onExternalValue: (value: ListDataState, from: "tab" | "target") => void;
    /** A value that can't be used arrived once the store was open. The store has already stopped saving. */
    onUnusableValue: (problem: string, contents: UnusableContents) => void;
    /** The value the app holds now, which may include changes that have yet to be saved */
    getLiveValue: () => ListDataState;
    /** Whether the user has changed the value since it was loaded, rather than only TopHat's own upkeep */
    hasUserChanges: () => boolean;
    /**
     * The targets disagree, and nothing says which copy supersedes the others. Resolves to the value of
     * the copy the user keeps, and until then the library writes nothing. It may never resolve.
     * `stillDisagree` says whether there is still a choice to make: the user may have made it in another tab.
     */
    chooseCopy: (copies: StoreCopy[], stillDisagree: () => Promise<boolean>) => Promise<ListDataState>;
}

/** Where the value the store opened with came from */
export type StoreStart =
    | { type: "loaded" }
    | { type: "initial" }
    /** The browser's store couldn't be opened, so nothing is saved there, but a remote can still be added */
    | { type: "unavailable"; reason: string };

/** What a remote target already holds, once the caller has read it and decided what to keep */
export type ExistingRemoteValue =
    /** The app's value replaces it, if the target still holds it */
    | { type: "replace"; value: ListDataState }
    /** The usual rules settle it, which ask the user, since the target has no history yet */
    | { type: "ask" };

export interface Store {
    /** The latest value, which is the one to load: another tab may have saved since it was read */
    getValue: () => ListDataState;
    start: StoreStart;
    /** Resolves to whether the browser's copy now holds the value */
    save: (value: ListDataState) => Promise<boolean>;
    /** The library's syncs, which stay the same array until they change: see `isLocalSync` */
    getSyncs: () => readonly Sync<DefaultTarget>[];
    subscribeToSyncs: (listener: () => void) => () => void;
    addRemote: (target: DefaultTarget, existing: ExistingRemoteValue) => Promise<void>;
    removeSync: (sync: Sync<DefaultTarget>) => Promise<void>;
    close: () => void;
    debugVariables: Record<string, unknown>;
}

/**
 * Opens the store. The library never writes over a value it couldn't read or that failed `validate`,
 * so a store that can't be used is reported by throwing a `StoreReadError`, and nothing in it changes.
 */
export const openStore = async (callbacks: StoreCallbacks): Promise<Store> => {
    let opened = false;
    let refusedOnStartup: ErrorResult | null = null;
    let unavailable: Extract<StoreStart, { type: "unavailable" }> | null = null;

    const { manager, startSource, syncsSource } = await PersonalStorageManager.create<ListDataState>(
        callbacks.getInitialValue,
        {
            id: STORE_ID,
            getDefaultSyncs,
            validate: callbacks.validate,

            pollPeriodInSeconds: POLL_SECONDS,

            // Every target was empty or failed. The library would carry on with the initial value, which
            // would replace what a remote that failed holds, or copy the old database over a browser store
            // that failed but has data.
            handleAllEmptyAndFailedSyncsOnStartup: async (results) => {
                if (refusedOnStartup !== null) throw getReadError(refusedOnStartup);

                // There is nothing to carry on from here, so a damaged remote goes to recovery after all
                const damaged = results.find(({ value }) => value.error === "CORRUPT_VALUE");
                if (damaged) throw getReadError(damaged.value as ErrorResult);

                const remote = results.find(({ sync, value }) => !isLocalSync(sync) && value.type === "error");
                if (remote) throw getRemoteReadError(remote.sync, remote.value as ErrorResult);

                const local = results.find(({ sync }) => isLocalSync(sync))!.value as ErrorResult;
                if (local.error !== "OFFLINE" || mayHoldData(results.map(({ sync }) => sync)))
                    throw getReadError(local);

                unavailable = { type: "unavailable", reason: UNAVAILABLE_MESSAGE };
                return { behaviour: "VALUE", value: callbacks.getUnavailableValue() };
            },

            // A refusal during startup is thrown once the manager is created: with more than one target,
            // the others may have been read without one. Afterwards, nothing more is saved.
            // A remote that holds damaged data isn't written to, and its status says so, but the browser's
            // copy is as good as ever. Data from a newer version still stops everything: this one is out of date.
            onUnreadableValue: (error, source) => {
                const isRemote = source.type === "SYNC" && !isLocalSync(source.sync);
                if (isRemote && !callbacks.isFromNewerVersion(error.decoded)) return;

                if (!opened) {
                    refusedOnStartup ??= error;
                    return;
                }

                manager.close();
                callbacks.onUnusableValue(error.detail ?? error.error, getContents(error));
            },

            onValueUpdate: (value, origin) => {
                if (!opened || origin === "CREATION" || origin === "LOCAL") return;
                callbacks.onExternalValue(value, origin === "BROADCAST" ? "tab" : "target");
            },

            // Both are decided by `conflicts.ts`, from what the library knows of each target's history. When
            // the app starts, the browser's copy is the one read from its store. Afterwards, it is the value
            // the manager holds, which was last saved to the store when the store last saw a write.
            // TopHat's handlers return the value to keep from its own live state, so they don't need the
            // manager's.
            resolveConflictingSyncValuesOnStartup: (original, _getCurrentValue, syncs) => {
                const local = syncs.find(({ sync }) => isLocalSync(sync));
                return resolveConflict(
                    original,
                    local ?? null,
                    syncs.filter(({ sync }) => !isLocalSync(sync)),
                    "timestamps"
                );
            },
            resolveConflictingSyncsUpdate: (value, syncs, conflicts) => {
                const local = syncs.find(isLocalSync);
                return resolveConflict(
                    value,
                    // A browser copy that has itself changed underneath the manager can't be described here
                    local?.lastProcessedWriteTime && !conflicts.some(({ sync }) => isLocalSync(sync))
                        ? { sync: local, value: { timestamp: new Date(local.lastProcessedWriteTime), value } }
                        : null,
                    conflicts,
                    "choose"
                );
            },
        }
    );
    opened = true;

    if (refusedOnStartup !== null) {
        manager.close();
        throw getReadError(refusedOnStartup);
    }

    // Before the user edits a copy that another device may have changed. A closed manager ignores it.
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void manager.poll();
    });

    /** Settles a disagreement by the rules, or by asking the user where they can't */
    async function resolveConflict(
        original: ListDataState,
        local: HeldValue | null,
        /** Every other copy: the remotes, and the browser's if something else saved there since the app loaded */
        others: HeldValue[],
        withoutHistory: Disagreement["withoutHistory"]
    ): Promise<ListDataState> {
        const describe = (held: HeldValue) => ({
            ...toCopy(held),
            source: isLocalSync(held.sync)
                ? ({ type: "browser" } as const)
                : ({ type: "remote", target: held.sync.target.type } as const),
            readAgain: () => readHeldValueAgain(held, callbacks.validate),
        });
        const otherCopies = others.map(describe);
        const localCopy = local && describe(local);
        const live = callbacks.getLiveValue();

        const resolution = resolveCopies({
            local: localCopy ? { type: "known", copy: localCopy } : { type: "unknown" },
            others: otherCopies,
            original,
            live,
            liveHasUserChanges: callbacks.hasUserChanges(),
            withoutHistory,
        });
        if (resolution.type === "keep") return resolution.value;

        const copies = localCopy ? [localCopy, ...otherCopies] : otherCopies;
        const choices: StoreCopy[] = getChoices(copies, original, live);

        // No target holds the copy the app loaded - something else saved to the browser's store, or it can't be
        // read - so what is on screen, with any edit made since, is offered by itself, unless a target holds that
        if (!choices.some(({ isLive, value }) => isLive || isSameData(value, live)))
            choices.push({ source: { type: "open" }, timestamp: null, value: live, isLive: true });

        return callbacks.chooseCopy(choices, async () => {
            const held = await Promise.all(copies.map((copy) => copy.readAgain()));
            return held.some((value) => !isSameData(value, manager.getValue()));
        });
    }

    return {
        getValue: manager.getValue,
        start: unavailable ?? { type: startSource === "TARGET" ? "loaded" : "initial" },
        save: async (value) => (await manager.setValue(value)).saved.some(isLocalSync),
        getSyncs: manager.getSyncsState,
        subscribeToSyncs: manager.subscribeToSyncs,
        addRemote: (target, existing) =>
            manager.addTarget(target, existing.type === "replace" ? { replacing: existing.value } : {}),
        removeSync: manager.removeSync,
        close: manager.close,
        // A list of targets that couldn't be read loses any remote listed in it, which is worth being able to see
        debugVariables: { manager, syncsSource },
    };
};

/** Removes the saved row and the list of targets, for the recovery screen */
export const clearStore = async () => {
    const result = await IndexedDBTarget.clear(STORE_ID);
    if (result.type === "error")
        throw new Error(
            "TopHat could not clear the browser's data store" + (result.detail ? ": " + result.detail : ".")
        );

    PersonalStorageManager.clearSyncData(STORE_ID);
};

/** A fixed id, so that the data is found in the same row even if the list of targets is lost */
const getDefaultSyncs = async (): Promise<NewSync<DefaultTarget>[]> => [
    { target: await IndexedDBTarget.create(STORE_ID), compressed: true },
];

/** The browser's store is the IndexedDB target with TopHat's id: any other target is somewhere else */
export const isLocalSync = (sync: Sync<DefaultTarget>) =>
    sync.target instanceof IndexedDBTarget && sync.target.serialise().id === STORE_ID;

/** A value read from a target, as it was when the target was found to disagree with another */
interface HeldValue {
    sync: Sync<DefaultTarget>;
    value: TimestampedValue<ListDataState>;
}

/**
 * Read from the target itself, as the library is waiting for the user's choice. What is written afterwards is
 * still checked against what the library last saw, so this can't make it write over anything.
 */
const readHeldValueAgain = async (
    { sync, value: { timestamp, value } }: HeldValue,
    validate: StoreCallbacks["validate"]
): Promise<ListDataState> => {
    const latest = await sync.target.timestamp();
    if (latest.type === "error" || latest.value?.valueOf() === timestamp.valueOf()) return value;

    const read = await readValueFromTarget<ListDataState, DefaultTarget>(sync.target, sync.compressed, validate);
    return read.type === "value" && read.value !== null ? read.value.value : value;
};

/** Whether a target lacks something saved here, because a write to it failed or was refused */
export const hasMissedWrite = ({ status }: Sync<DefaultTarget>) =>
    status.type === "BEHIND" || status.type === "UNREADABLE";

/**
 * A target's copy, with what the library knows of the target's history. Its last processed write time
 * is that target's own timestamp for the last value it wrote there or read from there, so comparing the
 * two says whether anything else has written to it since.
 */
const toCopy = ({ sync, value: { timestamp, value } }: HeldValue): TargetCopy => {
    const history: TargetHistory =
        sync.lastProcessedWriteTime === undefined
            ? { type: "none" }
            : {
                  type: "known",
                  movedOn: timestamp.valueOf() !== new Date(sync.lastProcessedWriteTime).valueOf(),
                  missedWrite: hasMissedWrite(sync),
              };
    return { timestamp, value, history };
};

const UNAVAILABLE_MESSAGE =
    "TopHat could not open the browser's data store, perhaps because it is running in Private Browsing mode.";
const USED_BUT_UNAVAILABLE_MESSAGE =
    "TopHat could not open the browser's data store, although it has saved data there before.";

/**
 * Whether the browser's store may hold data, going by the syncs the manager started with: the library
 * has written to it or read from it before, or the data is synced somewhere else too. A store that
 * can't be opened then must not look like a new install.
 */
const mayHoldData = (syncs: Sync<DefaultTarget>[]) =>
    syncs.some((sync) => !isLocalSync(sync) || sync.lastProcessedWriteTime !== undefined);

const getRemoteReadError = (sync: Sync<DefaultTarget>, error: ErrorResult) => {
    const name = REMOTE_NAMES[sync.target.type] ?? "a remote copy";
    const problem = error.error === "OFFLINE" ? `TopHat could not reach ${name}` : `TopHat could not read ${name}`;
    const detail = error.detail ? ` (${error.detail})` : "";
    return new RemoteReadError(
        `${problem}, and there is no data saved in this browser to start from instead. Nothing has been changed.${detail}`
    );
};

const getReadError = (error: ErrorResult) => {
    if (error.error === "OFFLINE") return new StoreReadError(USED_BUT_UNAVAILABLE_MESSAGE, { type: "raw", raw: null });

    // A value that decoded but failed validation is described by the validation itself
    const message =
        error.error !== "CORRUPT_VALUE"
            ? "TopHat could not read the browser's data store: " + (error.detail ?? error.error)
            : error.decoded !== undefined
            ? error.detail ?? "The saved data can't be used."
            : "The saved data is damaged, and could not be decoded" + (error.detail ? ": " + error.detail : ".");

    return new StoreReadError(message, getContents(error));
};

const getContents = ({ decoded, buffer }: ErrorResult): UnusableContents =>
    decoded !== undefined ? { type: "value", value: decoded } : { type: "raw", raw: buffer ?? null };
