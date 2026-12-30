// Uses the real Express routes and a disposable pre-migration database.
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const os = require('os');
const { promisify } = require('util');
const express = require('express');
const sqlite3 = require('sqlite3');
const axios = require('axios');
const SQLiteManager = require('../services/SQLiteManager');
const courseRoutes = require('../services/courseRoutes');
const { CourseStore } = require('../services/CourseStore');

async function checkExistingSemester() {
    const db = new sqlite3.Database(':memory:');
    const store = new CourseStore(db);
    try {
        await store.run('CREATE TABLE semesters (id INTEGER PRIMARY KEY, name TEXT, start_date TEXT, end_date TEXT, revision INTEGER)');
        await store.run("INSERT INTO semesters VALUES (1, '春季', '2027-01-04', '2027-01-10', 7)");
        await store.run('CREATE TABLE courses (id INTEGER PRIMARY KEY, day INTEGER, start_time TEXT, semester_id INTEGER, teaching_weeks TEXT)');
        await store.run("INSERT INTO courses VALUES (1, 1, '09:00', 1, '[1]')");
        await store.migrate();
        const { semester, courses } = await store.snapshot();
        assert.equal(semester.revision, 7);
        assert.deepEqual(semester.reading_weeks, []);
        assert.equal(semester.reading_weeks_counted, true);
        assert.equal(semester.numbered_week_count, 1);
        assert.deepEqual(courses[0].teaching_weeks, [1]);
        const updated = await store.transaction(true, () => store.setSemester({ ...semester, reading_weeks: [1] }));
        await store.migrate();
        assert.deepEqual(await store.snapshot(), updated);
        assert.deepEqual(updated.courses, courses);
        assert.deepEqual(updated.semester.reading_weeks, [1]);
    } finally {
        await promisify(db.close.bind(db))();
    }
}

async function check() {
    await checkExistingSemester();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-week-'));
    const filename = path.join(folder, 'legacy.db');
    let manager;
    let server;
    try {
        const db = new sqlite3.Database(filename);
        await promisify(db.exec.bind(db))(`
            CREATE TABLE courses (id INTEGER PRIMARY KEY AUTOINCREMENT, course_code TEXT NOT NULL,
                course_name TEXT NOT NULL, course_color TEXT NOT NULL, venue TEXT NOT NULL,
                start_time TEXT NOT NULL, end_time TEXT NOT NULL, instructor_name TEXT NOT NULL,
                is_active BOOLEAN DEFAULT 1, day INTEGER NOT NULL DEFAULT 0);
            INSERT INTO courses VALUES(1, 'CS101', '数据结构', '#3355cc', 'B3', '08:00', '09:00', '王老师', 1, 1);
        `);
        await promisify(db.close.bind(db))();

        manager = new SQLiteManager(filename);
        await Promise.all([manager.init(), manager.init(), manager.init()]);
        await manager.courses.run(`INSERT INTO sessions (session,ip_address,timestamp,user_agent)
            VALUES ('test-token','localhost',datetime('now'),'test')`);

        const app = express();
        app.use(express.json(), courseRoutes(manager));
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const client = axios.create({ baseURL: `http://127.0.0.1:${server.address().port}`,
            validateStatus: () => true, proxy: false });
        const get = async route => (await client.get(route, { headers: { session: 'test-token' } })).data;
        const post = async (route, data, status = 200) => {
            const r = await client.post(route, { session: 'test-token', ...data });
            assert.equal(r.status, status, JSON.stringify(r.data));
            assert.equal(r.data.success, status === 200);
            return r.data;
        };
        const save = (data, status) => post('/addOrUpdateCourse', data, status);
        const term = (data, status) => post('/setSemester', data, status);

        assert.equal((await client.get('/getSemester')).status, 401);
        await term({ session: 'invalid' }, 401);
        assert.equal((await get('/getSemester')).semester, null);
        assert.equal((await get('/getCourses')).supports_reading_week_numbering, true);
        const old = (await get('/getCourses')).courses[0];
        assert.equal(old.course_revision, 1);
        assert.equal((await get('/getCourses')).teaching_enabled, true);
        await manager.setTeachingStatus('0');
        assert.equal((await get('/getCourses')).teaching_enabled, false);
        await manager.setTeachingStatus('1');
        assert.equal(old.teaching_weeks, null);
        assert.equal(old.instructor_name, '王老师');
        assert.equal(old.semester_id, null);
        await save({ ...old, teaching_weeks: [1] }, 400);
        const autumn = { name: '秋季', start_date: '2026-09-07', end_date: '2027-01-17' };
        await term({ ...autumn, start_date: '2026-09-08' }, 400);
        await term({ ...autumn, end_date: '2026-09-06' }, 400);
        await term({ ...autumn, end_date: '2027-02-30' }, 400);
        for (const reading_weeks of [null, [0], [20], ['3'], [2.4], '1,3']) {
            await term({ ...autumn, reading_weeks }, 400);
        }
        for (const reading_weeks_counted of [null, 0, 1, 'false', [], {}]) {
            await term({ ...autumn, reading_weeks_counted }, 400);
        }
        const initial = await term({ ...autumn, reading_weeks: [12, 3, 3] });
        assert.equal(initial.supports_reading_week_numbering, true);
        assert.deepEqual(initial.semester.reading_weeks, [3, 12]);
        assert.equal(initial.semester.week_count, 19);
        assert.equal(initial.semester.reading_weeks_counted, true);
        assert.equal(initial.semester.numbered_week_count, 19);
        assert.equal(initial.courses[0].semester_id, 1);
        assert.equal(initial.courses[0].teaching_weeks, null);
        assert.deepEqual((await get('/getSemester')).semester, initial.semester);

        const course = { ...old, semester_id: 1, semester_revision: 1 };
        for (const weeks of [[0], [20], [-2], ['1'], [1.5], [], '1,3', [null]]) {
            await save({ ...course, teaching_weeks: weeks }, 400);
        }
        await save({ ...course, day: 7 }, 400);
        await save({ ...course, start_time: '12:00' }, 400);
        await save({ ...course, semester_id: 2 }, 409);
        await save({ ...course, semester_revision: 0 }, 409);
        const edited = await save({ ...course, teaching_weeks: [19, 1, 3, 1] });
        assert.deepEqual(edited.courses[0].teaching_weeks, [1, 3, 19]);
        const legacy = { ...old, venue: 'LT1' };
        assert.equal(edited.courses[0].course_revision, 2);
        assert.equal((await save({ ...course, venue: 'stale' }, 409)).code, 'COURSE_CHANGED');
        assert.equal((await post('/deleteCourse', { id: course.id, course_revision: 1 }, 409)).code, 'COURSE_CHANGED');
        delete legacy.course_revision;
        delete legacy.teaching_weeks;
        delete legacy.semester_id;
        const kept = await save(legacy);
        assert.deepEqual(kept.courses[0].teaching_weeks, [1, 3, 19]);

        const lab = { ...course, id: '', course_name: '实验', teaching_weeks: [2, 4] };
        await save({ ...lab, teaching_weeks: [3] }, 400);
        const disabled = await save({ ...lab, teaching_weeks: [3], is_active: false });
        assert.deepEqual(disabled.courses.find(c => c.id === disabled.id).teaching_weeks, [3]);
        await post('/deleteCourse', { id: disabled.id });
        const second = await save(lab);
        assert.equal(second.courses.length, 2);
        const conflict = await save({ ...lab, teaching_weeks: [1] }, 409);
        assert.equal(conflict.code, 'COURSE_CONFLICT');
        assert(conflict.confirmation_id);
        const third = await save({ ...lab, teaching_weeks: [1], allow_conflict: true, confirmation_id: conflict.confirmation_id });
        await post('/deleteCourse', { id: String(third.id) });
        await post('/deleteCourse', { id: third.id }, 404);
        await save({ ...lab, course_name: '下午', start_time: '09:00', end_time: '10:00', teaching_weeks: null });
        await save({ ...lab, course_name: '期末', day: 0, teaching_weeks: [18] });
        await save({ ...lab, course_name: '停用', is_active: false, teaching_weeks: [1] });
        const short = { ...autumn, end_date: '2026-10-04', semester_revision: 1 };
        const warning = await term(short, 409);
        assert.equal(warning.code, 'TRIM_WEEKS');
        assert(warning.message.includes('Reading Week'));
        assert(warning.message.includes('数据结构') && warning.message.includes('期末'));
        assert.equal((await get('/getSemester')).semester.revision, 1);
        await term({ ...short, confirm_trim: true }, 409);
        const unexpected = await save({ ...lab, course_name: '新增', day: 4, teaching_weeks: [13] });
        const stale = await term({ ...short, confirm_trim: true, confirmation_id: warning.confirmation_id }, 409);
        assert(stale.message.includes('新增') && stale.confirmation_id !== warning.confirmation_id);
        assert.equal(stale.code, 'TRIM_WEEKS');
        assert.equal((await get('/getCourses')).courses.find(c => c.id === unexpected.id).is_active, 1);
        const shortened = await term({ ...short, confirm_trim: true, confirmation_id: stale.confirmation_id });
        assert.equal(shortened.semester.week_count, 4);
        assert.deepEqual(shortened.semester.reading_weeks, [3]);
        const byName = name => shortened.courses.find(c => c.course_name === name);
        assert.deepEqual(byName('数据结构').teaching_weeks, [1, 3]);
        assert.deepEqual(byName('期末').teaching_weeks, []);
        assert.equal(byName('期末').is_active, 0);
        assert.equal(byName('下午').teaching_weeks, null);
        await term(short, 409);
        await save(lab, 409);

        const results = await Promise.all([1, 2].map(n => client.post('/setSemester',
            { ...autumn, name: '学期' + n, semester_revision: 2, session: 'test-token' })));
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
        const full = await get('/getCourses');
        assert.equal(full.semester.week_count, 19);
        assert.deepEqual(full.courses, shortened.courses);
        assert.deepEqual(full.semester.reading_weeks, [3]);
        const overlap = await save({ ...lab, semester_revision: 3, teaching_weeks: [3, 5] });
        const renumber = { ...autumn, reading_weeks_counted: false, semester_revision: 3 };
        const conflictAfterShift = await term(renumber, 409);
        assert.equal(conflictAfterShift.code, 'COURSE_CONFLICT');
        assert.equal((await get('/getSemester')).semester.reading_weeks_counted, true);
        const resume = { ...autumn, reading_weeks: [], semester_revision: 3 };
        const notice = await term(resume, 409);
        assert.notEqual(conflictAfterShift.confirmation_id, notice.confirmation_id);
        assert.equal(notice.code, 'COURSE_CONFLICT');
        assert(notice.message.includes('实验') && notice.message.includes('数据结构'));
        const approved = await term({ ...resume, allow_conflict: true, confirmation_id: notice.confirmation_id });
        assert.deepEqual(approved.semester.reading_weeks, []);
        const restored = await post('/deleteCourse', { id: overlap.id });
        assert.deepEqual(restored.courses, full.courses);
        assert.deepEqual(restored.semester.reading_weeks, []);
        const allWeeks = Array.from({ length: 19 }, (_, i) => i + 1);
        const paused = await term({ ...autumn, reading_weeks: allWeeks, semester_revision: 4 });
        assert.deepEqual(paused.courses, restored.courses);
        await save({ ...lab, semester_revision: 5, teaching_weeks: null,
            start_time: '09:00', end_time: '10:00' }, 400);
        const unnumbered = await term({ ...autumn, reading_weeks: [19, 3, 2, 3],
            reading_weeks_counted: false, semester_revision: 5 });
        assert.equal(unnumbered.semester.week_count, 19);
        assert.equal(unnumbered.semester.numbered_week_count, 16);
        assert.deepEqual(unnumbered.semester.reading_weeks, [2, 3, 19]);
        assert.deepEqual(unnumbered.courses, paused.courses);
        assert.equal(unnumbered.semester.reading_weeks_counted, false);
        // A client omitting the new field must not turn counting back on.
        const preserved = await term({ ...autumn, semester_revision: 6 });
        assert.equal(preserved.semester.reading_weeks_counted, false);
        assert.deepEqual(preserved.semester.reading_weeks, [2, 3, 19]);
        const shifted = { ...lab, course_name: '顺延', day: 6, semester_revision: 7 };
        await save({ ...shifted, teaching_weeks: [17] }, 400);
        const arranged = await save({ ...shifted, teaching_weeks: [2, 3, 16] });
        const blocked = await save({ ...shifted, teaching_weeks: [2] }, 409);
        assert.equal(blocked.code, 'COURSE_CONFLICT');
        const extraBreak = { ...autumn, reading_weeks: [1, 2, 3, 19], semester_revision: 7 };
        const preview = await term(extraBreak, 409);
        assert.equal(preview.code, 'TRIM_WEEKS');
        assert(preview.message.includes('顺延') && preview.message.includes('16'));
        assert.deepEqual((await get('/getCourses')).courses, arranged.courses);
        const trimmed = await term({ ...extraBreak, confirm_trim: true, confirmation_id: preview.confirmation_id });
        assert.equal(trimmed.semester.numbered_week_count, 15);
        assert.deepEqual(trimmed.courses.find(c => c.id === arranged.id).teaching_weeks, [2, 3]);
        const noNumbers = { ...autumn, reading_weeks: allWeeks, semester_revision: 8 };
        const trimAll = await term(noNumbers, 409);
        assert.equal(trimAll.code, 'TRIM_WEEKS');
        const zero = await term({ ...noNumbers, confirm_trim: true, confirmation_id: trimAll.confirmation_id });
        assert.equal(zero.semester.numbered_week_count, 0);
        assert.equal(zero.courses.find(c => c.id === arranged.id).is_active, 0);
        await save({ ...shifted, semester_revision: 9, teaching_weeks: [1] }, 400);
        await save({ ...shifted, semester_revision: 9, teaching_weeks: null }, 400);
        const restarted = new SQLiteManager(filename);
        await restarted.init();
        assert.deepEqual(await restarted.courses.snapshot(), { semester: zero.semester, courses: zero.courses });
        await promisify(restarted.db.close.bind(restarted.db))();
        const back = await term({ ...autumn, reading_weeks_counted: true, semester_revision: 9 });
        assert.equal(back.semester.numbered_week_count, 19);
        assert.deepEqual(back.semester.reading_weeks, allWeeks);
        console.log('Course API checks passed: migration, auth, validation, cross-year weeks, reading weeks, conflicts, trim, concurrent saves and restart.');
    } finally {
        if (server) await promisify(server.close.bind(server))();
        if (manager?.db) await promisify(manager.db.close.bind(manager.db))();
        fs.unlinkSync(filename);
        fs.rmdirSync(folder);
    }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
