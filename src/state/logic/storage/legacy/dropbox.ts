/**
 * The backup earlier versions of TopHat kept in Dropbox: the whole of the data, as an export from the
 * settings page writes it, zipped into `/data.zip`. It may hold the only copy of someone's data, so it
 * is read, and never changed or deleted.
 */

import JSZip from "jszip";
import { DropboxTarget, ErrorResult } from "personal-storage-wrapper";
import type { DataState, ListDataState } from "../../../data";
import { DataKeys } from "../../../data/types";
import { parseDataJSON } from "../../import";

export const LEGACY_DROPBOX_PATH = "/data.zip";

/** The only file the old backup ever put in the zip */
const LEGACY_DROPBOX_FILE = "data.json";

export type LegacyDropboxBackup =
    | { type: "missing" }
    | { type: "backup"; value: ListDataState; savedAt: Date }
    | { type: "unreachable"; error: ErrorResult }
    | { type: "unusable"; message: string };

export const readLegacyDropboxBackup = async (target: DropboxTarget): Promise<LegacyDropboxBackup> => {
    const file = await target.withPath(LEGACY_DROPBOX_PATH).read();
    if (file.type === "error") return { type: "unreachable", error: file };
    if (file.value === null) return { type: "missing" };

    try {
        const json = (await JSZip.loadAsync(file.value.buffer)).file(LEGACY_DROPBOX_FILE);
        if (json === null) return { type: "missing" };

        const value = toLists(parseDataJSON(await json.async("string")));
        return { type: "backup", value, savedAt: file.value.timestamp };
    } catch (error) {
        return { type: "unusable", message: (error instanceof Error && error.message) || String(error) };
    }
};

/** A table added since the backup was written is left out, and so loads as empty, as from the store */
const toLists = (data: Partial<DataState>) =>
    Object.fromEntries(
        DataKeys.flatMap((key) => {
            const table = data[key];
            return table ? [[key, table.ids.map((id) => table.entities[id])]] : [];
        })
    ) as unknown as ListDataState;
