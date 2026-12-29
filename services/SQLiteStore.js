const { promisify } = require('util');

class SQLiteStore {
    constructor(db) {
        this.db = db;
        this.get = promisify(db.get.bind(db));
        this.all = promisify(db.all.bind(db));
        this.queue = Promise.resolve();
    }

    run(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.db.run(sql, params, function (err) {
                if (err) reject(err);
                else resolve({ id: this.lastID, changes: this.changes });
            });
        });
    }

    // Transactional operations own a dedicated connection. Keep different requests
    // out of one another's transactions. BEGIN IMMEDIATE also guards against other processes.
    transaction(write, action) {
        const work = this.queue.then(async () => {
            await this.run(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
            try {
                const result = await action();
                await this.run('COMMIT');
                return result;
            } catch (err) {
                await this.run('ROLLBACK');
                throw err;
            }
        });
        this.queue = work.catch(() => {});
        return work;
    }
}

module.exports = SQLiteStore;
