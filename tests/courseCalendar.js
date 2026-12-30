const assert = require('assert').strict;
const cal = require('../public/js/course_schedule');

assert.equal(cal.iso(cal.localDate('20261228')), '2026-12-28');
assert.equal(cal.iso(cal.localDate('2027-01-03')), '2027-01-03');
assert.equal(cal.localDate('2026-02-29'), null);
const dates = cal.semester('2026-12-27', '2027-01-13');
assert.deepEqual(dates, { start_date: '2026-12-21', end_date: '2027-01-17', week_count: 4 });
assert.equal(cal.semester('2026-12-28', '2026-12-27'), null);
assert.equal(cal.semester('', '2026-12-27'), null);
assert.equal(cal.semester('2026-12-27', '2026-12-21').week_count, 1);
assert.equal(cal.weekOn(dates, '2026-12-20'), null);
assert.equal(cal.weekOn(dates, '2027-01-01'), 2);
assert.equal(cal.weekOn(dates, '2027-01-17'), 4);
assert.equal(cal.weekOn(dates, '2027-01-18'), null);
assert.equal(cal.dateOf(dates, 2, 0), '2027-01-03');
assert.equal(cal.summary(null), '每周');
assert.equal(cal.summary([1, 2, 3, 5, 7]), '第 1–3、5、7 周');
assert.equal(cal.summary([2, 4, 6]), '第 2–6 周（双周）');

const course = { id: 1, day: 1, is_active: 1, start_time: '10:00', end_time: '11:00', teaching_weeks: null };
const schedule = {
    semester: { id: 1, ...dates, reading_weeks: [2, 4] },
    courses: [
        course,
        { ...course, id: 2, start_time: '08:00', end_time: '09:00', semester_id: 1, teaching_weeks: [1, 3] },
        { ...course, id: 3, day: 0, teaching_weeks: [1, 2, 4] },
        { ...course, id: 4, teaching_weeks: [2, 4] },
        { ...course, id: 5, is_active: 0 },
        { ...course, id: 6, semester_id: 2 }
    ]
};
function ids(date, now = new Date(2025, 8, 8)) {
    return cal.onDate(schedule, new Date(date + 'T00:00:00'), now).map(c => c.id);
}
assert.deepEqual(ids('2026-12-21'), [2, 1]);
assert.deepEqual(ids('2026-12-21', new Date(2026, 11, 21, 9)), [1]);
assert.deepEqual(ids('2026-12-21', new Date(2026, 11, 21, 11)), []);
assert.deepEqual(ids('2026-12-27'), [3]);
assert.deepEqual(ids('2026-12-28'), []);
assert.deepEqual(ids('2027-01-03'), []);
assert.deepEqual(ids('2027-01-04'), [2, 1]);
assert.deepEqual(ids('2027-01-11'), []);
assert.deepEqual(ids('2027-01-18'), []);
assert.equal(cal.numberedWeekCount(schedule.semester), 4);
assert.equal(cal.weekNumber(schedule.semester, 2), 2);
assert.equal(cal.isTeachingWeek(schedule.semester, 2), false);
schedule.semester.reading_weeks_counted = false;
assert.equal(cal.numberedWeekCount(schedule.semester), 2);
assert.equal(cal.weekNumber(schedule.semester, 2), null);
assert.equal(cal.weekNumber(schedule.semester, 3), 2);
assert.equal(cal.isTeachingWeek(schedule.semester, 2), true);
assert.equal(cal.isTeachingWeek(schedule.semester, 3), false);
assert.deepEqual(ids('2026-12-28'), []);
assert.deepEqual(ids('2027-01-03'), []);
assert.deepEqual(ids('2027-01-04'), [1, 4]);
assert.deepEqual(ids('2027-01-10'), [3]);
assert.deepEqual(ids('2027-01-11'), []);
assert.deepEqual(ids('2027-01-18'), []);
schedule.semester.reading_weeks_counted = true;
schedule.semester.reading_weeks = [];
assert.deepEqual(ids('2027-01-03'), [3]);
assert.deepEqual(ids('2027-01-11'), [1, 4]);
assert.deepEqual(cal.inWeek({ courses: [course] }, null), [course]);
assert.deepEqual(cal.inWeek({ semester: null, courses: [course] }, null), [course]);

// Every combination of leading, trailing, adjacent and all-semester breaks.
for (const counted of [true, false]) {
    for (let mask = 0; mask < 16; mask++) {
        const slots = [1, 2, 3, 4];
        const breaks = slots.filter(n => mask & (1 << (n - 1)));
        const term = { ...dates, reading_weeks: breaks, reading_weeks_counted: counted };
        const courses = slots.map(id => ({ ...course, id, teaching_weeks: [id] }));
        const teaching = [];
        let number = 0;
        for (const position of slots) {
            const paused = breaks.includes(position);
            if (counted || !paused) number++;
            assert.equal(cal.weekNumber(term, position), paused && !counted ? null : number);
            if (!paused) teaching.push(number);
            assert.deepEqual(cal.inWeek({ semester: term, courses }, position).map(c => c.id), paused ? [] : [number]);
            assert.equal(cal.weekOn(term, cal.dateOf(term, position)), position);
        }
        assert.equal(cal.numberedWeekCount(term), number);
        assert.deepEqual(slots.filter(n => cal.isTeachingWeek(term, n)), teaching);
    }
}

const year = cal.semester('2026-01-01', '2026-12-31');
for (let week = 1; week <= year.week_count; week++) {
    for (const day of cal.days) {
        const date = cal.dateOf(year, week, day);
        assert.equal(cal.weekOn(year, date), week);
        assert.equal(new Date(date + 'T00:00:00').getDay(), day);
    }
}
console.log('Web course calendar checks passed in', Intl.DateTimeFormat().resolvedOptions().timeZone);
