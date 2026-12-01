/**
 * Minimal ZIP writer/reader (no compression, UTF-8 names).
 *
 * Why hand-rolled: the project must run with zero dependencies and must not shell
 * out to `Compress-Archive`. A "stored" ZIP is ~100 lines and its output is
 * verifiable by any standard tool, which matters because the review packer has to
 * re-open what it just wrote and prove what is inside.
 */
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();
export function crc32(data) {
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i += 1) {
        const index = (crc ^ data[i]) & 0xff;
        crc = (CRC_TABLE[index] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function dosStamp(at) {
    const year = Math.max(1980, at.getFullYear());
    const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
    const date = ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
    return { time, date };
}
export function createZip(entries, at = new Date()) {
    if (entries.length === 0)
        throw new Error('refusing to create an empty zip');
    const { time, date } = dosStamp(at);
    const local = [];
    const central = [];
    let offset = 0;
    for (const entry of entries) {
        if (entry.name.includes('\\'))
            throw new Error(`zip entry name must use "/": ${entry.name}`);
        const name = Buffer.from(entry.name, 'utf8');
        const size = entry.data.length;
        const crc = crc32(entry.data);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(0x0800, 6); // UTF-8 name
        header.writeUInt16LE(0, 8); // stored
        header.writeUInt16LE(time, 10);
        header.writeUInt16LE(date, 12);
        header.writeUInt32LE(crc, 14);
        header.writeUInt32LE(size, 18);
        header.writeUInt32LE(size, 22);
        header.writeUInt16LE(name.length, 26);
        header.writeUInt16LE(0, 28);
        local.push(header, name, Buffer.from(entry.data));
        const directory = Buffer.alloc(46);
        directory.writeUInt32LE(0x02014b50, 0);
        directory.writeUInt16LE(20, 4);
        directory.writeUInt16LE(20, 6);
        directory.writeUInt16LE(0x0800, 8);
        directory.writeUInt16LE(0, 10);
        directory.writeUInt16LE(time, 12);
        directory.writeUInt16LE(date, 14);
        directory.writeUInt32LE(crc, 16);
        directory.writeUInt32LE(size, 20);
        directory.writeUInt32LE(size, 24);
        directory.writeUInt16LE(name.length, 28);
        directory.writeUInt16LE(0, 30);
        directory.writeUInt16LE(0, 32);
        directory.writeUInt16LE(0, 34);
        directory.writeUInt16LE(0, 36);
        directory.writeUInt32LE(0, 38);
        directory.writeUInt32LE(offset, 42);
        central.push(directory, name);
        offset += header.length + name.length + size;
    }
    const centralBuffer = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuffer.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...local, centralBuffer, end]);
}
/** Re-open an archive and list its entry names — the packer's post-write check. */
export function listZipEntries(zip) {
    const endOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (endOffset < 0)
        throw new Error('not a zip archive: end-of-central-directory not found');
    const count = zip.readUInt16LE(endOffset + 10);
    let cursor = zip.readUInt32LE(endOffset + 16);
    const names = [];
    for (let i = 0; i < count; i += 1) {
        if (zip.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error(`corrupt central directory at entry ${i}`);
        }
        const nameLength = zip.readUInt16LE(cursor + 28);
        const extraLength = zip.readUInt16LE(cursor + 30);
        const commentLength = zip.readUInt16LE(cursor + 32);
        names.push(zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8'));
        cursor += 46 + nameLength + extraLength + commentLength;
    }
    return names;
}
