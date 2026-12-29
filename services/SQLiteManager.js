const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { CourseStore } = require('./CourseStore');
const SQLiteStore = require('./SQLiteStore');
const agendaColor = require('./agendaColor');

// Existing records were written in server-local time without an offset. Resolve those
// on the server; all newly recorded instants are explicitly UTC.
const projectInstant = `CASE WHEN timestamp LIKE '%Z' OR substr(timestamp,12) GLOB '*[+-]??:??'
    THEN julianday(timestamp) ELSE julianday(timestamp, 'utc') END`;

class SQLiteManager {

    constructor(dbPath = path.join(__dirname, '..', 'database.db')) {
        this.dbPath = dbPath;
        this.db = null;
        this.ready = null;
    }

    init() {
        // Many handlers call init concurrently. Migrate once before exposing this connection.
        if (!this.ready) this.ready = this.open();
        return this.ready;
    }

    async open() {
        this.db = await new Promise((resolve, reject) => {
            const db = new sqlite3.Database(this.dbPath, err => err ? reject(err) : resolve(db));
        });
        this.db.configure('busyTimeout', 5000);
        this.store = new SQLiteStore(this.db);
        await this.store.run('PRAGMA foreign_keys = ON');
        await this.createTables();
        this.courses = new CourseStore(this.db);
        await this.courses.migrate();
        await this.initializeConfig();
    }

    async createTables() {
        // 创建 sessions 表
        const createSessionsTableQuery = `
            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session TEXT NOT NULL,
                ip_address TEXT NOT NULL,
                timestamp DATETIME NOT NULL,
                user_agent TEXT NOT NULL,
                logged_out BOOLEAN DEFAULT 0
            );
        `;

        // 创建 items 表
        const createItemsTableQuery = `
            CREATE TABLE IF NOT EXISTS items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                description TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                deadline DATETIME,
                metadata TEXT,
                archived BOOLEAN DEFAULT 0,
                done BOOLEAN DEFAULT 0,
                planned_time DATETIME DEFAULT CURRENT_TIMESTAMP,
                category TEXT
            );
        `;

        // 创建 category 表
        const createCategoryTableQuery = `
            CREATE TABLE IF NOT EXISTS category (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                note TEXT NOT NULL,
                metadata TEXT
            );
        `;

        // 新增：创建 cycle 表
        const createCycleTableQuery = `
            CREATE TABLE IF NOT EXISTS cycle (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                note TEXT,
                archived BOOLEAN DEFAULT 0,
                done BOOLEAN DEFAULT 0,
                cycle TEXT NOT NULL,
                next DATETIME
            );
        `;

        // 修改：为课程表添加 day 列
        const createCourseTableQuery = `
            CREATE TABLE IF NOT EXISTS courses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                course_code TEXT NOT NULL,
                course_color TEXT NOT NULL,
                course_name TEXT NOT NULL,
                venue TEXT NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                instructor_name TEXT NOT NULL,
                is_active BOOLEAN DEFAULT 1,
                day INTEGER NOT NULL DEFAULT 0
            );
        `;

        // 创建 renewal_category 表
        const createRenewalCategoryTableQuery = `
            CREATE TABLE IF NOT EXISTS renewal_category (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                note TEXT
            );
        `;

        // 创建 renewal 表
        const createRenewalTableQuery = `
            CREATE TABLE IF NOT EXISTS renewal (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT,
                category_id INTEGER NOT NULL,
                expiry_date DATETIME NOT NULL,
                reminder_days INTEGER NOT NULL,
                FOREIGN KEY (category_id) REFERENCES renewal_category (id)
            );
        `;

        // 新增：创建 project 表
        const createProjectTableQuery = `
            CREATE TABLE IF NOT EXISTS project (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT,
                color TEXT,
                deleted BOOLEAN DEFAULT 0
            );
        `;

        // 新增：创建 project_record 表
        const createProjectRecordTableQuery = `
            CREATE TABLE IF NOT EXISTS project_record (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id INTEGER NOT NULL,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (project_id) REFERENCES project (id)
            );
        `;

        // 创建 config 表
        const createConfigTableQuery = `
            CREATE TABLE IF NOT EXISTS config (
                config TEXT NOT NULL,
                value TEXT NOT NULL
            );
        `;

        // 新增：创建 checklist 表
        const createChecklistTableQuery = `
            CREATE TABLE IF NOT EXISTS checklist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                order_index INTEGER NOT NULL DEFAULT 0
            );
        `;

        // 新增：创建 checklist_item 表
        const createChecklistItemTableQuery = `
            CREATE TABLE IF NOT EXISTS checklist_item (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                checklist_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                order_index INTEGER NOT NULL DEFAULT 0,
                checked BOOLEAN DEFAULT 0,
                FOREIGN KEY (checklist_id) REFERENCES checklist (id) ON DELETE CASCADE
            );
        `;

        for (const sql of [
            createSessionsTableQuery, createItemsTableQuery, createCategoryTableQuery,
            createCycleTableQuery, createCourseTableQuery, createRenewalCategoryTableQuery,
            createRenewalTableQuery, createProjectTableQuery, createProjectRecordTableQuery,
            createConfigTableQuery, createChecklistTableQuery, createChecklistItemTableQuery
        ]) await this.store.run(sql);
    }

    async initializeConfig() {
        const db = this.store;
        await db.transaction(true, async () => {
            const columns = await db.all('PRAGMA table_info(items)');
            if (!columns.some(c => c.name === 'completed_at')) {
                await db.run('ALTER TABLE items ADD COLUMN completed_at TEXT');
            }
            // Earlier versions appended a row after every update. Keep the latest value.
            await db.run(`DELETE FROM config WHERE config IN ('teaching','image_storage_limit')
                AND rowid NOT IN (SELECT MAX(rowid) FROM config GROUP BY config)`);
            await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS agenda_settings
                ON config(config) WHERE config IN ('teaching','image_storage_limit')`);
            await db.run(`INSERT OR IGNORE INTO config (config,value)
                VALUES ('teaching','1'), ('image_storage_limit',?)`, [String(50 * 1024 * 1024)]);
        });
    }

    async setConfig(key, value) {
        await this.store.run(`INSERT INTO config (config,value) VALUES (?,?)
            ON CONFLICT(config) WHERE config IN ('teaching','image_storage_limit')
            DO UPDATE SET value = excluded.value`, [key, String(value)]);
    }

    // 获取图片存储限制（字节），若未设置返回默认值（50MB）
    async getImageStorageLimit() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }

            const query = `SELECT value FROM config WHERE config = 'image_storage_limit'`;
            this.db.get(query, [], (err, row) => {
                if (err) return reject(err);
                if (!row) return resolve(50 * 1024 * 1024);
                const v = parseInt(row.value, 10);
                if (!Number.isFinite(v) || v <= 0) return resolve(50 * 1024 * 1024);
                resolve(v);
            });
        });
    }

    // 设置图片存储限制（以字节字符串形式存储）
    async setImageStorageLimit(limitValue) {
        return this.setConfig('image_storage_limit', limitValue);
    }

    async validateSession(session) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.get('SELECT * FROM sessions WHERE session = ? AND logged_out = 0', [session], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row ? true : false);
                }
            });
        });
    }

    close() {
        if (this.db) {
            this.db.close((err) => {
                if (err) {
                    console.error('Error closing database:', err.message);
                } else {
                    console.log('Database connection closed.');
                }
            });
        }
    }

    // 新增：创建分类
    async createCategory(name, color, note, metadata) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                INSERT INTO category (name, color, note, metadata)
                VALUES (?, ?, ?, ?)
            `;
            this.db.run(query, [name, agendaColor(color), note, metadata], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.lastID);
                }
            });
        });
    }

    // 新增：编辑分类
    async updateCategory(id, name, color, note, metadata) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                UPDATE category
                SET name = ?, color = ?, note = ?, metadata = ?
                WHERE id = ?
            `;
            this.db.run(query, [name, agendaColor(color), note, metadata, id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：删除分类
    async deleteCategory(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                DELETE FROM category
                WHERE id = ?
            `;
            this.db.run(query, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：根据分类名称获取分类 ID
    async getCategoryByName(name) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                SELECT * FROM category WHERE name = ?
            `;
            this.db.get(query, [name], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    // 新增：根据分类 ID 获取分类信息
    async getCategoryById(id) {
        // 确保数据库已初始化
        if (!this.db) {
            await this.init();
        }
        // 将 id 转换为整数
        const categoryId = parseInt(id, 10);
        if (isNaN(categoryId)) {
            throw new Error('Invalid category ID');
        }
        return new Promise((resolve, reject) => {
            const query = `
                SELECT * FROM category WHERE id = ?
            `;
            this.db.get(query, [categoryId], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    // 新增：获取所有分类
    async getCategories() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM category', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // 新增：获取所有循环
    async getCycles() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM cycle WHERE archived = 0 AND done = 0', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // 获取事项列表
    async getItems() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM items WHERE done = 0 AND archived = 0', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // 新增：获取已完成的事项列表
    async getDoneItems() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM items WHERE done = 1 AND archived = 0', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // 新增：将事项标记为未完成
    async markItemAsUndone(itemId) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }

            const query = `
                UPDATE items
                SET done = 0, completed_at = NULL
                WHERE id = ? AND archived = 0
            `;

            this.db.run(query, [itemId], function(err) {
                if (err) {
                    console.error('Error marking item as undone:', err.message);
                    reject({ success: false, message: '恢复失败' });
                } else {
                    resolve(this.changes ? { success: true, message: '事项已恢复为未完成' } : { success: false, message: '事项不存在' });
                }
            });
        });
    }

    // 新增：推迟循环的下次执行日期
    async delayCycleNextDate(cycleId) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }

            const query = `
                UPDATE cycle
                SET next = strftime('%Y-%m-%dT00:00:00', substr(next,1,10), '+1 day')
                WHERE id = ? AND archived = 0 AND done = 0 AND date(substr(next,1,10), '+1 day') IS NOT NULL
            `;

            this.db.run(query, [cycleId], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes ? { success: true, message: '循环的下次执行日期已推迟一天' }
                        : { success: false, message: '循环未找到' });
                }
            });
        });
    }

    // 新增：创建 renewal_category
    async createRenewalCategory(name, color, note) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                INSERT INTO renewal_category (name, color, note)
                VALUES (?, ?, ?)
            `;
            this.db.run(query, [name, agendaColor(color), note], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.lastID);
                }
            });
        });
    }

    // 新增：更新 renewal_category
    async updateRenewalCategory(id, name, color, note) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                UPDATE renewal_category
                SET name = ?, color = ?, note = COALESCE(?, note)
                WHERE id = ?
            `;
            this.db.run(query, [name, agendaColor(color), note, id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：删除 renewal_category
    async deleteRenewalCategory(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                DELETE FROM renewal_category
                WHERE id = ? AND NOT EXISTS (SELECT 1 FROM renewal WHERE category_id = renewal_category.id)
            `;
            this.db.run(query, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：获取所有 renewal_category
    async getRenewalCategories() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM renewal_category', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }
    
    // 新增：获取 renewal_category by ID
    async getRenewalCategoryById(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.get('SELECT * FROM renewal_category WHERE id = ?', [id], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    // 新增：创建项目
    async createProject(name, description, color) {
        const result = await this.store.run(
            'INSERT INTO project (name, description, color) VALUES (?, ?, ?)',
            [name, description, agendaColor(color)]);
        return result.id;
    }

    async updateProject(id, name, description, color) {
        const result = await this.store.run(`UPDATE project
            SET name = ?, description = COALESCE(?,description), color = COALESCE(NULLIF(?,''),color,'#409eff')
            WHERE id = ? AND deleted = 0`, [name, description, color ? agendaColor(color) : null, id]);
        return result.changes > 0;
    }

    async deleteProject(id) {
        const result = await this.store.run('UPDATE project SET deleted = 1 WHERE id = ? AND deleted = 0', [id]);
        return result.changes > 0;
    }

    async getProjects(start, end) {
        // One query for the selected device-local day. Days can have 23 or 25 hours.
        const rows = start == null ? await this.store.all('SELECT * FROM project WHERE deleted = 0')
            : await this.store.all(`SELECT p.*, COALESCE(r.n, 0) AS participation_count
                FROM project p LEFT JOIN (
                    SELECT project_id, COUNT(*) AS n FROM project_record
                    WHERE ${projectInstant} >= julianday(?, 'unixepoch')
                        AND ${projectInstant} < julianday(?, 'unixepoch')
                    GROUP BY project_id
                ) r ON r.project_id = p.id WHERE p.deleted = 0`, [start, end]);
        return rows.map(row => ({ ...row, color: agendaColor(row.color) }));
    }

    async getProjectById(id) {
        const row = await this.store.get('SELECT * FROM project WHERE id = ? AND deleted = 0', [id]);
        return row && { ...row, color: agendaColor(row.color) };
    }

    // 新增：参与项目（创建项目记录）
    async participateInProject(projectId) {
        const result = await this.store.run(`INSERT INTO project_record (project_id, timestamp)
            SELECT id, ? FROM project WHERE id = ? AND deleted = 0`, [new Date().toISOString(), projectId]);
        if (!result.changes) throw new Error('Project not found or deleted');
        return result.id;
    }

    async getProjectRecords(projectId) {
        return this.store.all(`SELECT id, project_id,
            COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${projectInstant}),timestamp) AS timestamp
            FROM project_record WHERE project_id = ? ORDER BY ${projectInstant} DESC, id DESC`, [projectId]);
    }

    async getAllRenewals() {
        return this.store.all('SELECT * FROM renewal');
    }

    async getRenewalsByCategory(categoryId) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                SELECT * FROM renewal WHERE category_id = ?
            `;
            this.db.all(query, [categoryId], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }
    
    // 新增：创建 renewal
    async createRenewal(name, description, categoryId, expiryDate, reminderDays) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                INSERT INTO renewal (name, description, category_id, expiry_date, reminder_days)
                VALUES (?, ?, ?, ?, ?)
            `;
            this.db.run(query, [name, description, categoryId, expiryDate, reminderDays], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.lastID);
                }
            });
        });
    }

    // 新增：更新 renewal
    async updateRenewal(id, name, description, categoryId, expiryDate, reminderDays) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                UPDATE renewal
                SET name = ?, description = ?, category_id = ?, expiry_date = ?, reminder_days = ?
                WHERE id = ?
            `;
            this.db.run(query, [name, description, categoryId, expiryDate, reminderDays, id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：删除 renewal
    async deleteRenewal(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            const query = `
                DELETE FROM renewal
                WHERE id = ?
            `;
            this.db.run(query, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：获取所有 renewal
    async getRenewals() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            this.db.all('SELECT * FROM renewal', [], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // 新增：获取教学状态
    async getTeachingStatus() {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `SELECT value FROM config WHERE config = 'teaching'`;
            this.db.get(query, [], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    // 如果没有设置teaching配置，默认返回'0'
                    resolve(row ? row.value : '0');
                }
            });
        });
    }

    // 新增：设置教学状态
    async setTeachingStatus(teachingValue) {
        return this.setConfig('teaching', teachingValue);
    }

    async createChecklist(name, orderIndex) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `INSERT INTO checklist (name, order_index) VALUES (?, ?)`;
            this.db.run(query, [name, orderIndex], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.lastID);
                }
            });
        });
    }

    // 新增：获取所有检查表
    async getChecklists(id = null) {
        // A single SELECT provides a consistent header and items snapshot.
        const rows = await this.store.all(`SELECT c.*, i.id AS item_id, i.name AS item_name,
            i.order_index AS item_order, i.checked FROM checklist c
            LEFT JOIN checklist_item i ON i.checklist_id = c.id
            WHERE (? IS NULL OR c.id = ?)
            ORDER BY c.order_index, c.id, i.order_index, i.id`, [id, id]);
        const lists = new Map();
        for (const row of rows) {
            if (!lists.has(row.id)) {
                lists.set(row.id, { id: row.id, name: row.name, order_index: row.order_index, items: [] });
            }
            if (row.item_id != null) lists.get(row.id).items.push({
                id: row.item_id, checklist_id: row.id, name: row.item_name,
                order_index: row.item_order, checked: row.checked
            });
        }
        return Array.from(lists.values());
    }

    async getChecklistDetails(id) {
        return (await this.getChecklists(id))[0] || null;
    }

    // 新增：更新检查表
    async updateChecklist(id, name, orderIndex) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `UPDATE checklist SET name = ?, order_index = COALESCE(?, order_index) WHERE id = ?`;
            this.db.run(query, [name, orderIndex ?? null, id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：删除检查表
    async deleteChecklist(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `DELETE FROM checklist WHERE id = ?`;
            this.db.run(query, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：创建检查项
    async createChecklistItem(checklistId, name, orderIndex) {
        const result = await this.store.run(`INSERT INTO checklist_item (checklist_id, name, order_index)
            SELECT id, ?, ? FROM checklist WHERE id = ?`, [name, orderIndex, checklistId]);
        return result.changes ? result.id : null;
    }

    // 新增：更新检查项
    async updateChecklistItem(id, name, orderIndex, checked) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `UPDATE checklist_item SET name = ?, order_index = COALESCE(?, order_index),
                checked = COALESCE(?, checked) WHERE id = ?`;
            this.db.run(query, [name, orderIndex ?? null, checked == null ? null : Number(checked), id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：删除检查项
    async deleteChecklistItem(id) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `DELETE FROM checklist_item WHERE id = ?`;
            this.db.run(query, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

    // 新增：更新检查项状态
    async updateChecklistItemStatus(id, checked) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error('Database not initialized'));
            }
            
            const query = `UPDATE checklist_item SET checked = ? WHERE id = ?`;
            this.db.run(query, [checked ? 1 : 0, id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve(this.changes > 0);
                }
            });
        });
    }

}

module.exports = SQLiteManager;