import styled from "@emotion/styled";
import { Button, CircularProgress, TextField, Typography } from "@mui/material";
import { Box } from "@mui/system";
import { strToU8, zipSync } from "fflate";
import { toPairs } from "lodash";
import Papa from "papaparse";
import React, { useCallback, useState } from "react";
import { setPopupAlert } from "../../app/popups";
import { createAndDownloadFile } from "../../shared/data";
import { handleTextFieldChange } from "../../shared/events";
import { TopHatStore } from "../../state";
import { DataKeys } from "../../state/data/types";
import { importData, readDataFile } from "../../state/logic/import";
import { restartDemo, wipeAllData } from "../../state/logic/startup";
import { useSyncs } from "../../state/logic/storage";
import { findDropboxSync } from "../../state/logic/storage/dropbox";
import { useIsLinkingDropbox } from "../../state/logic/storage/linking";
import { hasMissedWrite } from "../../state/logic/storage/store";
import { Greys, WHITE } from "../../styles/colours";
import { EditValueContainer } from "../shared";
import { SettingsDialogContents, SettingsDialogDivider, SettingsDialogPage } from "./shared";

const ActionSx = { textAlign: "center", width: 100, height: 61 } as const;
const ItalicsSx = { fontStyle: "italic", color: Greys[700] } as const;
const InputTextField = styled(TextField)({ margin: "10px 50px 0 50px" });

export const DialogExportContents: React.FC = () => {
    return (
        <SettingsDialogPage title="Export Data to Files">
            <Typography variant="body2">
                All data in TopHat can be exported in standard data formats: after all, it's all your data! Choose
                between the formats below - the buttons will download all data to your computer.
            </Typography>
            <SettingsDialogDivider />
            <SettingsDialogContents>
                <EditValueContainer
                    label={
                        <Button sx={ActionSx} variant="outlined" onClick={createCSVDownload}>
                            Export CSV
                        </Button>
                    }
                >
                    <Typography variant="body2" sx={ItalicsSx}>
                        Good for Excel analysis or uploads to other personal finance applications.
                    </Typography>
                </EditValueContainer>
                <EditValueContainer
                    label={
                        <Button sx={ActionSx} variant="outlined" onClick={createJSONDownload}>
                            Export JSON
                        </Button>
                    }
                >
                    <Typography variant="body2" sx={ItalicsSx}>
                        Used to restore information to TopHat, or for analytical and programming tools.
                    </Typography>
                </EditValueContainer>
            </SettingsDialogContents>
        </SettingsDialogPage>
    );
};

const createJSONDownload = () => createAndDownloadFile("TopHat Data.json", JSON.stringify(TopHatStore.getState().data));
const createCSVDownload = () => {
    const state = TopHatStore.getState().data;

    const files = DataKeys.filter((key) => key !== "patches").map((key) => [
        `${key}.csv`,
        strToU8(
            key === "user"
                ? Papa.unparse(toPairs(state[key]))
                : Papa.unparse(state[key].ids.map((id) => state[key].entities[id]!))
        ),
    ]);

    const zip = new Uint8Array(zipSync(Object.fromEntries(files))); // A copy, over an ArrayBuffer as Blob needs
    createAndDownloadFile("TopHat Data.zip", new Blob([zip]));
};

export const DialogImportContents: React.FC = () => {
    const dropbox = findDropboxSync(useSyncs());
    const unlinksDropbox = dropbox ? (hasMissedWrite(dropbox) ? UNLINKS_DROPBOX_BEHIND : UNLINKS_DROPBOX) : "";
    const [text, setText] = useState("");
    const [running, setRunning] = useState<"import" | "demo" | "wipe" | null>(null);
    const isLinking = useIsLinkingDropbox();
    const ButtonProps = {
        variant: "outlined",
        color: "error",
        sx: ActionSx,
        disabled: running !== null || text.toUpperCase() !== "PERMANENTLY DELETE ALL DATA",
    } as const;

    const run = useCallback((type: "import" | "demo" | "wipe", action: () => Promise<void>) => {
        setRunning(type);
        setTimeout(
            () =>
                action()
                    .catch((error: Error) => setPopupAlert({ message: error.message, severity: "error" }))
                    .finally(() => setRunning(null)),
            0
        );
    }, []);

    return (
        <SettingsDialogPage title="Data Import and Deletion">
            <Typography variant="body2">
                These actions will <strong>permanently</strong> remove all data stored in TopHat. To enable them, type
                "PERMANENTLY DELETE ALL DATA" in the box:
            </Typography>
            <InputTextField
                color="error"
                size="small"
                placeholder="Warning: Dangerous!"
                onChange={handleTextFieldChange(setText)}
            />
            <SettingsDialogDivider />
            <SettingsDialogContents>
                <EditValueContainer
                    label={
                        <Button
                            {...ButtonProps}
                            // Linking Dropbox may replace the data with the account's, as in the tutorial
                            disabled={ButtonProps.disabled || isLinking}
                            component="label"
                            variant={running === "import" ? "contained" : "outlined"}
                        >
                            {running === "import" ? <RunningIcon /> : "Import JSON"}
                            <input
                                hidden={true}
                                type="file"
                                accept=".json,.zip"
                                onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    event.target.value = ""; // So that choosing the same file again still imports it
                                    if (file) run("import", () => readDataFile(file).then(importData));
                                }}
                            />
                        </Button>
                    }
                >
                    <Typography variant="body2" sx={ItalicsSx}>
                        <strong>Import</strong> - Upload a JSON export of a TopHat state, or a ZIP containing one, to
                        recreate it.
                        {dropbox ? " It replaces the data in Dropbox too, and on every device synced to it." : ""}
                    </Typography>
                </EditValueContainer>
                <EditValueContainer
                    label={
                        <Button
                            {...ButtonProps}
                            onClick={() => run("demo", restartDemo)}
                            variant={running === "demo" ? "contained" : "outlined"}
                        >
                            {running === "demo" ? <RunningIcon /> : "Restart Demo"}
                        </Button>
                    }
                >
                    <Typography variant="body2" sx={ItalicsSx}>
                        <strong>Restart Demo</strong> - Wipe all data stored in TopHat and restart with example data.
                        {unlinksDropbox}
                    </Typography>
                </EditValueContainer>
                <EditValueContainer
                    label={
                        <Button
                            {...ButtonProps}
                            onClick={() => run("wipe", wipeAllData)}
                            variant={running === "wipe" ? "contained" : "outlined"}
                        >
                            {running === "wipe" ? <RunningIcon /> : "Wipe Data"}
                        </Button>
                    }
                >
                    <Typography variant="body2" sx={ItalicsSx}>
                        <strong>Wipe Data</strong> - Wipe all data stored in TopHat and restart with an empty state.
                        {unlinksDropbox}
                    </Typography>
                </EditValueContainer>
            </SettingsDialogContents>
        </SettingsDialogPage>
    );
};

const UNLINKS_DROPBOX = " Dropbox is unlinked first, so the data there, and on other devices, is kept.";
const UNLINKS_DROPBOX_BEHIND = (
    <strong> Dropbox is unlinked first, but the latest changes made here haven't reached it, and will be lost.</strong>
);

const RunningIcon: React.FC = () => (
    <Box sx={{ transform: "scale(0.3)", transformOrigin: "center" }}>
        <CircularProgress size="small" sx={{ color: WHITE }} />
    </Box>
);
