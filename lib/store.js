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

    get(key, fallback = null) {
        try {
            return JSON.parse(fs.readFileSync(this.file(key), 'utf-8'));
        } catch {
            return fallback;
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
