import { CheckCircle, CloudOff, Warning } from "@mui/icons-material";
import { Alert, Button, Card, CircularProgress, Typography } from "@mui/material";
import { Box, SxProps } from "@mui/system";
import type { SyncStatus } from "personal-storage-wrapper";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { setPopupAlert } from "../../app/popups";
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
    unlinkDropbox,
} from "../../state/logic/storage/dropbox";
import { moveLegacyDropboxLink } from "../../state/logic/storage/legacy/dropbox-link";
import { useIsLinkingDropbox } from "../../state/logic/storage/linking";
import { Greys, Intents } from "../../styles/colours";
import DropboxLogo from "./dropbox.svg";
import { LinkProblem, reportLinkOutcome } from "./link-outcome";
import { SettingsDialogContents, SettingsDialogDivider, SettingsDialogPage } from "./shared";

export const DialogStorageContents: React.FC = () => {
    const dropbox = findDropboxSync(useSyncs());
    const legacyLink = useUserData((user) => (typeof user.dropbox === "object" ? user.dropbox : undefined));

    const [changing, setChanging] = useState(false);
    const isLinking = useIsLinkingDropbox();
    const { problem, clearProblem, showProblem, showOutcome } = useLinkOutcome();

    // Called in the click itself, since Safari only allows the sign-in popup then
    const runChange = (change: () => Promise<void>) => {
        clearProblem();
        setChanging(true);
        change()
            .catch((error: unknown) => showProblem({ message: error instanceof Error ? error.message : String(error) }))
            .finally(() => setChanging(false));
    };
    const link = () => runChange(async () => showOutcome(await linkDropboxAccount()));
    const moveLegacyLink = () =>
        runChange(async () => {
            const outcome = await moveLegacyDropboxLink();
            if (outcome.type !== "no-longer-needed") showOutcome(outcome);
        });
    const unlink = () => runChange(unlinkDropbox);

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
                    <LinkProblemAlert problem={problem} sx={{ margin: "10px 50px 0 50px", flexShrink: 0 }} />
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

/**
 * Shows how linking went: a problem beside whatever started it, or a snack once it is gone, since signing in and
 * reading the account take a while
 */
export const useLinkOutcome = () => {
    const [problem, setProblem] = useState<LinkProblem | null>(null);

    const isShown = useRef(false);
    useEffect(() => {
        isShown.current = true;
        return () => void (isShown.current = false);
    }, []);

    const showProblem = useCallback(
        (problem: LinkProblem) =>
            isShown.current ? setProblem(problem) : setPopupAlert({ ...problem, severity: "error", duration: null }),
        []
    );
    const showOutcome = useCallback(
        (outcome: DropboxLinkOutcome) => {
            const report = reportLinkOutcome(outcome);
            if (report.type === "problem") showProblem(report.problem);
            else setPopupAlert(report.alert);
        },
        [showProblem]
    );
    const clearProblem = useCallback(() => setProblem(null), []);

    return { problem, clearProblem, showProblem, showOutcome };
};

export const LinkProblemAlert: React.FC<{ problem: LinkProblem; sx?: SxProps }> = ({ problem, sx }) => (
    <Alert
        severity="error"
        sx={sx}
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
);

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
