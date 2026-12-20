import type { PopupAlert } from "../../app/popups";
import { updateAndReload } from "../../app/update";
import type { DropboxLinkOutcome } from "../../state/logic/storage/dropbox";

/** Shown beside whatever started the link, since it may need an action to fix */
export type LinkProblem = Pick<PopupAlert, "message" | "action">;

export type LinkReport = { type: "problem"; problem: LinkProblem } | { type: "alert"; alert: PopupAlert };

export const reportLinkOutcome = (outcome: DropboxLinkOutcome): LinkReport => {
    switch (outcome.type) {
        case "failed":
        case "missing-permission":
            return { type: "problem", problem: { message: outcome.message } };
        case "outdated":
            return { type: "problem", problem: OUTDATED_PROBLEM };
        case "linked":
            return { type: "alert", alert: LINK_ALERTS[outcome.isInStep ? outcome.kept : "not-in-step"] };
        case "sign-in-cancelled":
        case "declined-to-choose":
        case "linked-in-another-tab":
            return { type: "alert", alert: LINK_ALERTS[outcome.type] };
    }
};

const OUTDATED_PROBLEM: LinkProblem = {
    message: "This Dropbox account holds data from a newer version of TopHat. Update TopHat, then link it again.",
    action: { name: "Update", callback: updateAndReload },
};

const LINK_ALERTS = {
    "sign-in-cancelled": { message: "Dropbox sign-in was cancelled, or the popup was blocked.", severity: "warning" },
    "declined-to-choose": { message: "Dropbox not linked. Nothing has been changed.", severity: "info" },
    "linked-in-another-tab": { message: "Dropbox was linked in another tab.", severity: "info" },
    browser: { message: "Dropbox linked, and syncing.", severity: "success" },
    dropbox: { message: "Dropbox linked, and the data in it loaded.", severity: "success" },
    "not-in-step": { message: "Dropbox linked, but your data hasn't reached it yet.", severity: "warning" },
} as const satisfies Record<string, PopupAlert>;
