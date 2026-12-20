/**
 * The backup earlier versions of TopHat kept in Dropbox: the whole of the data, as an export from the
 * settings page writes it, zipped into `/data.zip`. It may hold the only copy of someone's data, so it
 * is read, and never changed or deleted.
 */

import { strFromU8 } from "fflate";
import { DropboxTarget, ErrorResult } from "personal-storage-wrapper";
import { ListDataState, toListDataState } from "../../../data";
import { parseDataJSON, unzipZipFile } from "../../import";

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
        const json = unzipZipFile(new Uint8Array(file.value.buffer), (name) => name === LEGACY_DROPBOX_FILE)[
            LEGACY_DROPBOX_FILE
        ];
        if (json === undefined) return { type: "missing" };

        // A list added since the backup was written loads as empty, as from the store
        const value = toListDataState(parseDataJSON(strFromU8(json)));
        return { type: "backup", value, savedAt: file.value.timestamp };
    } catch (error) {
        return { type: "unusable", message: (error instanceof Error && error.message) || String(error) };
    }
};
