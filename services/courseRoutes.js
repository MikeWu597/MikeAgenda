const express = require('express');
const { ScheduleError } = require('./CourseStore');

module.exports = function courseRoutes(manager) {
    const router = express.Router();

    function endpoint(action) {
        return async (req, res) => {
            const input = req.body || {};
            const session = req.headers.session || input.session;
            res.set('Cache-Control', 'no-store');
            if (typeof session !== 'string' || !session) {
                return res.status(401).json({ success: false, message: '未授权' });
            }
            try {
                await manager.init();
                if (!await manager.validateSession(session)) {
                    return res.status(401).json({ success: false, message: '会话无效' });
                }
                const store = manager.courses;
                const result = await store.transaction(req.method === 'POST', async () => {
                    const snapshot = await action(store, input);
                    if (snapshot.courses) snapshot.teaching_enabled = (await manager.getTeachingStatus()) === '1';
                    return snapshot;
                });
                // Also advertise support before the first semester exists.
                res.json({ success: true, supports_reading_week_numbering: true, ...result });
            } catch (err) {
                if (err instanceof ScheduleError) {
                    return res.status(err.status).json({ success: false, code: err.code, message: err.message, confirmation_id: err.confirmation_id });
                }
                console.error('Course request failed:', err.message);
                res.status(500).json({ success: false, message: '课表操作失败，请稍后重试' });
            }
        };
    }

    router.get('/getSemester', endpoint(async store => ({ semester: await store.semester() })));
    router.post('/setSemester', endpoint((store, input) => store.setSemester(input)));
    router.get('/getCourses', endpoint(store => store.snapshot()));
    router.post('/addOrUpdateCourse', endpoint((store, input) => store.saveCourse(input)));
    router.post('/deleteCourse', endpoint((store, input) => store.deleteCourse(input)));
    return router;
};
