/**
 * A Dropbox account as a remote target. The account is read before anything is written, and where it and
 * the browser both hold data of the user's own, they choose which to keep.
 */

import { DefaultTarget, DropboxTarget, ErrorResult, readValueFromTarget, Sync } from "personal-storage-wrapper";
import { useSyncExternalStore } from "react";
import { TopHatDispatch, TopHatStore } from "../..";
import { BASE_PATHNAME } from "../../app";
import { DataSlice, ListDataState, toListDataState } from "../../data";
import { holdsRealData, isSameData } from "./conflicts";
import {
    addRemoteTarget,
    askWhichToKeepWhenLinking,
    getProblemWithValue,
    getRemoteChangeProblem,
    getSyncs,
    isFromNewerVersion,
    loadRemoteValue,
    removeRemoteSync,
} from "./index";
import { readLegacyDropboxBackup } from "./legacy/dropbox";

export const DROPBOX_APP_KEY = "7ru69iyjvo0wz6t";
const DROPBOX_REDIRECT_URI = `${window.location.origin}${BASE_PATHNAME}/dropbox.html`;

/** Gzipped JSON of the lists the browser's store holds */
export const DROPBOX_PATH = "/data.json.gz";

const MANAGER_COMPRESSES_TARGETS = true;

export const findDropboxSync = (syncs: readonly Sync<DefaultTarget>[]) =>
    syncs.find((sync): sync is Sync<DropboxTarget> => sync.target instanceof DropboxTarget);

export type DropboxLinkOutcome =
    /** `isInStep` is false where the account is linked, but the data has yet to reach it */
    | { type: "linked"; kept: "browser" | "dropbox"; isInStep: boolean }
    | { type: "sign-in-cancelled" }
    | { type: "declined-to-choose" }
    /** Another tab linked an account while this one was asking which copy to keep */
    | { type: "linked-in-another-tab" }
    /** The account holds data from a newer version of TopHat, so this one has to be updated first */
    | { type: "outdated" }
    /** Dropbox won't let this link read the account: only a new sign-in gets the permissions the Dropbox app has now */
    | { type: "missing-permission"; message: string }
    | { type: "failed"; message: string };

/** Kept here since the settings page goes away while the user chooses between copies */
let isLinking = false;
const linkingListeners = new Set<() => void>();
const setIsLinking = (value: boolean) => {
    isLinking = value;
    linkingListeners.forEach((listener) => listener());
};
const subscribeToLinking = (listener: () => void) => {
    linkingListeners.add(listener);
    return () => void linkingListeners.delete(listener);
};
export const useIsLinkingDropbox = () => useSyncExternalStore(subscribeToLinking, () => isLinking);

export const whileLinking = <T>(link: () => Promise<T>): Promise<T> => {
    setIsLinking(true);
    return link().finally(() => setIsLinking(false));
};

export const linkDropboxAccount = (): Promise<DropboxLinkOutcome> => whileLinking(signInAndConnect);

const signInAndConnect = async (): Promise<DropboxLinkOutcome> => {
    const problem = getLinkProblem();
    if (problem) return { type: "failed", message: problem };

    const signedIn = await DropboxTarget.setupInPopup(DROPBOX_APP_KEY, DROPBOX_REDIRECT_URI, DROPBOX_PATH);
    if (signedIn.type === "error")
        return {
            type: "failed",
            message: describeError("TopHat could not sign in to Dropbox.", signedIn, SIGN_IN_REFUSED),
        };
    if (signedIn.value === null) return { type: "sign-in-cancelled" };

    return connectAccount(signedIn.value, "user-asked");
};

/** Stops syncing to Dropbox. What is in the account, and in the browser, is left as it is. */
export const unlinkDropbox = async () => {
    const sync = findDropboxSync(getSyncs());
    if (sync) await removeRemoteSync(sync);
};

const isDropboxLinked = () => findDropboxSync(getSyncs()) !== undefined;

const getLinkProblem = () =>
    getRemoteChangeProblem() ??
    (isDropboxLinked() ? "A Dropbox account is linked already. Remove it to link another." : null);

/**
 * Deciding which copy to keep
 */

interface AccountCopy {
    /** The file TopHat syncs to, or if that is missing, the backup an earlier version left */
    type: "current" | "legacy";
    value: ListDataState;
    savedAt: Date;
}

type AccountContents =
    | AccountCopy
    | { type: "empty" }
    | { type: "outdated" }
    | { type: "missing-permission"; error: ErrorResult }
    | { type: "failed"; message: string };

const readAccount = async (target: DropboxTarget): Promise<AccountContents> => {
    const current = await readValueFromTarget<ListDataState, DropboxTarget>(
        target,
        MANAGER_COMPRESSES_TARGETS,
        getProblemWithValue
    );
    if (current.type === "error") {
        if (isFromNewerVersion(current.decoded)) return { type: "outdated" };
        if (lacksPermission(current)) return { type: "missing-permission", error: current };
        const lead = current.error === "CORRUPT_VALUE" ? UNUSABLE_FILE : UNREADABLE_ACCOUNT;
        return { type: "failed", message: describeError(lead, current) };
    }
    if (current.value !== null)
        return { type: "current", value: current.value.value, savedAt: current.value.timestamp };

    const legacy = await readLegacyDropboxBackup(target);
    switch (legacy.type) {
        case "missing":
            return { type: "empty" };
        case "unreachable":
            if (lacksPermission(legacy.error)) return { type: "missing-permission", error: legacy.error };
            return { type: "failed", message: describeError(UNREADABLE_ACCOUNT, legacy.error) };
        case "unusable":
            return { type: "failed", message: UNUSABLE_LEGACY_BACKUP + legacy.message };
        case "backup": {
            const problem = getProblemWithValue(legacy.value);
            if (problem) return { type: "failed", message: UNUSABLE_LEGACY_BACKUP + problem };
            return { type: "legacy", value: legacy.value, savedAt: legacy.savedAt };
        }
    }
};

/**
 * A grant's permissions are fixed when the user signs in, so Dropbox gives `missing_scope` every time. Any other
 * refusal of a token that has just worked may pass.
 */
const lacksPermission = ({ error, detail }: ErrorResult) =>
    error === "INVALID_AUTH" && detail?.startsWith("missing_scope") === true;

type LinkReason = "user-asked" | "moving-old-link";

type LinkDecision =
    | { type: "keep-browser" }
    | { type: "keep-dropbox"; value: ListDataState }
    | { type: "ask"; copy: AccountCopy };

const decide = (account: AccountCopy | { type: "empty" }, browser: ListDataState, reason: LinkReason): LinkDecision => {
    if (account.type === "empty" || isSameData(account.value, browser)) return { type: "keep-browser" };
    if (!holdsRealData(browser)) return { type: "keep-dropbox", value: account.value };
    if (!holdsRealData(account.value)) return { type: "keep-browser" };

    const isThisBrowsersBackup = reason === "moving-old-link" && account.type === "legacy";
    return isThisBrowsersBackup ? { type: "keep-browser" } : { type: "ask", copy: account };
};

const askWhichCopyToKeep = async (target: DropboxTarget, copy: AccountCopy) => {
    const kept = await askWhichToKeepWhenLinking(target, copy, isDropboxLinked);
    if (kept === null && isDropboxLinked()) return { type: "linked-in-another-tab" } as const;
    if (kept === null) return { type: "decline" } as const;
    return kept === "remote"
        ? ({ type: "keep-dropbox", value: copy.value } as const)
        : ({ type: "keep-browser" } as const);
};

export const connectAccount = async (target: DropboxTarget, reason: LinkReason): Promise<DropboxLinkOutcome> => {
    const account = await readAccount(target);
    if (account.type === "missing-permission") {
        const refused = reason === "moving-old-link" ? LEGACY_LINK_REFUSED : ACCOUNT_REFUSED;
        return { type: "missing-permission", message: describeError(UNREADABLE_ACCOUNT, account.error, refused) };
    }
    if (account.type === "failed" || account.type === "outdated") return account;

    const problemSinceReading = getLinkProblem();
    if (problemSinceReading) return { type: "failed", message: problemSinceReading };

    const decision = decide(account, toListDataState(TopHatStore.getState().data), reason);
    const settled = decision.type === "ask" ? await askWhichCopyToKeep(target, decision.copy) : decision;
    if (settled.type === "linked-in-another-tab") return settled;
    if (settled.type === "decline") return { type: "declined-to-choose" };

    const problemSinceAsking = getLinkProblem();
    if (problemSinceAsking) return { type: "failed", message: problemSinceAsking };

    // If the file has changed since it was read, the user is asked again rather than it being replaced
    const existing =
        account.type === "current" ? { type: "replace" as const, value: account.value } : { type: "ask" as const };
    await addRemoteTarget(target, existing, () => {
        if (settled.type === "keep-dropbox") loadRemoteValue(settled.value);
        TopHatDispatch(DataSlice.actions.clearLegacyDropboxLink({ expired: false }));
    });
    return {
        type: "linked",
        kept: settled.type === "keep-dropbox" ? "dropbox" : "browser",
        isInStep: findDropboxSync(getSyncs())?.status.type === "IN_STEP",
    };
};

/**
 * What to tell the user
 */

export const DROPBOX_FAILING_MESSAGE =
    "Dropbox isn't accepting TopHat's requests, and not because the browser is offline. If this keeps happening, remove the link and create it again.";

export const DROPBOX_UNREADABLE_MESSAGE = `TopHat can't use the data in this Dropbox account, so it has stopped syncing to it. Your data is still saved in this browser. To start again, restore an earlier version of data.json.gz in Dropbox, or delete it to upload this browser's data.`;

export const UNREADABLE_ACCOUNT = "TopHat could not read the data in this Dropbox account.";
const UNUSABLE_FILE = "The TopHat data in this Dropbox account can't be used.";
const UNUSABLE_LEGACY_BACKUP = "The backup an earlier version of TopHat left in this Dropbox account can't be used: ";

const SIGN_IN_REFUSED = "Dropbox didn't accept the sign-in. Try linking the account again.";
const ACCOUNT_REFUSED = "Dropbox refused the account: TopHat may not have permission to read and write its files.";
export const LEGACY_LINK_REFUSED =
    "Dropbox no longer accepts the link an earlier version of TopHat made. Link the account again to keep syncing.";

/** With whatever Dropbox said after it, since `missing_scope/..` says far more than the sentence can */
export const describeError = (lead: string, { error, detail }: ErrorResult, refused: string = ACCOUNT_REFUSED) => {
    const reason =
        error === "INVALID_AUTH" ? " " + refused : error === "OFFLINE" ? " TopHat could not reach Dropbox." : "";
    return lead + reason + (detail ? ` (${detail})` : "");
};
