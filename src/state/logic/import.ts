import { strFromU8, unzipSync } from "fflate";
import { batch } from "react-redux";
import { TopHatDispatch, TopHatStore } from "../../state";
import { AppSlice, JSONImportStatus } from "../../state/app";
import { DataSlice, DataState } from "../../state/data";
import { updateSyncedCurrencies } from "../../state/logic/currencies";
import { CURRENT_GENERATION } from "../data/shared";
import { DataKeys, StubUserID } from "../data/types";
import { isLinkingDropbox } from "./storage/linking";
import { handleMigrationsAndUpdates } from "./storage/migrations";

export const importData = (data: DataState) =>
    batch(() => {
        TopHatDispatch(DataSlice.actions.setFromJSON(data));
        handleMigrationsAndUpdates(data.user.entities[StubUserID]?.generation);
        TopHatDispatch(DataSlice.actions.updateTransactionSummaryStartDates());

        updateSyncedCurrencies(); // Not awaited
    });

/** Read a normal JSON export, or a ZIP containing one (such as an old TopHat Dropbox backup), without importing it. */
export const readDataFile = async (file: File): Promise<DataState> => {
    const name = file.name.toLowerCase();

    if (name.endsWith(".json")) return parseDataJSON(await file.text());

    if (!name.endsWith(".zip")) throw new Error("Choose a TopHat JSON export, or a ZIP containing one.");

    const files = Object.values(
        unzipZipFile(
            new Uint8Array(await file.arrayBuffer()),
            (name) =>
                // macOS adds resource-fork copies of each file under __MACOSX/ when zipping
                /\.json$/i.test(name) && !name.startsWith("__MACOSX/")
        )
    );

    if (files.length === 0)
        throw new Error(
            "This ZIP does not contain a JSON file. TopHat's CSV export cannot be restored as an application backup."
        );
    if (files.length > 1)
        throw new Error("This ZIP contains more than one JSON file, so TopHat can't tell which to use.");

    return parseDataJSON(strFromU8(files[0]));
};

/** Unzip only the entries whose names pass `include`, refusing a file that isn't a ZIP TopHat can read */
export const unzipZipFile = (zip: Uint8Array, include: (name: string) => boolean) => {
    try {
        return unzipSync(zip, { filter: ({ name }) => include(name) });
    } catch {
        throw new Error("This ZIP is damaged, or compressed in a way TopHat can't read.");
    }
};

export const parseDataJSON = (contents: string): DataState => {
    let data;
    try {
        data = JSON.parse(contents);
    } catch {
        throw new Error("This file isn't valid JSON, so it can't be a TopHat export.");
    }

    if (!data?.user?.entities?.[StubUserID]) throw new Error("This JSON file isn't a TopHat export.");

    const generation = data.user.entities[StubUserID].generation;
    if (typeof generation === "number" && generation > CURRENT_GENERATION)
        throw new Error(
            "This export was made by a newer version of TopHat. Reload this page to update TopHat, then try again."
        );

    if (
        !DataKeys.every((key) => data[key] === undefined || isEntityList(data[key])) ||
        // The user is found by id here, but saved from the list of ids, so it must be in both
        !data.user.ids.some((id: unknown) => String(id) === String(StubUserID)) ||
        data.user.entities[StubUserID].id !== StubUserID
    )
        throw new Error("This file is damaged: some of it isn't in the form TopHat exports it in.");

    // A list added since the export was made starts empty, as it does when loading from storage
    return Object.fromEntries(DataKeys.map((key) => [key, data[key] ?? { ids: [], entities: {} }])) as DataState;
};

const isEntityList = (list: unknown) => {
    if (!isObject(list)) return false;
    const { ids, entities } = list;
    return Array.isArray(ids) && isObject(entities) && ids.every((id) => isObject(entities[id]));
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Read a file dropped on or chosen from the tutorial, recording it in the app state for the tutorial to import. */
export const handleJSONFileUpload = async (files: File[]) => {
    // Linking Dropbox may replace the data with the account's, so a file arriving meanwhile is ignored
    if (isLinkingDropbox() || TopHatStore.getState().app.jsonImport.type === "loading") return;

    if (files.length !== 1) {
        setJSONImportStatus({ type: "error", message: "Choose a single TopHat JSON export, or a ZIP containing one." });
        return;
    }

    setJSONImportStatus({ type: "loading" });
    try {
        setJSONImportStatus({ type: "loaded", name: files[0].name, data: await readDataFile(files[0]) });
    } catch (error) {
        setJSONImportStatus({
            type: "error",
            message: error instanceof Error ? error.message : "TopHat could not read this file.",
        });
    }
};

const setJSONImportStatus = (status: JSONImportStatus) => TopHatDispatch(AppSlice.actions.setJSONImportStatus(status));
