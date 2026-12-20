/**
 * The link earlier versions of TopHat made to a Dropbox account: a refresh token in the user's settings,
 * which is moved over to a linked account on boot. Once nobody has one left, this file can go.
 */

import { DropboxTarget } from "personal-storage-wrapper";
import { TopHatDispatch, TopHatStore } from "../../..";
import { DataSlice } from "../../../data";
import { StubUserID } from "../../../data/types";
import {
    connectAccount,
    describeError,
    DROPBOX_APP_KEY,
    DROPBOX_PATH,
    DropboxLinkOutcome,
    findDropboxSync,
    LEGACY_LINK_REFUSED,
    UNREADABLE_ACCOUNT,
} from "../dropbox";
import { getRemoteChangeProblem, getSyncs } from "../index";
import { whileLinking } from "../linking";

/**
 * Says in this browser, rather than in the synced data, that the user was asked which copy to keep and chose not
 * to link the account. They aren't asked on every boot after that: the storage settings can still move the link.
 */
const DECLINED_KEY = "tophat-legacy-dropbox-link-declined";

/** Nothing is thrown, since the app is on screen by then. A failure that may pass is tried again on the next boot. */
export const moveLegacyDropboxLinkOnBoot = async () => {
    try {
        if (getLink() === undefined) return localStorage.removeItem(DECLINED_KEY);
        if (localStorage.getItem(DECLINED_KEY) !== null) return;

        const outcome = await moveLegacyDropboxLink();
        if (outcome.type === "failed" || outcome.type === "missing-permission" || outcome.type === "outdated")
            console.error(MOVE_FAILED, outcome);
    } catch (error) {
        console.error(MOVE_FAILED, error);
    }
};

export const moveLegacyDropboxLink = (): Promise<DropboxLinkOutcome | { type: "no-longer-needed" }> =>
    whileLinking(async () => {
        const problem = getRemoteChangeProblem();
        if (problem) return { type: "failed", message: problem };

        const link = getLink();
        if (link === undefined) return { type: "no-longer-needed" };

        const isUnfinishedRedirect = link === "loading";
        if (isUnfinishedRedirect || findDropboxSync(getSyncs())) {
            clearLink({ expired: false });
            return { type: "no-longer-needed" };
        }

        const target = await DropboxTarget.fromRefreshToken(DROPBOX_APP_KEY, link.refreshToken, DROPBOX_PATH);
        if (target.type === "value") {
            const outcome = await connectAccount(target.value, "moving-old-link");
            if (outcome.type === "declined-to-choose") localStorage.setItem(DECLINED_KEY, "true");
            // An earlier version only ever wrote to the account, so the link it made may have no permission to read
            if (outcome.type === "missing-permission") clearLink({ expired: true });
            return outcome;
        }

        if (target.error === "INVALID_AUTH") clearLink({ expired: true });
        return { type: "failed", message: describeError(UNREADABLE_ACCOUNT, target, LEGACY_LINK_REFUSED) };
    });

const getLink = () => TopHatStore.getState().data.user.entities[StubUserID]?.dropbox;

const clearLink = (payload: { expired: boolean }) => TopHatDispatch(DataSlice.actions.clearLegacyDropboxLink(payload));

const MOVE_FAILED = "TopHat could not move the Dropbox link an earlier version made";
