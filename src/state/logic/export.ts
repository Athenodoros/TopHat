import { uniq } from "lodash";
import Papa from "papaparse";
import { DataKeys, DataState, User } from "../data/types";

/** The CSV export: a file for each list but the history, with a row for each item */
export const getCSVExportFiles = (data: DataState): Record<string, string> =>
    Object.fromEntries(
        DataKeys.filter((key) => key !== "patches").map((key) => {
            const items: object[] = data[key].ids.map((id) => data[key].entities[id]!);
            return [`${key}.csv`, toCSV(key === "user" ? (items as User[]).map(withoutDropboxToken) : items)];
        })
    );

// An earlier version kept its Dropbox refresh token here, which doesn't belong in a spreadsheet
const withoutDropboxToken = ({ dropbox, ...user }: User) => user;

const toCSV = (items: object[]) => {
    const rows = items.map((item) =>
        Object.fromEntries(Object.entries(item).map(([field, value]) => [field, toCell(value)]))
    );

    // Papa takes the columns from the first row alone, which would drop a field only later rows have
    const columns = uniq(rows.flatMap(Object.keys));
    return rows.length ? Papa.unparse(rows, { columns }) : "";
};

const toCell = (value: unknown) => (typeof value === "object" && value !== null ? JSON.stringify(value) : value);
