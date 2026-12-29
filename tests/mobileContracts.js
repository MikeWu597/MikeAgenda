// Real routers and SQLite migrations. All DB handles use a new temporary file.
// Temporarily substitute the default DB constructor before requiring the API.
const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const axios = require('axios');
const express = require('express');
const sqlite3 = require('sqlite3');
const SQLiteManager = require('../services/SQLiteManager');
const rules = require('../public/js/cycle_rules');
const color = require('../services/agendaColor');

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-mobile-'));
    const filename = path.join(dir, 'test.db');
    const workingDirectory = process.cwd();
    const connections = [];
    let server;
    const dbModule = require.cache[require.resolve('../services/SQLiteManager')];
    const realGet = axios.get;
    try {
        const old = new sqlite3.Database(filename);
        await promisify(old.exec.bind(old))(`
            CREATE TABLE config (config TEXT, value TEXT);
            INSERT INTO config VALUES ('teaching','1'), ('teaching','0'),
                ('image_storage_limit','1'), ('image_storage_limit','52428800');
        `);
        await promisify(old.close.bind(old))();
        dbModule.exports = class TestManager extends SQLiteManager {
            constructor() { super(filename); connections.push(this); }
        };
        const app = express();
        app.use(express.json());
        const api = require('../services/api');
        // farm.js resolves image/voltage paths relative to the process directory.
        process.chdir(dir);
        fs.mkdirSync('farm/images', { recursive: true });
        fs.writeFileSync('farm/latest.txt', '3715\n');
        const fixture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        fs.writeFileSync('farm/images/20261229_000000_000.png', fixture);
        fs.writeFileSync('farm/latest.png', fixture);
        app.use('/farm', require('../services/farm'));
        dbModule.exports = SQLiteManager;
        const manager = connections[0];
        await manager.init();
        const db = manager.store;
        await db.run(`INSERT INTO sessions(session, ip_address, timestamp, user_agent)
            VALUES ('fixture', '127.0.0.1', datetime('now'), 'test')`);

        // Force deterministic, independent origin and destination predictions.
        axios.get = async url => {
            const code = new URL(url).searchParams.get('sta');
            assert(['HUH', 'AUS'].includes(code));
            const rows = times => times.map(m => ({ time: `2026-12-29 08:${m}:00` }));
            return { data: {
                sys_time: '2026-12-29 08:04:00',
                data: { ['TML-' + code]: code === 'HUH'
                    ? { UP: rows(['15', '05', '03']), DOWN: rows(['12']) }
                    : { UP: rows(['10', '20']), DOWN: rows(['07']) } }
            } };
        };
        app.use('/mtr', require('../services/mtr'));
        app.post('/login', (req, res) => res.json({ success: true, session: 'fixture' }));
        app.use('/api', (req, res, next) => {
            if (req.headers.session === 'offline') return res.status(503).json({ success: false });
            if (req.path === '/getTodayCycles' && /^(20280228|20280229)$/.test(req.body.date)) {
                const date = req.body.date;
                return setTimeout(() => res.json({ success: true, cycles: [{ id: 1, name: date }] }),
                    date === '20280228' ? 400 : 10);
            }
            if (req.headers.session === 'expired') return setTimeout(() => res.status(401).json({ success: false }), 250);
            next();
        });
        app.use('/api', api);
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const baseURL = `http://127.0.0.1:${server.address().port}`;
        if (process.argv.includes('--serve')) {
            console.log(baseURL);
            await new Promise(resolve => {
                process.stdin.once('end', resolve);
                process.stdin.once('data', resolve);
                process.stdin.resume();
            });
            process.stdin.pause();
            return;
        }

        const client = axios.create({ baseURL, validateStatus: () => true, proxy: false, timeout: 6000 });
        async function call(method, route, data = {}, expected = 200) {
            const r = await client.request({
                method, url: '/api/' + route, headers: { session: 'fixture' }, data: { session: 'fixture', ...data }
            });
            assert.equal(r.status, expected, `${method} ${route} returned ${r.status} ${JSON.stringify(r.data)}`);
            assert.equal(r.data.success, expected === 200, route);
            return r.data;
        }
        const get = route => call('get', route);
        const post = (route, body, status) => call('post', route, body, status);
        const put = (route, body, status) => call('put', route, body, status);
        const del = route => call('delete', route);
        assert.equal((await get('getTeachingStatus')).teaching, '0');
        assert.equal((await get('getImageStorageLimit')).limit, 52428800);
        await post('setTeachingStatus', { teaching: '1' });
        await post('setTeachingStatus', { teaching: '1' });
        await post('setImageStorageLimit', { limit: 67108864 });
        await post('setImageStorageLimit', { limit: '6mb' }, 400);
        assert.equal((await client.get('/farm/images')).data.total, 8);
        assert.equal(Number((await client.get('/farm/latest.txt')).data), 3715);
        assert.equal((await get('getImageStorageLimit')).limit, 67108864);
        assert.equal((await get('getCourses')).teaching_enabled, true);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM config')).n, 2);

        const red = '#ff0000';
        for (let n = 1; n <= 10; n++) await post('createCategory', { name: String(n), color: red, note: '' });
        await post('createItem', { title: 'A', category: ['10'], plannedTime: '2027-01-23T10:30' });
        const [item] = (await get('getItems')).items;
        assert.equal(item.planned_time, '2027-01-23T10:30');
        await post('deleteCategory', { id: 1 });
        await post('deleteCategory', { id: 10 }, 400);
        await post('markItemAsDone', { id: item.id });
        const [completed] = (await get('getDoneItems')).items;
        assert(Number.isFinite(Date.parse(completed.completed_at)));
        await post('deleteCategory', { id: 10 });
        await post('markItemAsUndone', { id: item.id });
        assert.equal((await get('getItems')).items[0].completed_at, null);
        await post('deleteItem', { id: item.id });
        await post('markItemAsDone', { id: item.id }, 404);

        const cycle = { name: 'X', note: 'keep', cycle: 'weekly', config: '{"day":"1,5"}', next: '2027-01-02' };
        await post('createCycle', cycle);
        const [row] = (await get('getCycles')).cycles;
        assert.equal((await post('getTodayCycles', { date: '20270102' })).cycles.length, 1);
        assert.equal((await post('getTodayCycles', { date: '20270103' })).cycles.length, 0);
        await post('updateCycle', { ...cycle, id: row.id, name: 'Y' });
        const [updated] = (await get('getCycles')).cycles;
        assert.equal(updated.note, 'keep');
        assert.equal(updated.next, cycle.next);
        assert.deepEqual(rules.days('weekly', JSON.parse(updated.cycle).config), [1, 5]);
        await post('updateCycleNextTime', { id: String(row.id), nexttime: '2027-01-01' }, 409);
        await db.run("UPDATE cycle SET next = '2027-01-02T00:00:00.000+08:00' WHERE id = ?", [row.id]);
        assert.equal((await post('getTodayCycles', { date: '20270102' })).cycles.length, 1);
        await post('updateCycleNextTime', { id: row.id, nexttime: '2027-01-02' }, 409);
        await post('delayCycleNextDate', { id: row.id });
        assert.equal((await get('getCycles')).cycles[0].next, '2027-01-03T00:00:00');
        await post('updateCycleNextTime', { id: String(row.id), nexttime: '2027-01-04' });
        await post('deleteCycle', { id: String(row.id) });
        await post('updateCycle', { ...cycle, id: row.id }, 404);
        await post('updateCycleNextTime', { id: String(row.id), nexttime: '2027-01-11' }, 404);
        for (const [kind, from, to] of [
            ['monthly', '2026-01-31', '2026-03-31'], ['monthly_last', '2026-01-01', '2026-03-01']
        ]) assert.equal(+rules.next(kind, { day: 31 }, from), +rules.localDay(to));

        await post('createRenewalCategories', { name: 'R', description: 'notes', color: red });
        const [category] = (await post('getAllRenewalCategories')).data;
        assert.equal(category.note, 'notes');
        const renewal = { name: 'Plan', expiryDate: '2027-01-02', reminderDays: 0, categoryId: String(category.id) };
        for (const bad of [{ categoryId: '0' }, { categoryId: 10000 }, { reminderDays: -1 },
            { reminderDays: '3651' }, { reminderDays: 0.5 }, { expiryDate: '2027-02-29' }]) {
            await post('createRenewals', { ...renewal, ...bad }, 400);
        }
        await post('createRenewals', renewal);
        const [plan] = (await post('getAllRenewals')).data;
        assert.equal(plan.reminder_days, 0);
        await put('updateRenewals/' + plan.id, { ...renewal, reminderDays: '3650' });
        await post('deleteRenewalCategories/' + category.id, {}, 409);
        await del('deleteRenewals/' + plan.id);
        await put('updateRenewals/' + plan.id, renewal, 404);
        await post('deleteRenewalCategories/' + category.id);

        await post('createProject', { name: 'P', description: 'info' });
        const [project] = (await get('getProjects')).projects;
        assert.equal(project.color, '#409eff');
        await db.run('UPDATE project SET color = NULL WHERE id = ?', [project.id]);
        assert.equal((await get('getProjects')).projects[0].color, '#409eff');
        assert.equal((await get('getProject/' + project.id)).project.color, '#409eff');
        assert.equal((await db.get('SELECT color FROM project WHERE id = ?', [project.id])).color, null);
        await put('updateProject/' + project.id, { name: 'P2', color: red });
        assert.equal((await get('getProjects')).projects[0].description, 'info');
        await post('participateInProject', { projectId: project.id });
        await post('participateInProject', { projectId: project.id });
        const records = (await get('getProjectRecords/' + project.id)).records;
        assert.equal(records.length, 2);
        assert(records.every(r => r.timestamp.endsWith('Z')));
        const start = Math.floor(Date.now() / 1000) - 120;
        assert.equal((await get(`getProjects?start=${start}&end=${start + 240}`)).projects[0].participation_count, 2);
        await db.run("INSERT INTO project_record (project_id, timestamp) VALUES (?, '2026-12-29 23:50:00')", [project.id]);
        const legacy = (await get('getProjectRecords/' + project.id)).records;
        assert(legacy.some(r => Date.parse(r.timestamp) === +new Date(2026, 11, 29, 23, 50)));
        await del('deleteProject/' + project.id);
        await post('participateInProject', { projectId: project.id }, 404);

        await post('createChecklist', { name: 'L', orderIndex: 4 });
        const [list] = (await get('getChecklists')).checklists;
        const child = { name: 'A', checklistId: list.id, orderIndex: 12 };
        const { id } = await post('createChecklistItem', child);
        await post('updateChecklistItemStatus', { id, checked: true });
        await put('updateChecklist/' + list.id, { name: 'Named' });
        await put('updateChecklistItem/' + id, { name: 'Keep flags' });
        await post('updateChecklistItemStatus', { id }, 400);
        await put('updateChecklistItem/' + id, { name: 'Invalid', orderIndex: 'abc' }, 400);
        const renamedList = (await get('getChecklists')).checklists[0];
        assert.equal(renamedList.name, 'Named');
        assert.equal(renamedList.order_index, 4);
        const original = renamedList.items;
        assert.equal(original[0].name, 'Keep flags');
        assert.equal(original[0].order_index, 12);
        assert.equal(original[0].checked, 1);
        const changed = { original, items: [{ ...original[0], name: 'B' }, { name: 'C' }] };
        assert.equal((await put('saveChecklistItems/' + list.id, changed)).checklist.items[0].id, id);
        await put('saveChecklistItems/' + list.id, changed, 409);
        await del('deleteChecklist/' + list.id);
        await post('createChecklistItem', child, 404);
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM checklist_item')).n, 0);

        const aust = (await client.get('/mtr/next-train-to-aus')).data.data;
        assert.equal(aust.departHungHom, '2026-12-29 08:05:00');
        assert.equal(aust.actualArrivalAtAustin, '2026-12-29 08:10:00');
        assert.equal(aust.timeUntilDeparture, 60);
        assert.equal((await client.get('/mtr/next-train-to-hh')).data.data.timeUntilDeparture, 180);
        for (const valid of [red, '#1234', '#0011ff99', 'rgb(0 10 20 / 20%)', 'rgba(1,2,3,.1)', 'hsl(210deg 75% 50%)', 'red']) {
            assert.equal(color(valid), valid);
        }
        for (const bad of [null, '#116FFFFFFC7FFFFFFDA', '#123xyz', 'rgb(0,,1,0)']) assert.equal(color(bad), '#409eff');
        console.log('Mobile API checks passed: settings, items, cycles, renewals, projects, checklists, MTR and colors.');
    } finally {
        dbModule.exports = SQLiteManager;
        axios.get = realGet;
        if (server) await promisify(server.close.bind(server))();
        for (const manager of connections) if (manager.db) await promisify(manager.db.close.bind(manager.db))();
        process.chdir(workingDirectory);
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
