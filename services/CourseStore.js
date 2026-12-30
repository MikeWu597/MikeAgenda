const { createHash } = require('crypto');
const agendaColor = require('./agendaColor');
const SQLiteStore = require('./SQLiteStore');
const { numberedWeekCount, isTeachingWeek } = require('../public/js/course_schedule');

class ScheduleError extends Error {
    constructor(message, status = 400, code = 'INVALID_SCHEDULE') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

// Interpret ISO dates as calendar days, independent of the server's time zone.
const DAY = 86400000;
function calendarDay(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
        throw new ScheduleError('请使用 YYYY-MM-DD 格式的日期');
    }
    const time = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
        throw new ScheduleError('日期无效');
    }
    return time / DAY;
}

function weekCount(semester) {
    return (calendarDay(semester.end_date) - calendarDay(semester.start_date) + 1) / 7;
}

function withWeekCounts(semester) {
    const term = { ...semester, week_count: weekCount(semester) };
    return { ...term, numbered_week_count: numberedWeekCount(term) };
}

function normalizedSemester(input) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new ScheduleError('请填写学期名称');
    const start = calendarDay(input.start_date);
    const end = calendarDay(input.end_date);
    if (new Date(start * DAY).getUTCDay() !== 1 || new Date(end * DAY).getUTCDay() !== 0 || end < start) {
        throw new ScheduleError('学期必须从首周周一开始，到最后一周周日结束');
    }
    return { name, start_date: input.start_date, end_date: input.end_date };
}

function validateRevision(input, semester) {
    if (input.semester_revision !== undefined && input.semester_revision !== (semester?.revision ?? 0)) {
        throw new ScheduleError('学期设置已变更，请刷新课表后重试', 409, 'SEMESTER_CHANGED');
    }
}

function normalizeWeeks(weeks, semester, active) {
    if (weeks == null) return null;
    if (!semester) throw new ScheduleError('请先设置学期');
    const count = semester.numbered_week_count;
    if (!count && Array.isArray(weeks) && weeks.length) throw new ScheduleError('本学期没有可用的授课周次');
    if (!Array.isArray(weeks) || weeks.some(n => !Number.isInteger(n) || n < 1 || n > count)) {
        throw new ScheduleError(`授课周次必须是第 1 至 ${count} 周的整数`);
    }
    if (!weeks.length && active) throw new ScheduleError('请至少选择一个授课周次');
    return [...new Set(weeks)].sort((a, b) => a - b);
}

function overlaps(a, b, semester) {
    if (!a.is_active || !b.is_active || a.day !== b.day ||
        a.start_time >= b.end_time || b.start_time >= a.end_time) return false;
    if (!semester) return true;
    const constrained = a.teaching_weeks ?? b.teaching_weeks;
    if (!constrained) return semester.reading_weeks.length < semester.week_count;
    return constrained.some(week => isTeachingWeek(semester, week) &&
        (!b.teaching_weeks || b.teaching_weeks.includes(week)));
}

function validateCourseRevision(input, existing) {
    // Clients predating course revisions may still omit this field.
    if (existing && input.course_revision !== undefined && input.course_revision !== existing.course_revision) {
        throw new ScheduleError('请刷新课表后重试', 409, 'COURSE_CHANGED');
    }
}

// Confirm exactly the operation and records shown in the preview. A second
// writer can change courses without changing the semester revision.
function confirm(input, code, message, preview) {
    const id = createHash('sha256').update(JSON.stringify([code, preview])).digest('hex');
    const approved = code === 'TRIM_WEEKS' ? input.confirm_trim : input.allow_conflict;
    if (approved === true && input.confirmation_id === id) return;
    const warning = new ScheduleError(message, 409, code);
    warning.confirmation_id = id;
    throw warning;
}

function conflictMessage(courses) {
    const names = courses.map(c => `${c.course_name}（${c.start_time}–${c.end_time}）`);
    return `相同授课周内与以下课程时间重叠：\n${names.join('\n')}`;
}

function restoredConflicts(courses, semester, next) {
    if (!semester) return [];
    // Compare available course numbers. Changing only the numbering mode can
    // restore a week even when every break stays on exactly the same dates.
    const added = semester.reading_weeks_counted
        ? semester.reading_weeks.filter(w => isTeachingWeek(next, w)) : [];
    if (next.numbered_week_count > semester.numbered_week_count) {
        // Only every-week courses can reach newly added weeks.
        const first = semester.numbered_week_count + 1;
        const reading = new Set(next.reading_weeks_counted ? next.reading_weeks : []);
        for (let w = first; w <= next.numbered_week_count; w++) {
            if (!reading.has(w)) { added.push(w); break; }
        }
    }
    if (!added.length) return [];
    const conflicts = new Set();
    // snapshot() orders rows by weekday and start time.
    const meets = (c, w) => !c.teaching_weeks || c.teaching_weeks.includes(w);
    for (const [i, a] of courses.entries()) {
        if (!a.is_active) continue;
        for (let j = i + 1; j < courses.length; j++) {
            const b = courses[j];
            if (b.day !== a.day || b.start_time >= a.end_time) break;
            if (!b.is_active || !added.some(w => meets(a, w) && meets(b, w))) continue;
            conflicts.add(a);
            conflicts.add(b);
        }
    }
    return [...conflicts];
}

function normalizeCourse(input, existing, semester) {
    validateRevision(input, semester);
    if (input.semester_id != null && input.semester_id !== semester?.id) {
        throw new ScheduleError('所选学期不存在，请刷新课表', 409, 'SEMESTER_CHANGED');
    }
    const text = value => typeof value === 'string' ? value.trim() : '';
    validateCourseRevision(input, existing);
    const course_code = text(input.course_code);
    const course_name = text(input.course_name);
    if (!course_code || !course_name) throw new ScheduleError('请填写课程代码和名称');
    const day = typeof input.day === 'string' && /^[0-6]$/.test(input.day) ? Number(input.day) : input.day;
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new ScheduleError('上课星期无效');
    const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    const start_time = text(input.start_time);
    const end_time = text(input.end_time);
    if (!time.test(start_time) || !time.test(end_time) || start_time >= end_time) {
        throw new ScheduleError('请输入有效的上课时间，结束时间必须晚于开始时间');
    }
    const active = input.is_active ?? existing?.is_active ?? 1;
    if (![true, false, 1, 0, '1', '0'].includes(active)) throw new ScheduleError('启用状态无效');
    const is_active = Number(active);
    // A pre-semester client omits teaching_weeks. Only explicit null means "every week".
    const weeks = input.teaching_weeks === undefined ? existing?.teaching_weeks : input.teaching_weeks;
    const teaching_weeks = normalizeWeeks(weeks, semester, is_active);
    const unchanged = existing?.is_active && JSON.stringify(existing.teaching_weeks) === JSON.stringify(teaching_weeks);
    if (semester && is_active && !unchanged && (teaching_weeks
        ? teaching_weeks.every(n => !isTeachingWeek(semester, n))
        : semester.reading_weeks.length === semester.week_count)) {
        throw new ScheduleError('请至少选择一个授课周次');
    }
    return {
        course_code, course_name, day, start_time, end_time, is_active,
        venue: text(input.venue),
        instructor_name: text(input.instructor_name ?? existing?.instructor_name),
        course_color: agendaColor(input.course_color ?? existing?.course_color),
        semester_id: semester?.id ?? null,
        teaching_weeks
    };
}

function courseID(value) {
    const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(id) || id < 1) throw new ScheduleError('课程编号无效');
    return id;
}

class CourseStore extends SQLiteStore {
    migrate() {
        return this.transaction(true, async () => {
            await this.run(`CREATE TABLE IF NOT EXISTS semesters (
                id INTEGER PRIMARY KEY, name TEXT NOT NULL, start_date TEXT NOT NULL,
                end_date TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                reading_weeks TEXT NOT NULL DEFAULT '[]',
                reading_weeks_counted INTEGER NOT NULL DEFAULT 1
            )`);
            const semesterColumns = await this.all('PRAGMA table_info(semesters)');
            if (!semesterColumns.some(c => c.name === 'reading_weeks')) {
                await this.run("ALTER TABLE semesters ADD COLUMN reading_weeks TEXT NOT NULL DEFAULT '[]'");
            }
            if (!semesterColumns.some(c => c.name === 'reading_weeks_counted')) {
                await this.run('ALTER TABLE semesters ADD COLUMN reading_weeks_counted INTEGER NOT NULL DEFAULT 1');
            }
            const columns = await this.all('PRAGMA table_info(courses)');
            if (!columns.some(c => c.name === 'course_revision')) {
                await this.run('ALTER TABLE courses ADD COLUMN course_revision INTEGER NOT NULL DEFAULT 1');
            }
            if (!columns.some(c => c.name === 'semester_id')) {
                await this.run('ALTER TABLE courses ADD COLUMN semester_id INTEGER REFERENCES semesters(id)');
            }
            if (!columns.some(c => c.name === 'teaching_weeks')) {
                await this.run('ALTER TABLE courses ADD COLUMN teaching_weeks TEXT');
            }
        });
    }

    async semester() {
        const semester = await this.get('SELECT * FROM semesters WHERE id = 1');
        return semester ? withWeekCounts({
            ...semester, reading_weeks: JSON.parse(semester.reading_weeks),
            reading_weeks_counted: Boolean(semester.reading_weeks_counted)
        }) : null;
    }

    async snapshot() {
        const semester = await this.semester();
        const rows = await this.all('SELECT * FROM courses WHERE semester_id IS NULL OR semester_id = 1 ORDER BY day, start_time, id');
        const courses = rows.map(c => ({ ...c, course_color: agendaColor(c.course_color), teaching_weeks: JSON.parse(c.teaching_weeks) }));
        return { semester, courses };
    }

    async setSemester(input) {
        const next = normalizedSemester(input);
        const { semester, courses } = await this.snapshot();
        validateRevision(input, semester);
        const calendarLimit = weekCount(next);
        const oldReading = semester?.reading_weeks ?? [];
        const removedReading = oldReading.filter(n => n > calendarLimit);
        const reading = input.reading_weeks === undefined ? oldReading.filter(n => n <= calendarLimit) : input.reading_weeks;
        if (!Array.isArray(reading) || reading.some(n => !Number.isInteger(n) || n < 1 || n > calendarLimit)) {
            throw new ScheduleError(`Reading Week 必须在第 1 至 ${calendarLimit} 周之间`);
        }
        const readingWeeks = [...new Set(reading)].sort((a, b) => a - b);
        const counted = input.reading_weeks_counted === undefined
            ? semester?.reading_weeks_counted ?? true : input.reading_weeks_counted;
        if (typeof counted !== 'boolean') throw new ScheduleError('Reading Week 是否占用周号必须为布尔值');
        const nextTerm = withWeekCounts({ ...next, reading_weeks: readingWeeks, reading_weeks_counted: counted });
        const limit = nextTerm.numbered_week_count;
        const affected = courses.filter(c => c.teaching_weeks?.some(n => n > limit));
        const conflicts = restoredConflicts(courses, semester, nextTerm);
        const messages = [];
        const trim = removedReading.length || affected.length;
        if (trim) {
            const details = affected.map(c => {
                const removed = c.teaching_weeks.filter(n => n > limit);
                const disabled = removed.length === c.teaching_weeks.length ? '（将停用）' : '';
                return `${c.course_name}：第 ${removed.join('、')} 周${disabled}`;
            });
            if (removedReading.length) details.unshift(`Reading Week：学期内第 ${removedReading.join('、')} 个自然周`);
            messages.push(`调整后共 ${limit} 个周号，将移除以下周次：\n${details.join('\n')}`);
        }
        if (conflicts.length) messages.push(conflictMessage(conflicts));
        if (messages.length) {
            confirm(input, trim ? 'TRIM_WEEKS' : 'COURSE_CONFLICT', messages.join('\n'),
                [semester?.revision, nextTerm, affected, conflicts]);
        }
        await this.run(`INSERT INTO semesters (id, name, start_date, end_date, reading_weeks, reading_weeks_counted)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, start_date = excluded.start_date,
            end_date = excluded.end_date, reading_weeks = excluded.reading_weeks,
            reading_weeks_counted = excluded.reading_weeks_counted, revision = semesters.revision + 1`,
            [next.name, next.start_date, next.end_date, JSON.stringify(readingWeeks), Number(counted)]);
        await this.run('UPDATE courses SET semester_id = 1 WHERE semester_id IS NULL');
        for (const course of affected) {
            const kept = course.teaching_weeks.filter(n => n <= limit);
            await this.run('UPDATE courses SET teaching_weeks = ?, is_active = ?, course_revision = course_revision + 1 WHERE id = ?',
                [JSON.stringify(kept), kept.length ? course.is_active : 0, course.id]);
        }
        return this.snapshot();
    }

    async saveCourse(input) {
        const { semester, courses } = await this.snapshot();
        const id = input.id == null || input.id === '' || input.id === 0 ? null : courseID(input.id);
        const existing = courses.find(c => c.id === id);
        if (id && !existing) throw new ScheduleError('课程不存在，请刷新课表', 404);
        const course = normalizeCourse(input, existing, semester);
        const conflicts = courses.filter(other => other.id !== id && overlaps(course, other, semester));
        if (conflicts.length) {
            confirm(input, 'COURSE_CONFLICT', conflictMessage(conflicts),
                [semester?.revision, id, existing?.course_revision, course, conflicts]);
        }
        const data = { ...course, teaching_weeks: course.teaching_weeks === null ? null : JSON.stringify(course.teaching_weeks) };
        const columns = Object.keys(data); // All keys come from normalizeCourse, never the request.
        const values = Object.values(data);
        let savedID = id;
        if (id) {
            await this.run(`UPDATE courses SET course_revision = course_revision + 1, ${columns.map(key => key + ' = ?').join(', ')} WHERE id = ?`, [...values, id]);
        } else {
            const saved = await this.run(`INSERT INTO courses (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, values);
            savedID = saved.id;
        }
        return { id: savedID, message: id ? '课程已更新' : '课程已添加', ...await this.snapshot() };
    }

    async deleteCourse(input) {
        const id = courseID(input.id);
        validateRevision(input, await this.semester());
        validateCourseRevision(input, await this.get('SELECT course_revision FROM courses WHERE id = ?', [id]));
        const { changes } = await this.run('DELETE FROM courses WHERE id = ?', [id]);
        if (!changes) throw new ScheduleError('课程不存在，请刷新课表', 404);
        return { message: '课程已删除', ...await this.snapshot() };
    }
}

module.exports = { CourseStore, ScheduleError };
