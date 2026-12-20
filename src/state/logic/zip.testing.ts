import { deflateRawSync } from "node:zlib";

/** A ZIP of `files`, deflated and laid out as JSZip wrote earlier versions' backups, without the app's ZIP library */
export const writeZip = (files: Record<string, string>): Uint8Array => {
    const entries: Uint8Array[] = [];
    const directory: Uint8Array[] = [];
    let offset = 0;

    Object.entries(files).forEach(([name, contents]) => {
        const path = new TextEncoder().encode(name);
        const data = new TextEncoder().encode(contents);
        const deflated = new Uint8Array(deflateRawSync(data));

        // The fields the local header and the central directory share, from "version needed" to the extra field's length
        const shared = littleEndian([
            [2, 10], // Version needed: 1.0, as JSZip wrote it
            [2, 0], // Flags
            [2, 8], // Method: DEFLATE
            [2, 0], // Time: midnight
            [2, 0x21], // Date: 1980-01-01
            [4, crc32(data)],
            [4, deflated.length],
            [4, data.length],
            [2, path.length],
            [2, 0], // Extra field's length
        ]);

        const local = concat([littleEndian([[4, 0x04034b50]]), shared, path, deflated]);
        const madeBy = littleEndian([[2, 20]]);
        const noCommentDiskOrAttributes = new Uint8Array(10);
        const localOffset = littleEndian([[4, offset]]);
        directory.push(
            concat([littleEndian([[4, 0x02014b50]]), madeBy, shared, noCommentDiskOrAttributes, localOffset, path])
        );

        entries.push(local);
        offset += local.length;
    });

    const end = littleEndian([
        [4, 0x06054b50],
        [2, 0], // This disk
        [2, 0], // The disk the directory starts on
        [2, directory.length],
        [2, directory.length],
        [4, concat(directory).length],
        [4, offset],
        [2, 0], // Comment's length
    ]);

    return concat([...entries, ...directory, end]);
};

const littleEndian = (fields: [bytes: 2 | 4, value: number][]) => {
    const view = new DataView(new ArrayBuffer(fields.reduce((total, [bytes]) => total + bytes, 0)));
    fields.reduce((at, [bytes, value]) => {
        if (bytes === 2) view.setUint16(at, value, true);
        else view.setUint32(at, value, true);
        return at + bytes;
    }, 0);
    return new Uint8Array(view.buffer);
};

const concat = (parts: Uint8Array[]) => {
    const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    parts.reduce((at, part) => (result.set(part, at), at + part.length), 0);
    return result;
};

const crc32 = (bytes: Uint8Array) => {
    let crc = ~0;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return ~crc >>> 0;
};
