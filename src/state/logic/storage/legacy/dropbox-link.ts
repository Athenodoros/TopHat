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
    UNREADABLE_ACCOUNT,
} from "../dropbox";
import { getRemoteChangeProblem, getSyncs } from "../index";

/** Nothing is thrown, since the app is on screen by then. A failure that may pass is tried again on the next boot. */
export const moveLegacyDropboxLink = async () => {
    try {
        const outcome = await tryToMoveLink();
        if (outcome?.type === "failed") console.error(MOVE_FAILED, outcome);
    } catch (error) {
        console.error(MOVE_FAILED, error);
    }
};

const tryToMoveLink = async (): Promise<DropboxLinkOutcome | null> => {
    const link = TopHatStore.getState().data.user.entities[StubUserID]?.dropbox;
    if (link === undefined || getRemoteChangeProblem()) return null;

    const isUnfinishedRedirect = link === "loading";
    if (isUnfinishedRedirect || findDropboxSync(getSyncs())) {
        clearLink({ expired: false });
        return null;
    }

    const target = await DropboxTarget.fromRefreshToken(DROPBOX_APP_KEY, link.refreshToken, DROPBOX_PATH);
    if (target.type === "value") return connectAccount(target.value, "moving-old-link");

    if (target.error === "INVALID_AUTH") clearLink({ expired: true });
    return { type: "failed", message: describeError(UNREADABLE_ACCOUNT, target) };
};

const clearLink = (payload: { expired: boolean }) => TopHatDispatch(DataSlice.actions.clearLegacyDropboxLink(payload));

const MOVE_FAILED = "TopHat could not move the Dropbox link an earlier version made";
