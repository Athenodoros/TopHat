import { CheckCircle, CloudOff, Warning } from "@mui/icons-material";
import { Alert, Button, Card, CircularProgress, Typography } from "@mui/material";
import { Box } from "@mui/system";
import type { DropboxTarget, Sync, SyncStatus } from "personal-storage-wrapper";
import React, { useEffect, useRef, useState } from "react";
import { PopupAlert, setPopupAlert } from "../../app/popups";
import { updateAndReload } from "../../app/update";
import { assertNever } from "../../shared/data";
import { TopHatDispatch } from "../../state";
import { DataSlice } from "../../state/data";
import { useUserData } from "../../state/data/hooks";
import { useSyncs } from "../../state/logic/storage";
import {
    DROPBOX_FAILING_MESSAGE,
    DROPBOX_UNREADABLE_MESSAGE,
    DropboxLinkOutcome,
    findDropboxSync,
    linkDropboxAccount,
    relinkDropbox,
    unlinkDropbox,
    useIsLinkingDropbox,
} from "../../state/logic/storage/dropbox";
import { moveLegacyDropboxLink } from "../../state/logic/storage/legacy/dropbox-link";
import { hasMissedWrite } from "../../state/logic/storage/store";
import { Greys, Intents } from "../../styles/colours";
import DropboxLogo from "./dropbox.svg";
import { SettingsDialogContents, SettingsDialogDivider, SettingsDialogPage } from "./shared";

const UNDO_MILLIS = 30 * 1000;

export const DialogStorageContents: React.FC = () => {
    const dropbox = findDropboxSync(useSyncs());
    const legacyLink = useUserData((user) => (typeof user.dropbox === "object" ? user.dropbox : undefined));

    const [changing, setChanging] = useState(false);
    const isLinking = useIsLinkingDropbox();
    const [problem, setProblem] = useState<Problem | null>(null);
    const [removed, setRemoved] = useState<Sync<DropboxTarget> | null>(null);

    useEffect(() => {
        if (removed === null) return;
        const timeout = setTimeout(() => setRemoved(null), UNDO_MILLIS);
        return () => clearTimeout(timeout);
    }, [removed]);

    const isOpen = useRef(false);
    useEffect(() => {
        isOpen.current = true;
        return () => void (isOpen.current = false);
    }, []);

    // Signing in and reading the account take a while, and the settings may be closed by the time they fail
    const showProblem = (problem: Problem) =>
        isOpen.current ? setProblem(problem) : setPopupAlert({ ...problem, severity: "error", duration: null });

    // Called in the click itself, since Safari only allows the sign-in popup then
    const runChange = (change: () => Promise<void>) => {
        setProblem(null);
        setChanging(true);
        change()
            .catch((error: unknown) => showProblem({ message: error instanceof Error ? error.message : String(error) }))
            .finally(() => setChanging(false));
    };
    const showOutcome = (outcome: DropboxLinkOutcome) => {
        if (outcome.type === "failed") return showProblem({ message: outcome.message });
        if (outcome.type === "outdated") return showProblem(OUTDATED_PROBLEM);
        if (outcome.type !== "linked") return setPopupAlert(LINK_ALERTS[outcome.type]);

        setRemoved(null);
        setPopupAlert(LINK_ALERTS[outcome.isInStep ? outcome.kept : "not-in-step"]);
    };
    const link = () => runChange(async () => showOutcome(await linkDropboxAccount()));
    const moveLegacyLink = () =>
        runChange(async () => {
            const outcome = await moveLegacyDropboxLink();
            if (outcome.type !== "no-longer-needed") showOutcome(outcome);
        });
    const unlink = () => runChange(async () => setRemoved(await unlinkDropbox()));
    const undoUnlink = (sync: Sync<DropboxTarget>) =>
        runChange(async () => {
            await relinkDropbox(sync);
            setRemoved(null);
        });

    return (
        <SettingsDialogPage title="Cloud Data Storage">
            <Typography variant="body2">
                TopHat can sync data to Dropbox, which enables copying data across computers and recovery in case of
                problems. This is strictly optional, and will only run after an account is connected and the app is
                online.
            </Typography>
            <SettingsDialogDivider />
            <SettingsDialogContents>
                {problem ? (
                    <Alert
                        severity="error"
                        sx={{ margin: "10px 50px 0 50px", flexShrink: 0 }}
                        action={
                            problem.action ? (
                                <Button color="inherit" size="small" onClick={problem.action.callback}>
                                    {problem.action.name}
                                </Button>
                            ) : undefined
                        }
                    >
                        {problem.message}
                    </Alert>
                ) : undefined}
                <Card
                    sx={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        margin: "10px 50px",
                        padding: "20px 0 40px 0",
                        flexShrink: 0,
                        "& > img:first-of-type": {
                            width: 150,
                            padding: "16px 0",
                        },
                        "& > button": {
                            marginTop: 10,
                        },
                    }}
                >
                    <img src={DropboxLogo} />
                    {changing || isLinking ? (
                        <CircularProgress />
                    ) : dropbox ? (
                        <>
                            <Account {...dropbox.target.user} status={describeStatus(dropbox.status)} />
                            <RemoveButton key="dropbox" onRemove={unlink} />
                        </>
                    ) : removed ? (
                        <>
                            <Account
                                {...removed.target.user}
                                status={hasMissedWrite(removed) ? REMOVED_BEHIND_STATUS : REMOVED_STATUS}
                            />
                            <Button onClick={() => undoUnlink(removed)}>Undo</Button>
                            <LinkButton onClick={link} text="Link Account" />
                        </>
                    ) : legacyLink ? (
                        <>
                            <Account {...legacyLink} status={LEGACY_LINK_STATUS} />
                            <LinkButton onClick={moveLegacyLink} text="Link Now" />
                            <RemoveButton key="legacy" onRemove={clearLegacyLink} />
                        </>
                    ) : (
                        <LinkButton onClick={link} text="Link Account" />
                    )}
                </Card>
            </SettingsDialogContents>
        </SettingsDialogPage>
    );
};

type Problem = Pick<PopupAlert, "message" | "action">;

const OUTDATED_PROBLEM: Problem = {
    message: "This Dropbox account holds data from a newer version of TopHat. Update TopHat, then link it again.",
    action: { name: "Update", callback: updateAndReload },
};

const LINK_ALERTS = {
    "sign-in-cancelled": { message: "Dropbox sign-in was cancelled, or the popup was blocked.", severity: "warning" },
    "declined-to-choose": { message: "Dropbox not linked. Nothing has been changed.", severity: "info" },
    browser: { message: "Dropbox linked, and syncing.", severity: "success" },
    dropbox: { message: "Dropbox linked, and the data in it loaded.", severity: "success" },
    "not-in-step": { message: "Dropbox linked, but your data hasn't reached it yet.", severity: "warning" },
} as const;

const clearLegacyLink = () => TopHatDispatch(DataSlice.actions.clearLegacyDropboxLink({ expired: false }));

const LinkButton: React.FC<{ onClick: () => void; text: string }> = ({ onClick, text }) => (
    <Button size="large" onClick={onClick} variant="outlined">
        {text}
    </Button>
);

const RemoveButton: React.FC<{ onRemove: () => void }> = ({ onRemove }) => {
    const [confirming, setConfirming] = useState(false);
    return (
        <Button
            color="error"
            variant={confirming ? "contained" : undefined}
            onClick={confirming ? onRemove : () => setConfirming(true)}
        >
            {confirming ? "Confirm" : "Remove"}
        </Button>
    );
};

interface AccountStatus {
    icon: React.ReactNode;
    message: { text: string; colour: string } | null;
}

const Account: React.FC<{ name: string; email: string; status: AccountStatus }> = ({ name, email, status }) => (
    <>
        <Box sx={{ display: "flex", alignItems: "center" }}>
            <Typography variant="subtitle2" marginRight={10}>
                {name}
            </Typography>
            {status.icon}
        </Box>
        <Typography variant="caption" color={Greys[700]}>
            {email}
        </Typography>
        {status.message ? (
            <Typography
                variant="caption"
                color={status.message.colour}
                sx={{ margin: "12px 30px 0 30px", textAlign: "center" }}
            >
                {status.message.text}
            </Typography>
        ) : undefined}
    </>
);

const IN_STEP_ICON = <CheckCircle htmlColor={Intents.success.light} fontSize="small" />;
const WAITING_ICON = <CloudOff htmlColor={Greys[600]} fontSize="small" />;
const FAILING_ICON = <Warning htmlColor={Intents.danger.light} fontSize="small" />;

const waiting = (text: string): AccountStatus => ({ icon: WAITING_ICON, message: { text, colour: Greys[700] } });
const failing = (text: string): AccountStatus => ({
    icon: FAILING_ICON,
    message: { text, colour: Intents.danger.main },
});

const FAILING = failing(DROPBOX_FAILING_MESSAGE);
const UNREADABLE = failing(DROPBOX_UNREADABLE_MESSAGE);
const LEGACY_LINK_STATUS = waiting(
    "Linked by an earlier version of TopHat. Nothing is backed up to this account until it is linked again here."
);

const REMOVED_STATUS = waiting("No longer syncing. Your data is still in this account, and in this browser.");
const REMOVED_BEHIND_STATUS = waiting(
    "No longer syncing. Your data is still in this browser, but the latest changes never reached this account."
);

const describeStatus = (status: SyncStatus): AccountStatus => {
    switch (status.type) {
        case "IN_STEP":
            return { icon: IN_STEP_ICON, message: null };
        case "UNREACHABLE":
            return status.cause === "FAILED" ? FAILING : waiting("TopHat can't reach Dropbox at the moment.");
        case "BEHIND":
            switch (status.cause) {
                case "FAILED":
                    return FAILING;
                case "MOVED_ON":
                    return waiting("This account has changed elsewhere, and TopHat is checking it.");
                case "OFFLINE":
                case "INHERITED":
                    return waiting(
                        "The latest changes haven't reached this account yet. TopHat sends them once it can reach Dropbox."
                    );
                default:
                    return assertNever(status);
            }
        case "UNREADABLE":
            return UNREADABLE;
        default:
            return assertNever(status);
    }
};
