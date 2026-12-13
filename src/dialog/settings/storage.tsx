import { CheckCircle, CloudOff, Warning } from "@mui/icons-material";
import { Alert, Button, Card, CircularProgress, Typography } from "@mui/material";
import { Box } from "@mui/system";
import type { DropboxTarget, Sync, SyncStatus } from "personal-storage-wrapper";
import React, { useEffect, useRef, useState } from "react";
import { setPopupAlert } from "../../app/popups";
import { assertNever } from "../../shared/data";
import { TopHatDispatch } from "../../state";
import { DataSlice } from "../../state/data";
import { useUserData } from "../../state/data/hooks";
import { useSyncs } from "../../state/logic/storage";
import {
    DROPBOX_FAILING_MESSAGE,
    DROPBOX_UNREADABLE_MESSAGE,
    findDropboxSync,
    linkDropboxAccount,
    relinkDropbox,
    unlinkDropbox,
    useIsLinkingDropbox,
} from "../../state/logic/storage/dropbox";
import { Greys, Intents } from "../../styles/colours";
import DropboxLogo from "./dropbox.svg";
import { SettingsDialogContents, SettingsDialogDivider, SettingsDialogPage } from "./shared";

const UNDO_MILLIS = 30 * 1000;

export const DialogStorageContents: React.FC = () => {
    const dropbox = findDropboxSync(useSyncs());
    const legacyLink = useUserData((user) => (typeof user.dropbox === "object" ? user.dropbox : undefined));

    const [changing, setChanging] = useState(false);
    const isLinking = useIsLinkingDropbox();
    const [problem, setProblem] = useState<string | null>(null);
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
    const showProblem = (message: string) =>
        isOpen.current ? setProblem(message) : setPopupAlert({ message, severity: "error", duration: null });

    // Called in the click itself, since Safari only allows the sign-in popup then
    const runChange = (change: () => Promise<void>) => {
        setProblem(null);
        setChanging(true);
        change()
            .catch((error: unknown) => showProblem(error instanceof Error ? error.message : String(error)))
            .finally(() => setChanging(false));
    };
    const link = () =>
        runChange(async () => {
            const outcome = await linkDropboxAccount();
            if (outcome.type === "failed") showProblem(outcome.message);
            else setPopupAlert(LINK_ALERTS[outcome.type === "linked" ? outcome.kept : outcome.type]);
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
                            <Account {...removed.target.user} status={REMOVED_STATUS} />
                            <Button onClick={() => undoUnlink(removed)}>Undo</Button>
                        </>
                    ) : legacyLink ? (
                        <>
                            <Account {...legacyLink} status={LEGACY_LINK_STATUS} />
                            <RemoveButton key="legacy" onRemove={clearLegacyLink} />
                        </>
                    ) : (
                        <Button size="large" onClick={link} variant="outlined">
                            Link Account
                        </Button>
                    )}
                </Card>
                {problem ? (
                    <Alert severity="error" sx={{ margin: "0 50px 10px 50px" }}>
                        {problem}
                    </Alert>
                ) : undefined}
            </SettingsDialogContents>
        </SettingsDialogPage>
    );
};

const LINK_ALERTS = {
    "sign-in-cancelled": { message: "Dropbox sign-in was cancelled, or the popup was blocked.", severity: "warning" },
    "declined-to-choose": { message: "Dropbox not linked. Nothing has been changed.", severity: "info" },
    browser: { message: "Dropbox linked, and syncing.", severity: "success" },
    dropbox: { message: "Dropbox linked, and the data in it loaded.", severity: "success" },
} as const;

const clearLegacyLink = () => TopHatDispatch(DataSlice.actions.clearLegacyDropboxLink({ expired: false }));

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
    "Linked by an earlier version of TopHat. Nothing is backed up to this account until TopHat has moved the link over, which it tries each time it starts."
);

const REMOVED_STATUS = waiting("No longer syncing. Your data is still in this account, and in this browser.");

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
