/** A small JSON file per key in the data directory: the mail cursor, the calendar snapshot. */

import fs from 'node:fs';
import path from 'node:path';

export class FileStore {
    constructor(dir) {
        this.dir = dir;
    }

    file(key) {
        return path.join(this.dir, `${key}.json`);
    }

    /**
     * The fallback is for a key that was never stored. A file that is there and cannot be read is
     * not that: a feed starting from "nothing stored" skips mail or announces every event again.
     */
    get(key, fallback = null) {
        let text;
        try {
            text = fs.readFileSync(this.file(key), 'utf-8');
        } catch (err) {
            if (err.code === 'ENOENT') return fallback;
            throw new Error(`cannot read ${this.file(key)}: ${err.message}`);
        }
        try {
            return JSON.parse(text);
        } catch (err) {
            throw new Error(`${this.file(key)} is not JSON (${err.message})`);
        }
    }

    set(key, value) {
        fs.mkdirSync(this.dir, {recursive: true});
        const tmp = `${this.file(key)}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(value));
        fs.renameSync(tmp, this.file(key));
    }
}

/** For tests. */
export class MemoryStore {
    constructor(initial = {}) {
        this.data = {...initial};
    }
    get(key, fallback = null) {
        return key in this.data ? structuredClone(this.data[key]) : fallback;
    }
    set(key, value) {
        this.data[key] = structuredClone(value);
    }
}
